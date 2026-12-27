import type {Prisma} from "@prisma/client";
import {nativeSourcingEnabled} from "../automation/nativeSourcingControl";
import {hostedSearchCaseSpend} from "./hostedSearchCaseSpend";
import {isActiveV2Case} from "./activeCaseOwnership";
import {createHash} from "node:crypto";
import {z} from "zod";
import {db} from "../db";
import {parseJson} from "../json";
import {requireTenantId} from "../tenant";
import {mfbmtTrackOnly,nativeSpendTrackOnly,nativeBudgetAllows} from "./nativeSpend";
import {aiBudgetStatus,getOrgLimits,monthBounds} from "../limits";
import {getRate} from "../costing/fx";
import {env} from "../env";
import {CATEGORIES,inferCategoryFromDescription} from "../catalog/categories";
import {publicLeadUrl} from "../workflow/sourcing-discovery-display";
import {configuredWire} from "./responsesWire";
import {canUseWorkloadHostedSearch} from "./caseWorkloadContinuation";
import type {Memory} from "./caseActions";
import type {SourcingResult} from "./responsesSourcing";
type Job={enquiryId:string;jobId:string;workerId:string;attempt:number};
type Source={sourceId:string;sourceVersion:string;allowPublicResearch:boolean};
type Policy={enabled?:boolean;processor?:string;allowPublicResearch?:boolean;publicSearchLimit?:number;agentFirst?:{enabled?:boolean;maxCalls?:number;maxUsd?:number}};
const ids=z.object({lineIds:z.array(z.string().min(1).max(180)).min(1).max(20)}).strict();
const no=(code:string,retryable=false):SourcingResult=>({ok:false,code,retryable,recordIds:[],evidenceRefs:[]});
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
type Citation={url:string;domain:string;retrievedAt:string};
type SearchReceipt={status?:string;sources?:Citation[];attempt?:number;settledEmpty?:boolean;responseId?:string;usage?:string;sourceVersion?:string;enquiryId?:string;strategy?:string;lineIds?:string[];terms?:string[];prior?:{baseKey?:string;baseDigest?:string;usage?:string;responseId?:string}};
type TargetRow={id:string;description:string;matchedStockJson:string|null};
function selection(org:string,enquiry:string,src:Source,rows:TargetRow[]){
 const selected=rows.map(r=>{const cover=parseJson<{sourceVersion?:string;coverage?:{status?:string;checkedAt?:string}}>(r.matchedStockJson,{});const at=Date.parse(cover.coverage?.checkedAt??"");return cover.sourceVersion===src.sourceVersion&&cover.coverage?.status!=="CONFIRMED_COVERED"&&["UNKNOWN","CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(cover.coverage?.status??"")&&Date.now()-at>=0&&Date.now()-at<900000?{id:r.id,term:publicFamily(r.description)}:null;});
 if(selected.some(r=>!r||!r.term))return null;
 const terms=[...new Set(selected.map(x=>x!.term!))].sort(),lineIds=rows.map(r=>r.id).sort();
 return {terms,lineIds,key:"procurement.web.v1:"+digest([org,enquiry,src.sourceVersion,terms,lineIds])};
}
async function settledEmptyProof(tx:Prisma.TransactionClient,org:string,enquiry:string,src:Source,cached:SearchReceipt,scope:{lineIds:string[];terms:string[]}){
 return cached.status==="NO_VERIFIED_SEARCH_RESULTS"&&cached.settledEmpty===true&&cached.attempt===1&&cached.strategy==="catalogue"&&cached.sourceVersion===src.sourceVersion&&cached.enquiryId===enquiry&&!!cached.responseId&&!!cached.usage&&Array.isArray(cached.sources)&&cached.sources.length===0&&JSON.stringify(cached.lineIds)===JSON.stringify(scope.lineIds)&&JSON.stringify(cached.terms)===JSON.stringify(scope.terms)&&!!await tx.aiUsage.findFirst({where:{id:cached.usage,organizationId:org,enquiryId:enquiry,jobType:"procurement.web.responses"}});
}
/** A read-only planner hint, not authorization. Never refresh FX, call a
 * provider, reserve spend, or extend scope here. The actual hosted tool
 * independently recomputes this evidence and reserves current limits. */
export async function canRetrySettledEmptyPublicResearch(tx:Prisma.TransactionClient,org:string,enquiry:string,src:Source,lineIds:string[]){
 const a=ids.safeParse({lineIds}),cfg=configuredWire(),unit=Number(process.env.ARGUS_RESPONSES_SEARCH_FEE_USD);
 if(!a.success||new Set(lineIds).size!==lineIds.length||await requireTenantId()!==org||!src.allowPublicResearch||process.env.ARGUS_RESPONSES_PUBLIC_SEARCH!=="1"||!cfg||!Number.isFinite(unit)||unit<=0||unit>5||!Number.isFinite(cfg.inputRate)||cfg.inputRate<=0||!Number.isFinite(cfg.outputRate)||cfg.outputRate<=0)return false;
 const [feature,policy,owner,rows]=await Promise.all([tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}),tx.sourcingPolicy.findFirst({where:{organizationId:org}}),tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+enquiry}}}),tx.enquiryItem.findMany({where:{organizationId:org,enquiryId:enquiry,id:{in:lineIds},retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},select:{id:true,description:true,matchedStockJson:true}})]);
 const p=parseJson<Policy>(feature?.value??null,{}),m=parseJson<{version?:string;charge?:number;calls?:number;held?:boolean}>(owner?.value??null,{}),max=p.publicSearchLimit,cap=p.agentFirst;
 if(!await nativeSourcingEnabled(tx,org)||!await isActiveV2Case(tx,org,enquiry)||m.version!==src.sourceVersion||m.held||policy?.pausedAt||policy?.commercialWorkflow!=="OWNER_APPROVAL"||p.enabled!==true||p.processor!=="OPENAI_RESPONSES"||p.allowPublicResearch!==true||typeof max!=="number"||!Number.isSafeInteger(max)||max<1||max>10||rows.length!==lineIds.length)return false;
 const scope=selection(org,enquiry,src,rows);if(!scope||scope.terms.length>4)return false;
 const receipt=await tx.appSetting.findFirst({where:{organizationId:org,key:scope.key}});
 if(!receipt||!await settledEmptyProof(tx,org,enquiry,src,parseJson<SearchReceipt>(receipt.value,{}),scope))return false;
 const trackOnly=nativeSpendTrackOnly(org)||await mfbmtTrackOnly(tx,org);
 const spent=await hostedSearchCaseSpend(tx,org,enquiry),reserve=unit+(cfg.inputRate*16000+cfg.outputRate*256)/1e6;
 if(!spent||spent.calls>=max||cap?.enabled!==true||typeof cap.maxUsd!=="number"||!Number.isFinite(cap.maxUsd)||cap.maxUsd<=0||!Number.isSafeInteger(cap.maxCalls)||!Number.isSafeInteger(m.calls)||typeof m.charge!=="number"||!Number.isFinite(m.charge)||m.charge<0||m.calls!+spent.calls>=cap.maxCalls!||(!trackOnly&&m.charge+spent.usd+reserve>cap.maxUsd))return false;
 const limits=await getOrgLimits();if(!limits.webSearchEnabled||(!trackOnly&&limits.monthlyAiBudgetAed<=0))return false;
 const {start,end}=monthBounds(),[usage,research,rate]=await Promise.all([tx.aiUsage.aggregate({where:{organizationId:org,createdAt:{gte:start,lt:end}},_count:{_all:true,estimatedCostUsd:true},_sum:{estimatedCostUsd:true}}),tx.researchCostReservation.groupBy({by:["status"],where:{organizationId:org,createdAt:{gte:start,lt:end},monetaryCovered:true,status:{in:["RESERVED","SETTLED"]}},_sum:{reservedCostAed:true,actualCostAed:true}}),tx.exchangeRate.findFirst({where:{base:"USD",quote:"AED",fetchedAt:{gte:new Date(Date.now()-86400000)}},orderBy:{fetchedAt:"desc"}})]);
 const fx=rate?.rate??env.FIXED_USD_AED;if(!Number.isFinite(fx)||fx<=0||usage._count._all!==usage._count.estimatedCostUsd)return false;
 const researchAed=research.reduce((n,r)=>n+Number(r.status==="RESERVED"?r._sum.reservedCostAed??0:r._sum.actualCostAed??0),0);
 return trackOnly||(Number(usage._sum.estimatedCostUsd??0)+reserve)*fx+researchAed<=limits.monthlyAiBudgetAed;
}
function publicFamily(original:string){const category=inferCategoryFromDescription(original);if(!category||!CATEGORIES.includes(category)||["Other Industrial Supplies","Industrial Services"].includes(category.name))return null;
 const vocabulary:string[]=original.toLowerCase().match(/[a-z]+/g)??[];const publicNames=category.synonyms.filter(word=>word.split(" ").every(w=>vocabulary.includes(w))).slice(0,3);
 return [category.name,...publicNames].join(" / ");}
// Never forward the user's raw product description, search suggestion, supplier/recipient,
// dimensions, reference numbers, locations, original mail or commercial history to public search.
export async function researchPublicLeads(org:string,j:Job,src:Source,raw:unknown):Promise<SourcingResult>{
 const local=await import("./preliminaryPublicResearch"),preliminary=await local.researchPreliminaryPublic(org,j,src,raw);if(preliminary)return preliminary;
 const hosted=await researchHostedPublicLeads(org,j,src,raw);
 if(hosted.ok){const verified=await local.bindHostedPreliminaryPublic(org,j,src,raw);if(verified)return verified;}
 return hosted;
}
async function researchHostedPublicLeads(org:string,j:Job,src:Source,raw:unknown):Promise<SourcingResult>{

 const a=ids.safeParse(raw),cfg=configuredWire(),unit=Number(process.env.ARGUS_RESPONSES_SEARCH_FEE_USD);
 if(!a.success||new Set(a.data.lineIds).size!==a.data.lineIds.length)return no("INVALID_LINE_IDS");
 if(await requireTenantId()!==org||!src.allowPublicResearch||process.env.ARGUS_RESPONSES_PUBLIC_SEARCH!=="1"||!cfg||!Number.isFinite(unit)||unit<=0||unit>5||!Number.isFinite(cfg.inputRate)||cfg.inputRate<=0||!Number.isFinite(cfg.outputRate)||cfg.outputRate<=0)return no("PUBLIC_SEARCH_NOT_CONFIGURED");
 const limits=await getOrgLimits();if(!limits.webSearchEnabled)return no("PUBLIC_SEARCH_NOT_PERMITTED");
 const rate=await getRate("USD","AED").catch(()=>null),fx=rate?.rate??env.FIXED_USD_AED;if(!Number.isFinite(fx)||fx<=0)return no("PUBLIC_SEARCH_BUDGET_NOT_VERIFIED");
 const query=await db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT id FROM "Organization" WHERE id=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','commercial.limits') FOR UPDATE`;
  const [lease,feature,policy,rows]=await Promise.all([tx.backgroundJob.findFirst({where:{id:j.jobId,organizationId:org,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}}}),tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}),tx.sourcingPolicy.findFirst({where:{organizationId:org}}),tx.enquiryItem.findMany({where:{organizationId:org,enquiryId:j.enquiryId,id:{in:a.data.lineIds},retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},select:{id:true,description:true,matchedStockJson:true}})]);
  const p=parseJson<Policy>(feature?.value??null,{}),max=p.publicSearchLimit;
  if(!lease||!await nativeSourcingEnabled(tx,org)||policy?.pausedAt||policy?.commercialWorkflow!=="OWNER_APPROVAL"||p.enabled!==true||p.processor!=="OPENAI_RESPONSES"||p.allowPublicResearch!==true||typeof max!=="number"||!Number.isSafeInteger(max)||max<1||max>10||rows.length!==a.data.lineIds.length)return {code:"PUBLIC_RESEARCH_SCOPE_NOT_PERMITTED"};
  const owner=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+j.enquiryId}}});
  const m=parseJson<{version?:string;charge?:number;calls?:number;claim?:string;held?:boolean;pending?:{stage?:string;job?:string;attempt?:number}}>(owner?.value??null,{});
  if(!await isActiveV2Case(tx,org,j.enquiryId)||m.version!==src.sourceVersion||!m.claim||m.held||m.pending?.stage!=="EXECUTING"||m.pending.job!==j.jobId||m.pending.attempt!==j.attempt)return {code:"PUBLIC_RESEARCH_SCOPE_NOT_PERMITTED"};
  const scope=selection(org,j.enquiryId,src,rows);if(!scope)return {code:"PUBLIC_GENERIC_CATEGORY_NOT_ESTABLISHED"};
  const {terms,lineIds}=scope;let key=scope.key;if(terms.length>4)return {code:"PUBLIC_RESEARCH_BATCH_TOO_BROAD"};
  const previous=await tx.appSetting.findFirst({where:{organizationId:org,key}});const cached=parseJson<SearchReceipt>(previous?.value??null,{});
  const fresh=(r:SearchReceipt)=>r.status==="OBSERVED"&&r.sources?.length&&r.sources.every(s=>Number.isFinite(Date.parse(s.retrievedAt))&&Date.now()-Date.parse(s.retrievedAt)>=0&&Date.now()-Date.parse(s.retrievedAt)<86400000);
  // Keep the original citation and cost receipt immutable. One distinct
  // alternate key is reserved only after every exact original line proved a
  // completed independent catalogue/contact check with no qualified supplier.
  const alternateKey="procurement.web.v1:"+digest([scope.key,"distribution"]);
  const priorAlternate=await tx.appSetting.findFirst({where:{organizationId:org,key:alternateKey}});
  if(priorAlternate){const r=parseJson<SearchReceipt>(priorAlternate.value,{});if(fresh(r)&&JSON.stringify(r.lineIds)===JSON.stringify(lineIds)&&JSON.stringify(r.terms)===JSON.stringify(terms)&&await(await import("./hostedLeadBridge")).verifyHostedAlternateChild(tx,org,j.enquiryId,src.sourceVersion,alternateKey,r))return {code:"PUBLIC_CITATIONS_OBSERVED",sources:r.sources,lineIds};return {code:"PUBLIC_RESEARCH_PREVIOUS_ATTEMPT_HELD"};}
  const completedNegative=!!previous&&fresh(cached)&&cached.strategy==="catalogue"&&cached.attempt===1&&await(await import("./hostedLeadBridge")).hasCompletedHostedNegativeGroup(tx,org,j.enquiryId,src.sourceId,src.sourceVersion,lineIds,scope.key);
  if(fresh(cached)&&!completedNegative)return {code:"PUBLIC_CITATIONS_OBSERVED",sources:cached.sources,lineIds};
  if(completedNegative)key=alternateKey;
  // A different category-only strategy is allowed exclusively after a fully
  // completed, positively recorded zero-citation search on this exact scope.
  // Expired observed evidence, malformed responses and unresolved attempts
  // cannot be used to authorize an alternate search.
  const alternate=completedNegative||!!previous&&await settledEmptyProof(tx,org,j.enquiryId,src,cached,scope);
  if(previous&&!alternate&&(cached.status!=="RETRYABLE"||(cached.attempt??0)>=2))return {code:"PUBLIC_RESEARCH_PREVIOUS_ATTEMPT_HELD"};
  const strategy=alternate?"distribution":cached.strategy??"catalogue";
  if(strategy!=="catalogue"&&strategy!=="distribution")return {code:"PUBLIC_RESEARCH_PREVIOUS_ATTEMPT_HELD"};
  const jobs=await tx.aiUsage.count({where:{organizationId:org,enquiryId:j.enquiryId,jobType:"procurement.web.responses"}});if(jobs+await (await import("./preliminaryPublicResearch")).preliminaryTavilyAttempts(tx,org,j.enquiryId)>=max)return {code:"PUBLIC_SEARCH_LIMIT"};
  const trackOnly=nativeSpendTrackOnly(org)||await mfbmtTrackOnly(tx,org),budget=await aiBudgetStatus(limits);const reserve=unit+(cfg.inputRate*16000+cfg.outputRate*256)/1e6;
  if(!nativeBudgetAllows(budget,trackOnly)||budget.spentAed==null||(!trackOnly&&budget.spentAed+reserve*fx>budget.budgetAed))return {code:"PUBLIC_SEARCH_BUDGET_HELD"};
  const spent=await hostedSearchCaseSpend(tx,org,j.enquiryId),cap=p.agentFirst;
  if(!spent||cap?.enabled!==true||typeof cap.maxUsd!=="number"||!Number.isFinite(cap.maxUsd)||cap.maxUsd<=0||!Number.isSafeInteger(cap.maxCalls)||!Number.isSafeInteger(m.calls)||typeof m.charge!=="number"||!Number.isFinite(m.charge)||m.charge<0||m.calls!+spent.calls>=96||m.calls!+spent.calls>=cap.maxCalls!&&!(trackOnly&&await canUseWorkloadHostedSearch(tx,{tenant:org,enquiry:j.enquiryId},j,m as Memory,cap.maxCalls!,m.calls!+spent.calls,src.sourceId,src.sourceVersion,lineIds))||(!trackOnly&&m.charge+spent.usd+reserve>cap.maxUsd))return {code:"PUBLIC_CASE_BUDGET_HELD"};
  const usage=await tx.aiUsage.create({data:{organizationId:org,enquiryId:j.enquiryId,jobType:"procurement.web.responses",provider:"openai",model:cfg.model,inputTokens:0,outputTokens:0,estimatedCostUsd:reserve,success:false}});
  const attempt=(cached.attempt??0)+1,prior=previous?{status:cached.status,usage:cached.usage,responseId:cached.responseId,attempt:cached.attempt,strategy:cached.strategy,settledEmpty:cached.settledEmpty,...(completedNegative?{baseKey:scope.key,baseDigest:digest(previous.value)}:{})}:null,value=JSON.stringify({status:"IN_FLIGHT",usage:usage.id,attempt,lineIds,terms,strategy,prior,sourceVersion:src.sourceVersion,enquiryId:j.enquiryId});
  await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key}},create:{organizationId:org,key,value},update:{value}});return {code:"AUTHORIZED",key,terms,lineIds,usage:usage.id,attempt,strategy};
 },{timeout:30000});
 const data=(sources:Citation[],lineIds:string[],cache:boolean):SourcingResult=>({ok:true,code:"PUBLIC_CITATIONS_OBSERVED",data:{lineIds,sources,cache,eligibility:"UNVERIFIED_RESEARCH_ONLY",recipientCount:0,shortageAssumed:false},retryable:false,recordIds:[],evidenceRefs:[src.sourceId]});
 if(query.code==="PUBLIC_CITATIONS_OBSERVED"&&query.sources&&query.lineIds)return data(query.sources,query.lineIds,true);
 if(!query.key||!query.terms||!query.lineIds||!query.usage)return no(query.code);
 const {key,terms,lineIds,usage,attempt,strategy}=query;
 let status="FAILED",token:{input_tokens:number;output_tokens:number}|null=null,sources:Citation[]=[],responseId:string|null=null,settledEmpty=false;
 try{
  const response=await fetch("https://api.openai.com/v1/responses",{method:"POST",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(cfg.timeoutMs),headers:{authorization:"Bearer "+cfg.key,"content-type":"application/json"},body:JSON.stringify({model:cfg.model,reasoning:{effort:cfg.effort},store:false,max_output_tokens:256,max_tool_calls:1,tools:[{type:"web_search",search_context_size:"low"}],include:["web_search_call.action.sources"],input:(strategy==="distribution"?"Find alternative official industrial distributor line cards, manufacturer product-family directories or authorized distributor directories. Search using category synonyms; give source links only. Categories: ":"Find official manufacturer or distributor catalogue pages for these public industrial product categories. Give source links only. Categories: ")+terms.join("; ")})});
  if(!response.ok){status=response.status===429||response.status>=500||response.status===408?"RETRYABLE":"DENIED";}
  else{const raw=await response.text();if(raw.length>500000)throw Error("RESPONSE_TOO_LARGE");
   const schema=z.object({id:z.string().min(1).max(256),status:z.literal("completed"),usage:z.object({input_tokens:z.number().int().nonnegative(),output_tokens:z.number().int().nonnegative()}),output:z.array(z.record(z.unknown())).max(30)}),v=schema.parse(JSON.parse(raw));token=v.usage;responseId=v.id;
   const searches=v.output.filter(x=>x.type==="web_search_call"),out=searches.length===1?searches[0]:null;
   const entries=z.object({type:z.literal("web_search_call"),status:z.literal("completed"),action:z.object({type:z.literal("search"),sources:z.array(z.object({type:z.literal("url"),url:z.string().max(2000)})).max(100)})}).safeParse(out);
   if(entries.success){const seen=new Set<string>();for(const {url} of entries.data.action.sources){const clean=publicLeadUrl(url);if(!clean?.startsWith("https://")||seen.has(clean))continue;const path=new URL(clean).pathname;if(!/^\/[a-z0-9/_.,-]{0,220}$/i.test(path)||/\b(?:auth|login|reset|session|token|private|invite|password)\b|[a-z0-9_-]{65,}/i.test(path))continue;seen.add(clean);sources.push({url:clean,domain:new URL(clean).hostname,retrievedAt:new Date().toISOString()});if(sources.length===10)break;}}
   settledEmpty=entries.success&&sources.length===0;status=sources.length?"OBSERVED":settledEmpty?"NO_VERIFIED_SEARCH_RESULTS":"UNVERIFIED_RESPONSE";
  }
 }catch{status="UNVERIFIED_RESPONSE";}
 const confirmed=await db.$transaction(async tx=>{
  await tx.$queryRaw`SELECT id FROM "Organization" WHERE id=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
  await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','commercial.limits') FOR UPDATE`;
  const row=await tx.appSetting.findFirst({where:{organizationId:org,key}}),s=parseJson<{usage?:string;status?:string;prior?:{baseKey?:string;baseDigest?:string}}>(row?.value??null,{});if(s.status!=="IN_FLIGHT"||s.usage!==usage)return false;
  const lease=await tx.backgroundJob.findFirst({where:{id:j.jobId,organizationId:org,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}}}),policy=await tx.sourcingPolicy.findFirst({where:{organizationId:org}});
  const p=parseJson<Policy>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}))?.value??null,{});if(!lease||!await isActiveV2Case(tx,org,j.enquiryId)||!await nativeSourcingEnabled(tx,org)||!policy||policy.pausedAt||policy.commercialWorkflow!=="OWNER_APPROVAL"||!p.enabled||!p.allowPublicResearch||p.processor!=="OPENAI_RESPONSES"){sources=[];status="REVOKED";}
  if(s.prior?.baseKey){const original=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:org,key:s.prior.baseKey}}});
   if(!original||digest(original.value)!==s.prior.baseDigest){sources=[];status="REVOKED";}
  }
  const actual=token?unit+(token.input_tokens*cfg.inputRate+token.output_tokens*cfg.outputRate)/1e6:null;
  if(actual!==null&&actual>unit+(cfg.inputRate*16000+cfg.outputRate*256)/1e6){sources=[];status="USAGE_RECONCILIATION_REQUIRED";}
  await tx.appSetting.update({where:{organizationId_key:{organizationId:org,key}},data:{value:JSON.stringify({status,attempt,terms,lineIds,sources,usage,responseId,strategy,prior:s.prior,settledEmpty:settledEmpty&&status==="NO_VERIFIED_SEARCH_RESULTS",sourceVersion:src.sourceVersion,enquiryId:j.enquiryId})}});
  if(status==="OBSERVED")for(const id of lineIds){const k="procurement.web.line.v1:"+digest([j.enquiryId,src.sourceVersion,id]),value=JSON.stringify({key,...(s.prior?.baseKey?{baseKey:s.prior.baseKey,baseDigest:s.prior.baseDigest}:{})});await tx.appSetting.upsert({where:{organizationId_key:{organizationId:org,key:k}},create:{organizationId:org,key:k,value},update:{value}});}
  if(token)await tx.aiUsage.updateMany({where:{id:usage,organizationId:org},data:{inputTokens:token.input_tokens,cachedInputTokens:(token as { input_tokens_details?: { cached_tokens?: number } }).input_tokens_details?.cached_tokens??0,outputTokens:token.output_tokens,estimatedCostUsd:unit+(token.input_tokens*cfg.inputRate+token.output_tokens*cfg.outputRate)/1e6,success:status==="OBSERVED"}});
  return true;});
 return confirmed&&status==="OBSERVED"?data(sources,lineIds,false):no(confirmed?"PUBLIC_RESEARCH_"+status:"PUBLIC_RESEARCH_CHANGED",status==="RETRYABLE");
}
