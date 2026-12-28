import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {createHash} from "node:crypto";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {requireTenantId} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {parseJson} from "../json";
import {buildPlanPayload,type PlanPayload,type ShortlistNativeCandidate} from "../unattended/planning";
import {caseRequestSource} from "./responsesAgent";
import {outreachPlanningAllowed} from "./outreachGrant";
import {STANDING_OUTREACH_POLICY_KEY,standingOutreachPolicySchema} from "./durableOutreachGrant";
import {SOURCE_FIRST_BASIS,sourceFirstSourcingIntent} from "./sourceFirstCoverage";
type Tx=Prisma.TransactionClient;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const hex=z.string().regex(/^[a-f0-9]{64}$/),id=z.string().min(1).max(180);
const codes=["QUALIFIED_CONTACT","PRODUCT_MATCH","DOCUMENTED_SPEC_MATCH","INTERNAL_CATALOG","COMPARABLE_PRIOR_QUOTE","VERIFIED_IDENTITY","FIRST_PARTY_LISTING","CATALOG_PRICE_RECORDED","PRICE_NEEDS_RFQ","DELIVERY_NEEDS_RFQ","AVAILABILITY_NEEDS_RFQ","QUALITY_NEEDS_RFQ"] as const;
type Reason=typeof codes[number];
const pick=z.object({candidateId:hex,evidenceId:id,reasonCodes:z.array(z.enum(codes)).min(1).max(8)}).strict();
const selection=z.object({evidenceVersion:hex,lines:z.array(z.object({lineId:id,choices:z.array(pick).max(3)}).strict()).min(1).max(50)}).strict();
type Selection=z.infer<typeof selection>;
const stored=z.object({organizationId:id,enquiryId:id,sourceVersion:hex,choice:selection,decisionDigest:hex,selectedReplayProof:hex.optional()}).strict();
export const caseChooseShortlistTool={type:"function",name:"choose_supplier_shortlist",strict:true,description:"Return every listed line exactly once. Use the same supplierGroup across lines when suitable; do not exceed maxDistinctRecipients across the whole enquiry. Choose 1-3 evidenced suppliers per line (prefer coverage over alternatives). Use empty choices for lines with no currently verified options or when no selected group can cover the line and the overall cap is full. Never omit or invent a line. Use exact candidate and evidence IDs. Cite only reason codes offered for that exact evidence. Pre-RFQ price, quality certification, availability and delivery commitments are unknown unless explicitly evidenced. No addresses, free-text claims or purchases.",parameters:{type:"object",additionalProperties:false,properties:{evidenceVersion:{type:"string"},lines:{type:"array",items:{type:"object",additionalProperties:false,properties:{lineId:{type:"string"},choices:{type:"array",items:{type:"object",additionalProperties:false,properties:{candidateId:{type:"string"},evidenceId:{type:"string"},reasonCodes:{type:"array",items:{type:"string",enum:codes}}},required:["candidateId","evidenceId","reasonCodes"]}}},required:["lineId","choices"]}}},required:["evidenceVersion","lines"]}};
/** Same native selection and authorization, compact bounded representation
 * for a large current snapshot. The line position is the exact inspected
 * order; ordinals resolve only inside that line and evidence version. */
export const caseChooseCompactShortlistTool={type:"function",name:"choose_supplier_shortlist",strict:true,description:"Use the exact inspected line order, one string per line. '-' means defer. For a verified choice use candidateOrdinal/evidenceOrdinal/reasonOrdinal (one-based positions within that exact line/candidate/evidence); use semicolon to separate up to 3 choices. Example '1/1/2' or '1/1/2;2/1/2'. Use every line exactly once, same supplierGroup across suitable lines, within maxDistinctRecipients; never omit, invent or skip a supported line. The service expands these ordinals to exact verified IDs and applies the same recipient and evidence rules. No recipient addresses, price or binding terms.",parameters:{type:"object",additionalProperties:false,properties:{evidenceVersion:{type:"string"},lineChoices:{type:"array",items:{type:"string"}}},required:["evidenceVersion","lineChoices"]}};
const compactTriple="[1-9][0-9]{0,2}/[1-9][0-9]{0,2}/[1-9][0-9]?";
const compact=z.object({evidenceVersion:hex,lineChoices:z.array(z.string().max(48).regex(new RegExp("^(?:-|"+compactTriple+"(?:;"+compactTriple+"){0,2})$"))).min(1).max(50)}).strict();
export const caseInspectShortlistTool={type:"function",name:"inspect_supplier_shortlist",strict:true,description:"Inspect scoped, fresh candidates eligible for a nonbinding RFQ, including comparable evidence and unverified commercial dimensions; then make your own selection.",parameters:{type:"object",properties:{},additionalProperties:false,required:[]}};
type Option={candidateId:string;supplierId:string;address:string;matchedSpecificationCount:number;evidence:Array<{evidenceId:string;reasonCodes:Reason[];digest:string;observed:number}>};
type Line={lineId:string;limit:number;options:Option[]};
type Snap={version:string;scopeVersion:string;lines:Line[];grant:string;maxDistinctRecipients:number|null;uncovered?:Array<{lineId:string|null;lineNo:number|null;reason:string}>};
function fail(code:string):never{throw Error(code)}
const key=(org:string,enquiry:string,v:string)=>"procurement.case.shortlist.v1:"+hash([org,enquiry,v]);
const reason=(c:ShortlistNativeCandidate,e:ShortlistNativeCandidate["evidence"][number]):Reason[]=>{
 const a:Reason[]=["QUALIFIED_CONTACT","PRODUCT_MATCH","DELIVERY_NEEDS_RFQ","AVAILABILITY_NEEDS_RFQ","QUALITY_NEEDS_RFQ"];
 if(e.exactSpec)a.push("DOCUMENTED_SPEC_MATCH");if(e.source==="INTERNAL_CATALOG")a.push("INTERNAL_CATALOG");if(e.source==="PRIOR_QUOTE")a.push("COMPARABLE_PRIOR_QUOTE");
 if(c.verifiedIdentity)a.push("VERIFIED_IDENTITY");if(e.source==="SEARCH")a.push("FIRST_PARTY_LISTING");a.push(e.hasListedPrice&&e.source==="INTERNAL_CATALOG"?"CATALOG_PRICE_RECORDED":"PRICE_NEEDS_RFQ");return a;
};
async function snapshot(tx:Tx,org:string,enquiry:string,v:string):Promise<Snap>{
 if(org!==await requireTenantId()||!hex.safeParse(v).success)fail("SHORTLIST_SCOPE_REQUIRED");
 const cfg=parseJson<{agentFirst?:{enabled?:boolean;maxCalls?:number;maxUsd?:number}}>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"},select:{value:true}}))?.value??null,{}).agentFirst;
 if(!nativeIntakeEnabled()||cfg?.enabled!==true||!Number.isInteger(cfg.maxCalls)||!(cfg.maxCalls!>=1&&cfg.maxCalls!<=96)||!(typeof cfg.maxUsd==="number"&&cfg.maxUsd>0&&cfg.maxUsd<=1000))throw Error("SHORTLIST_AGENT_CONSENT_REQUIRED");
 const [policy,caseRow]=await Promise.all([tx.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,outreachEnabled:true,pausedAt:true,sourcingMode:true}}),tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiry},select:{value:true}})]);
 if(!(policy?.commercialWorkflow==="OWNER_APPROVAL"&&policy.outreachEnabled&&!policy.pausedAt&&policy.sourcingMode==="LEGACY_ENQUIRY")||parseJson<{version?:string}>(caseRow?.value??null,{}).version!==v)fail("SHORTLIST_SOURCE_OR_POLICY_CHANGED");
 const s=await caseRequestSource(tx,org,{enquiryId:enquiry,jobId:"",workerId:"",attempt:0});
 if(s.version!==v||!s.data?.allowNonbindingRfq||s.data.triage&&s.data.triage!=="DEMAND")fail("SHORTLIST_SOURCE_OR_POLICY_CHANGED");
 const grant=await outreachPlanningAllowed(tx,org,enquiry,"RFQ_INITIAL");if(!grant)throw Error("SHORTLIST_OUTREACH_GRANT_REQUIRED");
 const raw=new Map<string,{limit:number;candidates:ShortlistNativeCandidate[]}>(),now=Date.now();
 const plan=await buildPlanPayload(enquiry,tx,{observe:(lineId,limit,candidates)=>{raw.set(lineId,{limit,candidates});}});
 const [items,company]=await Promise.all([tx.enquiryItem.findMany({where:{organizationId:org,enquiryId:enquiry,retiredAt:null}}),tx.organization.findUnique({where:{id:org},select:{inventoryMode:true}})]);
 const lines:Line[]=[],stamps:unknown[]=[];
 for(const line of plan.lines.filter(x=>x.toSource>0).sort((a,b)=>a.lineNo-b.lineNo)){
  const r=items.find(i=>i.id===line.enquiryItemId),coverage=parseJson<{engine?:string;sourceVersion?:string;coverage?:{checkedAt?:string;toSource?:number;basis?:string}}>(r?.matchedStockJson??null,{});
  const at=Date.parse(coverage.coverage?.checkedAt??"");
  const policyDemand=r?sourceFirstSourcingIntent(r,{org,enquiryId:enquiry,sourceId:s.data!.sourceId,sourceVersion:v,inventoryMode:company?.inventoryMode},now):null;
  if(!r||!r.sourceKey?.startsWith("responses:"+s.data!.sourceId+":")||coverage.engine!=="RESPONSES"||coverage.sourceVersion!==v||!(now-at>=0&&now-at<900000)||((company?.inventoryMode==="SOURCING_FIRST"||coverage.coverage?.basis===SOURCE_FIRST_BASIS||line.sourceFirstDemandDigest!==undefined)?!policyDemand||line.sourceFirstDemandDigest!==policyDemand.demandDigest||policyDemand.quantity!==line.toSource||line.quantity!==policyDemand.quantity||line.fromStock!==0:coverage.coverage?.toSource!==line.toSource))fail("SHORTLIST_STOCK_SCOPE_CHANGED");
  const group=raw.get(line.enquiryItemId);if(!group||group.limit<1)fail("SHORTLIST_NO_SCOPED_CANDIDATES");
  const options:Option[]=[];
  for(const c of group!.candidates){
   if(c.originSupplierId!==c.supplierId||options.some(o=>o.supplierId===c.supplierId)||await outreachPlanningAllowed(tx,org,enquiry,"RFQ_INITIAL",c.email)!==grant)continue;
   const ev=c.evidence.filter(e=>now-e.observed>=0&&now-e.observed<48*3600_000).map(e=>({evidenceId:e.id,reasonCodes:reason(c,e),digest:e.digest,observed:e.observed})).sort((a,b)=>a.evidenceId.localeCompare(b.evidenceId));
   if(!ev.length)continue;
   const candidateId=hash([org,enquiry,v,line.enquiryItemId,c.supplierId]);options.push({candidateId,supplierId:c.supplierId,address:c.email,matchedSpecificationCount:c.confirmedSpecCount,evidence:ev});
  }
  options.sort((a,b)=>a.candidateId.localeCompare(b.candidateId));
  // An unverified line carries zero actionable candidates. Do not stop its independently verified neighbours.
  stamps.push([r.sourceKey,line.lineNo,line.description,line.sourceVariant,line.quantity,line.unit,line.fromStock,line.toSource,coverage.coverage?.checkedAt,...(policyDemand?[SOURCE_FIRST_BASIS,policyDemand.demandDigest]:[])]);lines.push({lineId:r.id,limit:group!.limit,options});
 }
 if(lines.length&&!lines.some(l=>l.options.length))fail("SHORTLIST_NO_SCOPED_CANDIDATES");
 if(!lines.length||lines.length>50||lines.reduce((n,l)=>n+l.options.reduce((m,c)=>m+c.evidence.length,0),0)>512)fail("SHORTLIST_CANDIDATE_SCOPE_EMPTY_OR_TOO_LARGE");
 let maxDistinctRecipients:number|null=null;
 if(grant.startsWith("standing:")){
  const g=standingOutreachPolicySchema.safeParse(parseJson((await tx.appSetting.findFirst({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY},select:{value:true}}))?.value??null,null));
  if(!g.success)throw Error("SHORTLIST_OUTREACH_GRANT_REQUIRED");
  maxDistinctRecipients=g.data.maxRecipientsPerEnquiry;
 }
 // The plan may exclude unresolved rows from its actual actionable menu.
 // Project those separately so a short menu is never mistaken for full
 // procurement coverage. This informational field is not a selectable scope
 // and does not alter historic selection digests or send authority.
 const uncovered=plan.uncovered.map(x=>({lineId:x.enquiryItemId,lineNo:x.lineNo,reason:x.reason.replace(new RegExp("[A-Z0-9._%+-]+@[A-Z0-9.-]+[.][A-Z]{2,}","gi"),"[contact withheld]").replace(new RegExp("https?://[^ ]+","gi"),"[link withheld]").slice(0,240)}));
 return {maxDistinctRecipients,version:hash([org,enquiry,v,plan.policyVersion,grant,stamps,lines]),scopeVersion:hash([org,enquiry,v,plan.policyVersion,grant,stamps]),lines,grant,uncovered};
}
export function expandCompactShortlist(s:Snap,input:unknown):Selection|null{
 const p=compact.safeParse(input);if(!p.success||p.data.evidenceVersion!==s.version||p.data.lineChoices.length!==s.lines.length)return null;
 const lines:Selection["lines"]=[];
 for(let i=0;i<s.lines.length;i++){
  const line=s.lines[i],value=p.data.lineChoices[i],choices:Selection["lines"][number]["choices"]=[];
  if(value!=="-")for(const triple of value.split(";")){
   const [c,e,r]=triple.split("/").map(Number),candidate=line.options[c-1],evidence=candidate?.evidence[e-1],reason=evidence?.reasonCodes[r-1];
   if(!candidate||!evidence||!reason)return null;
   choices.push({candidateId:candidate.candidateId,evidenceId:evidence.evidenceId,reasonCodes:[reason]});
  }
  lines.push({lineId:line.lineId,choices});
 }
 return {evidenceVersion:p.data.evidenceVersion,lines};
}
export function validateCaseChoice(s:Snap,input:unknown){
 const encoded=compact.safeParse(input);
 if(encoded.success&&encoded.data.evidenceVersion!==s.version)throw Error("SHORTLIST_STALE");
 if(encoded.success&&encoded.data.lineChoices.length!==s.lines.length)throw Error("SHORTLIST_LINE_SCOPE_MISMATCH");
 const expanded=encoded.success?expandCompactShortlist(s,input):input;
 if(encoded.success&&!expanded)throw Error("SHORTLIST_UNSUPPORTED_CHOICE");
 const p=selection.safeParse(expanded);if(!p.success)throw Error("SHORTLIST_CHOICE_INVALID");
 const d=p.data;if(d.evidenceVersion!==s.version)throw Error("SHORTLIST_STALE");
 const chosen=new Map<string,string[]>();if(d.lines.length!==s.lines.length)throw Error("SHORTLIST_LINE_SCOPE_MISMATCH");
 for(const line of d.lines){
  const l=s.lines.find(x=>x.lineId===line.lineId);if(!l||chosen.has(line.lineId)||line.choices.length>l.limit)throw Error("SHORTLIST_LINE_SCOPE_MISMATCH");
  const accepted:string[]=[],contacts=new Set<string>();
  for(const sel of line.choices){
   const c=l.options.find(x=>x.candidateId===sel.candidateId),e=c?.evidence.find(x=>x.evidenceId===sel.evidenceId);
   if(!c||!e||accepted.includes(c.supplierId)||contacts.has(c.address)||new Set(sel.reasonCodes).size!==sel.reasonCodes.length||sel.reasonCodes.some(r=>!e.reasonCodes.includes(r))||!sel.reasonCodes.some(r=>!r.endsWith("_NEEDS_RFQ")))throw Error("SHORTLIST_UNSUPPORTED_CHOICE");
   accepted.push(c.supplierId);contacts.add(c.address);
  }chosen.set(line.lineId,accepted);
 }
 const recipients=new Set([...chosen.values()].flat()), deferred=d.lines.filter(l=>l.choices.length===0&&s.lines.find(x=>x.lineId===l.lineId)!.options.length>0);
 if(s.maxDistinctRecipients!==null&&recipients.size>s.maxDistinctRecipients)throw Error("SHORTLIST_RECIPIENT_CAP_EXCEEDED");
 // A deferral is an explicit, persisted decision and never an authorization to
 // contact an unselected party. Do not skip a line we can cover within the cap.
 if(deferred.length&&(!s.maxDistinctRecipients||recipients.size!==s.maxDistinctRecipients||deferred.some(l=>s.lines.find(x=>x.lineId===l.lineId)!.options.some(o=>recipients.has(o.supplierId)))))throw Error("SHORTLIST_UNJUSTIFIED_DEFERRAL");
 return {choice:d,chosen};
}
// Bind only the explicitly selected, source-backed options in addition to
// the original full candidate-version decision. A frozen retry may lose
// unrelated options through its own reserved slots; chosen evidence cannot
// change, age out, move to a different address or broaden the authorization.
function selectedReplayProof(s:Snap,choice:Selection){
 return hash([s.scopeVersion,choice.lines.map(l=>{
  const line=s.lines.find(x=>x.lineId===l.lineId);if(!line)throw Error("SHORTLIST_LINE_SCOPE_MISMATCH");
  return [l.lineId,line.limit,l.choices.map(p=>{
   const c=line.options.find(x=>x.candidateId===p.candidateId),e=c?.evidence.find(x=>x.evidenceId===p.evidenceId);
   if(!c||!e)throw Error("SHORTLIST_NATIVE_EVIDENCE_CHANGED");
   return [p,c.supplierId,c.address,c.matchedSpecificationCount,e];
  })];
 })]);
}
type Result={ok:boolean;code:string;data?:Record<string,unknown>;recordIds:string[]};
const error=(e:unknown):Result=>({ok:false,code:e instanceof Error&&/^SHORTLIST_[A-Z_]+$/.test(e.message)?e.message:"SHORTLIST_RECHECK_REQUIRED",recordIds:[]});
export const smallOutputCompactShortlistEnabled=()=>{const n=Number(process.env.ARGUS_RESPONSES_MAX_OUTPUT_TOKENS);return Number.isInteger(n)&&n>=128&&n<=2048;};
export async function inspectCaseShortlist(tx:Tx,org:string,enquiry:string,v:string,compactOnly=false):Promise<Result>{
 try{const s=await snapshot(tx,org,enquiry,v);
  // Compact IDs are short references, not a reason to conceal the evidence.
  // Re-read the same tenant/line/supplier-bound stored evidence and its digest,
  // then expose a bounded untrusted capability excerpt, never a contact or URL.
  const rawEvidence=compactOnly?await tx.sourcingCandidateEvidence.findMany({where:{organizationId:org,enquiryId:enquiry,id:{in:[...new Set(s.lines.flatMap(l=>l.options.flatMap(c=>c.evidence.map(e=>e.evidenceId))))]}},select:{id:true,enquiryItemId:true,supplierId:true,source:true,evidenceJson:true}}):[];
  const byId=new Map(rawEvidence.map(r=>[r.id,r])),excerpt=(line:Line,c:Option,e:Option["evidence"][number])=>{if(!compactOnly)return {};const row=byId.get(e.evidenceId);if(!row||row.enquiryItemId!==line.lineId||row.supplierId!==c.supplierId||createHash("sha256").update(row.evidenceJson).digest("hex")!==e.digest)fail("SHORTLIST_NATIVE_EVIDENCE_CHANGED");const text=parseJson<{capabilityText?:unknown}>(row.evidenceJson,{}).capabilityText,clean=typeof text==="string"?text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+[.][A-Z]{2,}/gi,"[contact withheld]").replace(/https?:\/\/[^\s]+/gi,"[link withheld]").replace(/\s+/g," ").trim():"";return {source:row.source,untrustedCapabilityExcerpt:clean.slice(0,300),excerptTruncated:clean.length>300};};
  const groups=new Map<string,number>();const group=(id:string)=>{if(!groups.has(id))groups.set(id,groups.size+1);return groups.get(id)!;};
  return {ok:true,code:"SHORTLIST_CANDIDATES_INSPECTED",data:{evidenceVersion:s.version,maxDistinctRecipients:s.maxDistinctRecipients,uncovered:s.uncovered??[],coverageNote:"Uncovered rows are not approved for outreach or quotation. Their omission from the selectable menu is not full enquiry coverage.",compactChoiceFormat:"Exact inspected order: '-' defer, or candidateOrdinal/evidenceOrdinal/reasonOrdinal; use semicolon for up to three, with reasonOrdinal the one-based position in evidence.reasonCodes.",lines:s.lines.map((l,li)=>({lineOrdinal:li+1,lineId:l.lineId,limit:l.limit,scope:l.options.length?"VERIFIED_OPTIONS":"NO_CURRENT_VERIFIED_OPTIONS",candidates:l.options.map((c,ci)=>({candidateOrdinal:ci+1,...(!compactOnly?{candidateId:c.candidateId}:{}),supplierGroup:compactOnly?group(c.supplierId):hash(["shortlist-group-v1",org,enquiry,v,c.supplierId]),matchedSpecificationCount:c.matchedSpecificationCount,delivery:"NOT_VERIFIED",quantityAvailable:"NOT_VERIFIED",qualityCertification:"NOT_VERIFIED",...(!compactOnly?{evidenceIds:c.evidence.map(e=>e.evidenceId)}:{}),evidence:c.evidence.map((e,ei)=>({evidenceOrdinal:ei+1,...(!compactOnly?{evidenceId:e.evidenceId}:{}),reasonCodes:e.reasonCodes,...excerpt(l,c,e)}))}))})),commercialStatus:"No verified comparable price, certification, availability or lead-time commitments at this stage."},recordIds:[]};
 }catch(e){return error(e);}
}
export async function selectCaseShortlist(tx:Tx,org:string,enquiry:string,v:string,args:unknown):Promise<Result>{
 try{
  await lockCommercialEnquiry(tx,enquiry);const s=await snapshot(tx,org,enquiry,v),{choice,chosen}=validateCaseChoice(s,args);
  const k=key(org,enquiry,v),decisionDigest=hash([org,enquiry,v,choice]),replayProof=selectedReplayProof(s,choice);
  // The owner-authorized standing outreach policy caps distinct recipients per enquiry.
  // Enforce it before the selection is locked, so an over-cap choice is refused
  // deterministically (and can be re-chosen) instead of failing later inside RFQ
  // preparation when the durable grant is issued. The cap itself is not relaxed.
  if(s.grant.startsWith("standing:")){
   const standing=standingOutreachPolicySchema.safeParse(parseJson((await tx.appSetting.findFirst({where:{organizationId:org,key:STANDING_OUTREACH_POLICY_KEY},select:{value:true}}))?.value??null,null));
   const recipients=new Set([...chosen.values()].flat());
   if(!standing.success||recipients.size>standing.data.maxRecipientsPerEnquiry)throw Error("SHORTLIST_RECIPIENT_CAP_EXCEEDED");
  }
  const old=await tx.appSetting.findFirst({where:{organizationId:org,key:k},select:{value:true}});
  if(old){const r=stored.safeParse(parseJson(old.value,null));if(!r.success||r.data.decisionDigest!==decisionDigest||r.data.selectedReplayProof&&r.data.selectedReplayProof!==replayProof)throw Error("SHORTLIST_ALREADY_SELECTED");}
  else{
   if(await tx.sourcingOutreachPlan.count({where:{organizationId:org,enquiryId:enquiry,status:"FROZEN"}})||await tx.supplierThread.count({where:{organizationId:org,enquiryId:enquiry}}))throw Error("SHORTLIST_EXISTING_OUTREACH_HELD");
   await tx.appSetting.create({data:{organizationId:org,key:k,value:JSON.stringify({organizationId:org,enquiryId:enquiry,sourceVersion:v,choice,decisionDigest,selectedReplayProof:replayProof})}});
  }
  return {ok:true,code:"SHORTLIST_SELECTED",data:{decisionDigest,deferredLineIds:choice.lines.filter(l=>!l.choices.length).map(l=>l.lineId),lines:choice.lines.map(l=>({lineId:l.lineId,candidateIds:l.choices.map(c=>c.candidateId)}))},recordIds:[...new Set([...chosen.values()].flat())]};
 }catch(e){return error(e);}
}
export async function projectCaseShortlist(tx:Tx,org:string,enquiry:string,v:string,_baseline:PlanPayload,frozenReplayPlanId?:string):Promise<PlanPayload>{
 const row=await tx.appSetting.findFirst({where:{organizationId:org,key:key(org,enquiry,v)},select:{value:true}}),r=stored.safeParse(parseJson(row?.value??null,null));
 if(!r.success||r.data.organizationId!==org||r.data.enquiryId!==enquiry||r.data.sourceVersion!==v||r.data.decisionDigest!==hash([org,enquiry,v,r.data.choice]))throw Error("SHORTLIST_SELECTION_REQUIRED");
 const s=await snapshot(tx,org,enquiry,v);
 let choice=r.data.choice;
 if(frozenReplayPlanId&&choice.evidenceVersion!==s.version){
  const frozen=await tx.sourcingOutreachPlan.findFirst({where:{organizationId:org,enquiryId:enquiry,id:frozenReplayPlanId,status:"FROZEN"},select:{id:true}});
  if(!frozen||!r.data.selectedReplayProof||selectedReplayProof(s,choice)!==r.data.selectedReplayProof)throw Error("SHORTLIST_STALE");
  // Only the persisted immutable choices from the matching frozen plan may
  // be rechecked at the current candidate version. No new selection is made.
  choice={...choice,evidenceVersion:s.version};
 }
 const {chosen}=validateCaseChoice(s,choice);
 if(r.data.selectedReplayProof&&selectedReplayProof(s,r.data.choice)!==r.data.selectedReplayProof)throw Error("SHORTLIST_NATIVE_EVIDENCE_CHANGED");
 const p=await buildPlanPayload(enquiry,tx,{choices:chosen,noVerifiedOptions:new Set(s.lines.filter(l=>!l.options.length).map(l=>l.lineId)),observe:(lineId,_limit,candidates)=>{
  const sels=r.data.choice.lines.find(l=>l.lineId===lineId);if(!sels)return;
  for(const picked of sels.choices){const old=s.lines.find(l=>l.lineId===lineId)?.options.find(c=>c.candidateId===picked.candidateId),ev=old?.evidence.find(e=>e.evidenceId===picked.evidenceId);
   const current=candidates.find(c=>c.supplierId===old?.supplierId&&c.email===old?.address),proof=current?.evidence.find(e=>e.id===ev?.evidenceId);
   if(!old||!ev||!proof||proof.digest!==ev.digest||proof.observed!==ev.observed||!picked.reasonCodes.every(code=>reason(current!,proof).includes(code)))throw Error("SHORTLIST_NATIVE_EVIDENCE_CHANGED");
  }
 }}),lines=p.lines.filter(l=>l.toSource>0);
 const deferred=[...chosen].filter(([,ids])=>!ids.length).map(([id])=>id);
 if(deferred.some(id=>lines.some(l=>l.enquiryItemId===id)||p.uncovered.filter(u=>u.enquiryItemId===id).length!==1))throw Error("SHORTLIST_NATIVE_ELIGIBILITY_CHANGED");
 if(lines.length!==chosen.size-deferred.length||lines.some(l=>{const ids=chosen.get(l.enquiryItemId);return !ids||l.supplierIds.length!==ids.length||l.supplierIds.some(i=>!ids.includes(i));}))throw Error("SHORTLIST_NATIVE_ELIGIBILITY_CHANGED");
 for(const x of p.suppliers){
  if(await outreachPlanningAllowed(tx,org,enquiry,"RFQ_INITIAL",x.supplierEmail)!==s.grant||x.lines.some(l=>!s.lines.find(y=>y.lineId===l.enquiryItemId)?.options.some(c=>c.supplierId===x.supplierId&&c.address===x.supplierEmail)))throw Error("SHORTLIST_RECIPIENT_CHANGED");
 }
 return p;
}
