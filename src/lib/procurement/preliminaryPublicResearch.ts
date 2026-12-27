import type {Prisma,EnquiryItem} from "@prisma/client";
import {createHash} from "node:crypto";
import {z} from "zod";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {getOrgLimits,defaultLimitsForProfile,effectiveWebSearchEnabled} from "../limits";
import {inferCategoryFromDescription} from "../catalog/categories";
import {valveTypeFromLine} from "../catalog/valveIntake";
import {sourceExactCommercialQuantity,sourceFirstSourcingIntent} from "./sourceFirstCoverage";
import {activePreliminaryPolicy} from "./durableOutreachGrant";
import {isActiveV2Case} from "./activeCaseOwnership";
import {negativeDemandIdentity} from "./preliminarySupplierResearch";
import {exactOfficialObservation} from "../unattended/officialEvidenceFreshness";
import {normalizeOutreachEmail,verifiedPageKey,supplierOutreachAddress} from "../unattended/outreachShortlist";
import {normalizePublicContacts,preferredContactEmail} from "../unattended/contacts";
import {supplierSourcePurpose} from "../sourcing/sourcePurpose";
import {webSearchAdapter,webSearchProviderAvailable} from "../sourcing/adapters/web";
import {configuredWire} from "./responsesWire";
import {discoverySearchBudget} from "../sourcing/research/costs";
import {publicLeadUrl} from "../workflow/sourcing-discovery-display";
import type {AdapterContext,SourcingCandidate} from "../sourcing/types";
import type {SourcingResult} from "./responsesSourcing";
import {declaredSupplierBrands,knownManufacturerLabels,mandatoryLineManufacturer,supplierCoversManufacturer} from "../unattended/manufacturerEligibility";

type Tx=Prisma.TransactionClient;
type Job={enquiryId:string;jobId:string;workerId:string;attempt:number};
type Source={sourceId:string;sourceVersion:string;allowPublicResearch:boolean};
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().min(1).max(180);
const argsSchema=z.object({lineIds:z.array(id).min(1).max(20)}).strict();
const page=z.object({sourceUrl:z.string(),status:z.literal("PUBLIC_PAGE"),emails:z.array(z.string()).max(60),retrievedAt:z.string()});
const proofSchema=z.object({domain:z.string().min(1).max(253),email:z.string().email(),url:z.string().url(),text:z.string().min(1).max(12000),observedAt:z.string(),contactUrl:z.string().url(),pages:z.array(page).min(1).max(6)});
type Proof=z.infer<typeof proofSchema>;
const receiptBase=z.object({v:z.literal(1),sourceId:id,sourceVersion:digest,key:z.string(),lines:z.array(z.object({id,sourceDigest:digest})).min(1).max(20),proofs:z.array(proofSchema).max(24),strategy:z.enum(["catalogue","distribution"]),queried:z.number().int().min(1).max(4)});
 const receiptSchema=z.union([receiptBase.extend({meterRun:id,operationPrefix:z.string(),meterIds:z.array(id).min(1).max(12)}),receiptBase.extend({hosted:z.object({key:z.string(),usage:id,urls:z.array(z.string().url()).min(1).max(6)})})]);
type Receipt=z.infer<typeof receiptSchema>;
const failure=(code:string,retryable=false):SourcingResult=>({ok:false,code,retryable,recordIds:[],evidenceRefs:[]});
const safety=(s:string)=>s.length>2&&s.length<=600&&!/[\x00-\x1f<>@]|https?:|www\.|\b(?:ignore (?:all |the )?(?:instructions|above)|system prompt|password|company confidential|email address|phone number)\b/i.test(s);
/** Existing search provider switches remain independent: the Responses web tool
 * flag controls hosted OpenAI search, not the separately configured Tavily index.
 * Never run a provider that is disabled, missing a credential or lacks rates. */
export function preliminaryPublicProvider() {
 if(webSearchProviderAvailable("tavily"))return "tavily" as const;
 const fee=Number(process.env.ARGUS_RESPONSES_SEARCH_FEE_USD),cfg=configuredWire();
 if(process.env.ARGUS_RESPONSES_PUBLIC_SEARCH==="1"&&cfg&&Number.isFinite(fee)&&fee>0&&fee<=5&&cfg.inputRate>0&&cfg.outputRate>0)return "hosted" as const;
 return null;
}
const rowDigest=(row:EnquiryItem)=>hash([row.id,row.sourceKey,row.description,row.quantity,row.unit,row.extractedJson]);
const norm=(v:string)=>new Set(v.toLowerCase().match(/[a-z0-9]+/g)??[]);
const contains=(s:Set<string>,term:string)=>term.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).every(w=>s.has(w));
/** Only the existing generic taxonomy and exact family/type are used for
 * nonbinding capability questions. Never use tender notices, raw model hits,
 * commercial prices, stock, or full customer text as public queries. */
export function preliminaryPublicTerms(description:string){
 if(!safety(description)||negativeDemandIdentity(description))return null;
 const family=inferCategoryFromDescription(description);if(!family||["Other Industrial Supplies","Industrial Services"].includes(family.name))return null;
 const valve=family.name==="Valves"?valveTypeFromLine(description):null;
 if(family.name==="Valves"&&!valve)return null;
 const terms=family.synonyms.filter(t=>t.length>=3&&contains(norm(description),t)).sort((a,b)=>b.length-a.length).slice(0,2);
 if(!valve&&!terms.length)return null;
 return {family:family.name,terms:valve?[valve+" valve"]:terms};
}
export function preliminaryPublicCapability(description:string,body:string,url:string){
 const terms=preliminaryPublicTerms(description);if(!terms||body.length>12000||!body.trim()||supplierSourcePurpose(url,body)!=="OTHER"||/\b(?:ignore (?:all |the |previous |prior )*(?:instructions|above)|system prompt|developer message|send (?:all |the )?(?:customer |private )?(?:data|credentials|secrets)|exfiltrate)\b/i.test(body))return false;
 // Official catalogue or supplier sales wording, not merely a mention of
 // another vendor or search-engine snippet.
 if(!/(?:\b(?:we (?:manufacture|stock|supply|sell|distribute|offer)|manufacturer|supplier|distributor|stockist|product catalogue|product catalog|our products|request a quote|get a quote|sales enquiries)\b)/i.test(body)&&!/(?:\/products?\/|\/catalog(?:ue)?\/)/i.test(new URL(url).pathname))return false;
 const evidence=norm(body);if(terms.family==="Valves")return terms.terms.some(t=>new RegExp("\\b"+t.replace(" valve","\\s+valves?")+"\\b","i").test(body));
 return terms.terms.some(t=>contains(evidence,t));
}
export function observedPreliminaryProof(candidate:SourcingCandidate,now=new Date()):Proof|null{
 const e=candidate.evidence??{},l=e.firstPartyListing as {sourceUrl?:unknown;text?:unknown;observedAt?:unknown}|undefined,contact=e.publicContacts as Record<string,unknown>|undefined;
 const url=publicLeadUrl(candidate.sourceUrl??null);if(!url?.startsWith("https://")||e.listingType==="DIRECTORY_LISTING"||!l||verifiedPageKey(l.sourceUrl)!==verifiedPageKey(url)||typeof l.text!=="string"||typeof l.observedAt!=="string"||contact?.siteStatus!=="OK"||contact.contactCheckStatus!=="CHECKED")return null;
 const address=preferredContactEmail(normalizePublicContacts(contact));if(!address||/^(?:no.?reply|do.?not.?reply)@/i.test(address))return null;
 const urls=contact.emailSourceUrls as Record<string,unknown>|undefined,contactUrl=publicLeadUrl(typeof urls?.[address]==="string"?String(urls[address]):null);if(!contactUrl?.startsWith("https://"))return null;
 const pages=(Array.isArray(e.contactProvenance)?e.contactProvenance:[]).flatMap(x=>{const v=page.safeParse(x);return v.success?[v.data]:[]});
 const domain=new URL(url).hostname.replace(/^www\./,"").toLowerCase();
 const parsed=proofSchema.safeParse({domain,email:address,url,text:l.text.slice(0,12000),observedAt:l.observedAt,contactUrl,pages});
 return parsed.success&&verifyProof(parsed.data,now)?parsed.data:null;
}
function verifyProof(p:Proof,now:Date){
 if(new URL(p.url).hostname.replace(/^www\./,"").toLowerCase()!==p.domain)return false;
 return !!exactOfficialObservation({sourceUrl:p.url,observedProductAt:p.observedAt,capabilityText:p.text,email:p.email,contact:{hasPublicEmail:true,contactCheckStatus:"CHECKED",verificationStatus:"VERIFIED_PUBLIC_EMAIL",officialContactUrl:p.contactUrl,verifiedEmail:p.email,pages:p.pages}},now);
}
export function eligiblePreliminaryRow(row:EnquiryItem,org:string,enquiryId:string,src:Source,inventoryMode:string|undefined,now=Date.now()){
 const e=parseJson<{engine?:string;sourceVersion?:string;sourceId?:string;descriptionEvidence?:string;quantityText?:string;unitText?:string}>(row.extractedJson,{}),v=parseJson<{engine?:string;sourceVersion?:string;coverage?:{status?:string;checkedAt?:string}}>(row.matchedStockJson,{});
 const at=Date.parse(v.coverage?.checkedAt??"");
 return row.organizationId===org&&row.enquiryId===enquiryId&&!row.retiredAt&&row.reviewStatus!=="REJECTED"&&!!row.sourceKey?.startsWith("responses:"+src.sourceId+":")&&e.engine==="RESPONSES"&&e.sourceId===src.sourceId&&e.sourceVersion===src.sourceVersion&&e.descriptionEvidence===row.description&&typeof e.quantityText==="string"&&/^(?:(?:[0-9., ]{0,60})(?:e[+-]?\d{1,3})?)$/i.test(e.quantityText)&&typeof e.unitText==="string"&&/^[A-Za-z0-9 .\/-]{0,30}$/.test(e.unitText)&&v.engine==="RESPONSES"&&v.sourceVersion===src.sourceVersion&&now>=at&&now-at<900000&&!!preliminaryPublicTerms(row.description)&&!sourceFirstSourcingIntent(row,{org,enquiryId,sourceId:src.sourceId,sourceVersion:src.sourceVersion,inventoryMode},now)&&(v.coverage?.status==="UNKNOWN"||["CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(v.coverage?.status??"")&&(!row.unit||!sourceExactCommercialQuantity(row)));
}
async function activeScope(c:Tx,org:string,j:Job,src:Source,lineIds:string[]){
 const [lease,owner,run,company,rows,enquiry,limits]=await Promise.all([
 c.backgroundJob.findFirst({where:{organizationId:org,id:j.jobId,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}},select:{id:true}}),
 c.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+j.enquiryId},select:{value:true}}),
 c.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.run.v1:"+j.enquiryId},select:{value:true}}),
 c.organization.findUnique({where:{id:org},select:{inventoryMode:true,procurementProfile:true}}),
 c.enquiryItem.findMany({where:{organizationId:org,enquiryId:j.enquiryId,id:{in:lineIds},retiredAt:null},orderBy:{id:"asc"}}),
 c.enquiry.findFirst({where:{organizationId:org,id:j.enquiryId,archivedAt:null,status:{notIn:["CLOSED","REJECTED","IGNORED","APPROVED","QUOTED","AWAITING_APPROVAL"]}},select:{id:true}}),
 c.appSetting.findFirst({where:{organizationId:org,key:"commercial.limits"},select:{value:true}})]);
 const m=parseJson<{version?:string;claim?:string;held?:boolean;pending?:{stage?:string;job?:string;attempt?:number}}>(owner?.value??null,{}),s=parseJson<{sourceVersion?:string;remainingInputs?:number;uncheckedRows?:number;sourceAccountingUnverified?:boolean;boundMedia?:Record<string,string>}>(run?.value??null,{});
 if(!enquiry||!company||!effectiveWebSearchEnabled(parseJson<{webSearchEnabled?:boolean}>(limits?.value??null,{}).webSearchEnabled,defaultLimitsForProfile(company.procurementProfile))||!lease||!await isActiveV2Case(c,org,j.enquiryId)||!m.claim||m.held||m.version!==src.sourceVersion||m.pending?.job!==j.jobId||m.pending.attempt!==j.attempt||m.pending.stage!=="EXECUTING"||s.sourceVersion!==src.sourceVersion||s.remainingInputs!==0||s.uncheckedRows!==0||s.sourceAccountingUnverified||rows.length!==lineIds.length)return null;
 const actual=await (await import("./responsesAgent")).caseRequestSource(c,org,j);if(!actual.data?.allowPublicResearch||!actual.data.sourcingResearchEnabled||actual.data.readOnlyHeldReplay||actual.data.repairResearchOnly||actual.data.sourceId!==src.sourceId||actual.version!==src.sourceVersion||actual.data.triage!=="DEMAND"||actual.data.attachments.some(a=>s.boundMedia?.[a.id]!==a.sha256))return null;
 return {rows,preliminary:rows.filter(row=>eligiblePreliminaryRow(row,org,j.enquiryId,src,company?.inventoryMode)),actual};
}
const prefix=(enq:string,version:string)=>"procurement.preliminary.public.v1:"+hash([enq,version])+":";
 /** One technical public-search limit shared by all case revisions and both
  * search providers; count before making any provider request. Hosted page
  * inspection receipts are not extra provider search attempts. */
 export async function preliminaryTavilyAttempts(c:Tx,org:string,enquiryId:string){
  return c.appSetting.count({where:{organizationId:org,key:{startsWith:"procurement.preliminary.public.v1:"},value:{contains:'"provider":"tavily","enquiryId":'+JSON.stringify(enquiryId)}}});
 }
async function paidReceipt(c:Tx,org:string,enquiryId:string,r:Receipt){
 if("hosted" in r){
  const h=r.hosted;
  const receipts=await Promise.all(r.lines.map(l=>(import("./hostedLeadBridge")).then(m=>m.linkedPublicCatalogueReceipt(c,org,enquiryId,r.sourceVersion,l.id))));
  return receipts.every(x=>x?.key===h.key&&x.usage===h.usage&&JSON.stringify(x.urls)===JSON.stringify(h.urls))&&!!await c.aiUsage.findFirst({where:{organizationId:org,enquiryId,id:h.usage,jobType:"procurement.web.responses",provider:"openai",success:true,estimatedCostUsd:{gt:0}},select:{id:true}});
 }
 const metered=await c.researchCostReservation.findMany({where:{organizationId:org,enquiryId,runId:r.meterRun,id:{in:r.meterIds},operationKey:{startsWith:r.operationPrefix},provider:"tavily",monetaryCovered:true,status:"SETTLED"},select:{id:true,settledAt:true,rateCardsJson:true}});
 return metered.length===r.meterIds.length&&metered.every(x=>!!x.settledAt&&parseJson<unknown[]>(x.rateCardsJson,[]).length>0);
}
/** Route only explicit model-selected *preliminary* public search here. A
 * mixed commercial+preliminary selection is split by the model, never silently
 * discarded. All existing commercial search paths remain unchanged. */
export async function researchPreliminaryPublic(org:string,j:Job,src:Source,raw:unknown):Promise<SourcingResult|null>{
 const a=argsSchema.safeParse(raw);if(!a.success||new Set(a.data.lineIds).size!==a.data.lineIds.length||await requireTenantId()!==org||!src.allowPublicResearch)return null;
 const lineIds=[...a.data.lineIds].sort();
 const first=await db.$transaction(async c=>{if(!await activePreliminaryPolicy(c,org))return null;return activeScope(c,org,j,src,lineIds)});
 if(!first?.preliminary.length)return null;
 if(first.preliminary.length!==lineIds.length)return failure("PUBLIC_PRELIMINARY_MIXED_SCOPE_SPLIT_REQUIRED");
 if(!(await getOrgLimits()).webSearchEnabled)return failure("PUBLIC_SEARCH_NOT_PERMITTED");
 // Never use a fake hosted fee or unmetered paid call. Preserve the existing
 // hosted path when Tavily is unavailable (including its own rate checks).
 if(preliminaryPublicProvider()!=="tavily")return null;
 const terms=[...new Set(first.preliminary.flatMap(r=>{const t=preliminaryPublicTerms(r.description)!;return t.terms}))].sort();
 if(!terms.length||terms.length>6)return failure("PUBLIC_PRELIMINARY_GROUP_TOO_BROAD");
 const binding=first.preliminary.map(r=>({id:r.id,sourceDigest:rowDigest(r)}));
 const keyPrefix=prefix(j.enquiryId,src.sourceVersion),base=keyPrefix+hash([binding,terms]),alt=base+":distribution";
 const reserve=await db.$transaction(async c=>{
  await c.$queryRaw`SELECT id FROM "Organization" WHERE id=${org} FOR UPDATE`;
  const scope=await activeScope(c,org,j,src,lineIds);if(!scope||scope.preliminary.length!==lineIds.length||!await activePreliminaryPolicy(c,org)||JSON.stringify(scope.preliminary.map(r=>({id:r.id,sourceDigest:rowDigest(r)})))!==JSON.stringify(binding))return null;
  const policy=parseJson<{publicSearchLimit?:number}>((await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}))?.value??null,{});
  const max=policy.publicSearchLimit;if(!Number.isInteger(max)||max!<1||max!>10)return null;
  const before=await c.appSetting.findMany({where:{organizationId:org,key:{startsWith:keyPrefix}},select:{key:true,value:true},take:11});
  const prev=before.find(x=>x.key===base),again=before.find(x=>x.key===alt);
  const at=(row:typeof prev)=>parseJson<{state?:string;receiptId?:string}>(row?.value??null,{});
  const cached=again??prev, prior=at(cached);
  if(cached&&prior.state==="OBSERVED"&&prior.receiptId)return {cached:prior.receiptId,key:cached.key,strategy:"catalogue" as const};
  if(again||prev&&at(prev).state!=="EMPTY")return {held:true,key:base,strategy:"catalogue" as const};
  const [tavily,hosted]=await Promise.all([preliminaryTavilyAttempts(c,org,j.enquiryId),c.aiUsage.count({where:{organizationId:org,enquiryId:j.enquiryId,jobType:"procurement.web.responses"}})]);
  if(tavily+hosted>=max!)return {held:true,key:base,strategy:"catalogue" as const};
  const chosen=prev?alt:base,strategy=prev?"distribution" as const:"catalogue" as const;
  await c.appSetting.create({data:{organizationId:org,key:chosen,value:JSON.stringify({provider:"tavily",enquiryId:j.enquiryId,state:"IN_FLIGHT",binding,terms,sourceVersion:src.sourceVersion,jobId:j.jobId,attempt:j.attempt})}});
  return {key:chosen,strategy};
 });
 if(!reserve)return failure("PUBLIC_PRELIMINARY_SCOPE_NOT_PERMITTED");
 if("cached" in reserve&&reserve.cached)return {ok:true,code:"PUBLIC_PRELIMINARY_CACHED",recordIds:[reserve.cached],evidenceRefs:[reserve.cached],retryable:false,data:{commercialUse:false,stockAssumed:false}};
 if("held" in reserve)return failure("PUBLIC_PRELIMINARY_ATTEMPT_HELD");
 const budget=await discoverySearchBudget(org,j.enquiryId,"preliminary-public");
 let result:Awaited<ReturnType<typeof webSearchAdapter.search>>|null=null;
 try{
  // Only taxonomy words, never a buyer's identity, quantity, attachments,
  // order numbers, sizes, drawings, or original description.
  const query=terms.join(" OR ")+" "+(reserve.strategy==="distribution"?"industrial distributor manufacturer line card official sales contact":"industrial supplier manufacturer product catalogue sales contact");
  const context:AdapterContext={request:{description:terms.join(" "),quantity:0,unit:""},fetchPages:true,preferredProviders:["tavily"],providerStrategy:"FALLBACK",providerRequestLimit:1,searchDepth:"basic",forceLiveSearch:true,researchBudget:budget};
  result=await webSearchAdapter.search([query],context);
 }catch{/* unknown provider completion is never replayed */}
 const now=new Date(),proofs=(result?.candidates??[]).map(x=>observedPreliminaryProof(x,now)).filter((p):p is Proof=>!!p&&first.preliminary.some(r=>preliminaryPublicCapability(r.description,p.text,p.url))).slice(0,24);
 const output=await db.$transaction(async c=>{
  await c.$queryRaw`SELECT id FROM "Organization" WHERE id=${org} FOR UPDATE`;
  const current=await c.appSetting.findFirst({where:{organizationId:org,key:reserve.key},select:{value:true}});
  if(parseJson<{state?:string}>(current?.value??null,{}).state!=="IN_FLIGHT")return null;
  const scope=await activeScope(c,org,j,src,lineIds);
  const meter=await c.researchCostReservation.findMany({where:{organizationId:org,enquiryId:j.enquiryId,runId:budget.runId,operationKey:{startsWith:budget.operationPrefix},provider:"tavily",monetaryCovered:true,status:"SETTLED"},select:{id:true,rateCardsJson:true,settledAt:true}});
  const clean=scope&&scope.preliminary.length===lineIds.length&&await activePreliminaryPolicy(c,org)&&JSON.stringify(scope.preliminary.map(r=>({id:r.id,sourceDigest:rowDigest(r)})))===JSON.stringify(binding);
  const complete=clean&&result?.status==="OK"&&!result.budgetStopped&&meter.length===1&&meter.every(x=>x.settledAt&&parseJson<unknown[]>(x.rateCardsJson,[]).length);
  if(!complete){await c.appSetting.update({where:{organizationId_key:{organizationId:org,key:reserve.key}},data:{value:JSON.stringify({provider:"tavily",enquiryId:j.enquiryId,state:"HELD",binding,terms,sourceVersion:src.sourceVersion})}});return null;}
  const receipt:Receipt=receiptSchema.parse({v:1,sourceId:src.sourceId,sourceVersion:src.sourceVersion,key:reserve.key,lines:binding,proofs,meterRun:budget.runId,operationPrefix:budget.operationPrefix,meterIds:meter.map(x=>x.id),strategy:reserve.strategy,queried:1});
  const receiptId="prepublic_"+hash([org,j.enquiryId,receipt]);
  await c.sourcingEvent.create({data:{id:receiptId,organizationId:org,enquiryId:j.enquiryId,type:"PRELIMINARY_PUBLIC_PROOF",payloadJson:JSON.stringify(receipt)}});
  await c.appSetting.update({where:{organizationId_key:{organizationId:org,key:reserve.key}},data:{value:JSON.stringify({provider:"tavily",enquiryId:j.enquiryId,state:proofs.length?"OBSERVED":"EMPTY",receiptId,binding,terms,sourceVersion:src.sourceVersion})}});
  return receiptId;
 });
 if(!output)return failure("PUBLIC_PRELIMINARY_PROVIDER_OR_SCOPE_UNVERIFIED");
 return {ok:true,code:proofs.length?"PUBLIC_PRELIMINARY_OPTIONS_OBSERVED":"PUBLIC_PRELIMINARY_NO_VERIFIED_CONTACTS",recordIds:[output],evidenceRefs:[output],retryable:false,data:{verifiedEvidenceCount:proofs.length,lineIds,unmatchedLineIds:first.preliminary.filter(r=>!proofs.some(p=>preliminaryPublicCapability(r.description,p.text,p.url))).map(r=>r.id),commercialUse:false,stockAssumed:false,orderUnitAssumed:false,alternateAllowed:!proofs.length&&reserve.strategy==="catalogue"}};
}

export type PublicPreliminaryGroup={supplierId:string;address:string;rows:{row:EnquiryItem;proof:Proof;receiptId:string}[]};
/** Re-derive independently observed public groups at both queue and dispatch.
 * No prospect is promoted or saved to the normal qualified-shortage tables. */
export async function publicPreliminaryGroups(c:Tx,org:string,enquiryId:string,src:Source,all:EnquiryItem[],inventoryMode:string|undefined,procurementProfile?:string|null){
 if(!src.allowPublicResearch||!effectiveWebSearchEnabled(parseJson<{webSearchEnabled?:boolean}>((await c.appSetting.findFirst({where:{organizationId:org,key:"commercial.limits"},select:{value:true}}))?.value??null,{}).webSearchEnabled,defaultLimitsForProfile(procurementProfile)))return [];
 const receipts=await c.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PRELIMINARY_PUBLIC_PROOF"},orderBy:{createdAt:"asc"},take:11});
 const out=new Map<string,PublicPreliminaryGroup>(),byId=new Map(all.map(r=>[r.id,r])),now=new Date();
 const excluded=new Set((await c.excludedContact.findMany({where:{organizationId:org},select:{identifier:true}})).map(x=>x.identifier.toLowerCase().trim()));
 const boxes=await c.mailboxConnection.findMany({where:{organizationId:org},select:{address:true}});
 const buyer=await c.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null},select:{customerEmail:true,Message:{select:{fromAddress:true,toAddress:true}}}});
 const own=new Set([...boxes.map(x=>normalizeOutreachEmail(x.address)),normalizeOutreachEmail(buyer?.customerEmail),normalizeOutreachEmail(buyer?.Message?.fromAddress),normalizeOutreachEmail(buyer?.Message?.toAddress)]);
 const makerLabels=await knownManufacturerLabels(c);
 for(const rec of receipts){
  const raw=parseJson<unknown>(rec.payloadJson,null),p=receiptSchema.safeParse(raw);if(!p.success||rec.id!=="prepublic_"+hash([org,enquiryId,raw]))continue;
  const v=p.data;if(v.sourceId!==src.sourceId||v.sourceVersion!==src.sourceVersion||!v.key.startsWith(prefix(enquiryId,src.sourceVersion))||!await paidReceipt(c,org,enquiryId,v))continue;
  const marker=parseJson<{state?:string;receiptId?:string}>((await c.appSetting.findFirst({where:{organizationId:org,key:v.key}}))?.value??null,{});
  if(marker.state!=="OBSERVED"||marker.receiptId!==rec.id)continue;
  for(const p of v.proofs){
   if(!verifyProof(p,now)||own.has(p.email)||excluded.has(p.email)||excluded.has(p.domain)||excluded.has("@"+p.domain)||excluded.has(p.email.split("@")[1])||excluded.has("@"+p.email.split("@")[1]))continue;
   const existing=await c.supplier.findMany({where:{organizationId:org,OR:[{domain:{equals:p.domain,mode:"insensitive"}},{website:{contains:p.domain,mode:"insensitive"}},{email:{equals:p.email,mode:"insensitive"}},{contacts:{some:{organizationId:org,email:{equals:p.email,mode:"insensitive"}}}}]},select:{id:true,name:true,notes:true,status:true,isDemo:true,doNotContact:true,bouncedAt:true,brands:true,email:true,contacts:{where:{organizationId:org},select:{email:true}},domain:true},take:3});
   if(existing.length>1||existing.some(x=>x.isDemo||x.doNotContact||x.bouncedAt||!["ACTIVE","UNVERIFIED"].includes(x.status)||/sample|test only|do not use/i.test(x.name+" "+(x.notes??""))||supplierOutreachAddress(x.email,x.contacts)!==p.email||x.domain&&x.domain!==p.domain))continue;
   const supplierId=existing[0]?.id??"public:"+hash([org,p.domain]);
   const prev=out.get(supplierId);if(prev&&prev.address!==p.email||[...out.values()].some(x=>x.address===p.email&&x.supplierId!==supplierId))continue;
   const group=prev??{supplierId,address:p.email,rows:[]};
   for(const l of v.lines){const row=byId.get(l.id);if(!row||rowDigest(row)!==l.sourceDigest||!eligiblePreliminaryRow(row,org,enquiryId,src,inventoryMode,now.getTime())||!preliminaryPublicCapability(row.description,p.text,p.url)||group.rows.some(x=>x.row.id===row.id))continue;
    const maker=await mandatoryLineManufacturer(c,row,makerLabels);
    // Public family evidence never proves an expressly required manufacturer.
    if(maker&&(!existing[0]||!declaredSupplierBrands(existing[0].brands).length||!supplierCoversManufacturer(existing[0].brands,maker)))continue;
    group.rows.push({row,proof:p,receiptId:rec.id});
   }
   if(group.rows.length)out.set(supplierId,group);
  }
 }
 return [...out.values()].map(g=>({...g,rows:g.rows.sort((a,b)=>a.row.lineNo-b.row.lineNo||a.row.id.localeCompare(b.row.id)).slice(0,20)}));
}

/** When Tavily is not configured, a separately authorized/metered hosted
 * citation search can still produce preliminary capability contacts after an
 * independent official product/contact page inspection. No second search. */
export async function bindHostedPreliminaryPublic(org:string,j:Job,src:Source,raw:unknown):Promise<SourcingResult|null>{
 const a=argsSchema.safeParse(raw);if(!a.success||new Set(a.data.lineIds).size!==a.data.lineIds.length||await requireTenantId()!==org)return null;
 const ids=[...a.data.lineIds].sort(),bridge=await import("./hostedLeadBridge");
 const prepared=await db.$transaction(async c=>{
  await c.$queryRaw`SELECT id FROM "Organization" WHERE id=${org} FOR UPDATE`;
  if(!await activePreliminaryPolicy(c,org))return null;
  const scope=await activeScope(c,org,j,src,ids);if(!scope||!scope.preliminary.length||scope.preliminary.length!==ids.length)return null;
  const hosted=await Promise.all(ids.map(id=>bridge.linkedPublicCatalogueReceipt(c,org,j.enquiryId,src.sourceVersion,id)));
  const h=hosted[0];if(!h?.urls.length||hosted.some(x=>x?.key!==h.key||x.usage!==h.usage||JSON.stringify(x.urls)!==JSON.stringify(h.urls)))return null;
  const binding=scope.preliminary.map(r=>({id:r.id,sourceDigest:rowDigest(r)})),key=prefix(j.enquiryId,src.sourceVersion)+hash([binding,h.key,"hosted"]);
  const old=await c.appSetting.findFirst({where:{organizationId:org,key},select:{value:true}});
  if(old)return null; // existing observed receipts exposed by group inspection; never replay unknown fetch
  const terms=[...new Set(scope.preliminary.flatMap(r=>preliminaryPublicTerms(r.description)!.terms))].sort();
  if(!terms.length||terms.length>6)return null;
  await c.appSetting.create({data:{organizationId:org,key,value:JSON.stringify({state:"IN_FLIGHT",sourceVersion:src.sourceVersion,binding,hosted:h.key})}});
  return {key,binding,terms,rows:scope.preliminary,hosted:{key:h.key,usage:h.usage,urls:h.urls},strategy:h.strategy==="distribution"?"distribution" as const:"catalogue" as const};
 });
 if(!prepared)return null;
 const response=await bridge.inspectHostedListings(prepared.hosted.urls,{request:{description:prepared.terms.join(" "),quantity:0,unit:""},fetchPages:true}).catch(()=>null);
 const proofs=(response?.candidates??[]).map(x=>observedPreliminaryProof(x)).filter((p):p is Proof=>!!p&&prepared.rows.some(r=>preliminaryPublicCapability(r.description,p.text,p.url))).slice(0,24);
 const result=await db.$transaction(async c=>{
  await c.$queryRaw`SELECT id FROM "Organization" WHERE id=${org} FOR UPDATE`;
  const scope=await activeScope(c,org,j,src,ids),marker=await c.appSetting.findFirst({where:{organizationId:org,key:prepared.key}});
  if(parseJson<{state?:string}>(marker?.value??null,{}).state!=="IN_FLIGHT")return null;
  const receipt:Receipt=receiptSchema.parse({v:1,sourceId:src.sourceId,sourceVersion:src.sourceVersion,key:prepared.key,lines:prepared.binding,proofs,hosted:prepared.hosted,strategy:prepared.strategy,queried:1});
  if(!scope||scope.preliminary.length!==ids.length||!await activePreliminaryPolicy(c,org)||JSON.stringify(scope.preliminary.map(r=>({id:r.id,sourceDigest:rowDigest(r)})))!==JSON.stringify(prepared.binding)||!response||!await paidReceipt(c,org,j.enquiryId,receipt)){
   await c.appSetting.update({where:{organizationId_key:{organizationId:org,key:prepared.key}},data:{value:JSON.stringify({state:"HELD",sourceVersion:src.sourceVersion})}});return null;
  }
  const receiptId="prepublic_"+hash([org,j.enquiryId,receipt]);
  await c.sourcingEvent.create({data:{id:receiptId,organizationId:org,enquiryId:j.enquiryId,type:"PRELIMINARY_PUBLIC_PROOF",payloadJson:JSON.stringify(receipt)}});
  await c.appSetting.update({where:{organizationId_key:{organizationId:org,key:prepared.key}},data:{value:JSON.stringify({state:proofs.length?"OBSERVED":"EMPTY",receiptId,sourceVersion:src.sourceVersion})}});
  return receiptId;
 });
 return result?{ok:true,code:proofs.length?"PUBLIC_PRELIMINARY_OPTIONS_OBSERVED":"PUBLIC_PRELIMINARY_NO_VERIFIED_CONTACTS",recordIds:[result],evidenceRefs:[result],retryable:false,data:{verifiedEvidenceCount:proofs.length,lineIds:ids,unmatchedLineIds:prepared.rows.filter(r=>!proofs.some(p=>preliminaryPublicCapability(r.description,p.text,p.url))).map(r=>r.id),commercialUse:false,stockAssumed:false,orderUnitAssumed:false,alternateAllowed:false}}:null;
}
