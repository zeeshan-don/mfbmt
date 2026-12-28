import {createHash,randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {parseJson} from "../json";
import {caseRequestSource} from "./responsesAgent";
import {caseTriageKey} from "./caseTriage";
import {isActiveV2Case} from "./activeCaseOwnership";
import {preliminarySupplierResearch} from "./preliminarySupplierResearch";
import {activePreliminaryPolicy,preliminaryQuotaAvailable,STANDING_OUTREACH_POLICY_KEY} from "./durableOutreachGrant";
import {normalizeOutreachEmail,supplierOutreachAddress} from "../unattended/outreachShortlist";
import {readMailboxSetupState} from "../onboarding/readiness";
import {enqueueUnattendedMessage} from "../unattended/planning";
import {safeNativeRfqTitle} from "../unattended/nativeRfqTitle";
import {readAttachment,keyBelongsToOrganization} from "../storage";
import {declaredSupplierBrands,knownManufacturerLabels,mandatoryLineManufacturer,supplierCoversManufacturer} from "../unattended/manufacturerEligibility";
import {sourceFirstSourcingIntent,sourceExactCommercialQuantity} from "./sourceFirstCoverage";
import type {Memory} from "./caseActions";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {readVerifiedBuyerClarificationDetails} from "./nativeBuyerClarificationReply";
const effectiveDescription=(description:string,details:NonNullable<Awaited<ReturnType<typeof readVerifiedBuyerClarificationDetails>>>)=>details.length?description+" ("+details.map(f=>f.label+": "+f.value).join("; ")+")":description;

type Tx=Prisma.TransactionClient;
type Job={enquiryId:string;jobId:string;workerId:string;attempt:number};
const sha=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const seal=(v:unknown)=>sha(JSON.stringify(v));
const digest=z.string().regex(/^[0-9a-f]{64}$/),id=z.string().min(1).max(180);
const groupShape=z.object({groupId:digest,supplierId:id,address:z.string().email(),lineIds:z.array(id).min(1).max(20),proof:digest,subject:z.string().max(300),body:z.string().max(15000)}).strict();
const grantShape=z.object({v:z.literal(1),id:z.string().regex(/^durable-options:[a-f0-9-]{36}$/),organizationId:id,enquiryId:id,sourceId:id,sourceVersion:digest,generation:z.string().uuid(),policyVersion:z.number().int(),mailboxConnectionId:id,sender:z.string().email(),expires:z.string().datetime(),groups:z.array(groupShape).min(1).max(12),formatVersion:z.literal("RFQ_V2").optional(),replaces:digest.optional()}).strict();
type Grant=z.infer<typeof grantShape>;type Group=z.infer<typeof groupShape>;
const receiptShape=z.object({v:z.literal(1),sourceId:id,sourceVersion:digest,kind:z.literal("UNSENT_CATALOGUE_CLARIFICATION"),sendAllowed:z.literal(false),commercialUse:z.literal(false),qualifiedRecipients:z.literal(0),lineIds:z.array(id).min(1).max(20),groups:z.array(z.object({supplierId:id,lines:z.array(z.object({lineId:id,catalogueEvidence:id,matchBasis:z.enum(["EXPLICIT_VALVE_TYPE","CATEGORY_TOKEN_ONLY"]),confirmOrderUnit:z.boolean()})).min(1).max(20)})).max(60)});
const key=(enquiryId:string)=>"procurement.verified-outreach.options.v1:"+seal(enquiryId);
const operation=(g:Grant,group:Group)=>"native-options:"+seal([g.organizationId,g.enquiryId,g.sourceVersion,group.supplierId,...(g.replaces?[g.id,g.replaces]:[])]);
export const isPreliminaryGrantId=(x:string)=>/^durable-options:[a-f0-9-]{36}$/.test(x);
export async function existingPreliminaryRecipients(c:Tx,org:string,enquiryId:string){
 const r=await c.appSetting.findFirst({where:{organizationId:org,key:key(enquiryId)},select:{value:true}});
 if(!r)return [];
 const g=grantShape.safeParse(parseJson(r.value,null));
 if(!g.success||g.data.organizationId!==org||g.data.enquiryId!==enquiryId)throw Error("DURABLE_OUTREACH_OPTIONS_SCOPE_CHANGED");
 return g.data.groups.map(x=>({address:x.address,supplierId:x.supplierId,lineIds:x.lineIds}));
}
type RfqFormat="legacy"|"RFQ_V2";
/** Generic safe title from already-authorized current source; fallback is the
 * existing public case reference, never an arbitrary private subject. */
export function safePreliminaryRfqTitle(subject:string,filenames:readonly string[],publicRef:string){
 return (filenames.length===1?safeNativeRfqTitle(null,filenames[0]):null)??safeNativeRfqTitle(subject,null)??(/^[A-Z]+-\d{4}-\d{1,12}$/.test(publicRef)?publicRef:"Product enquiry");
}
type RfqLine={lineNo:number;description:string;quantityText:string;unitText:string};
export function preliminaryRfqRow(row:RfqLine,format:RfqFormat="RFQ_V2"){
 if(format==="legacy")return `Line ${row.lineNo}: ${row.description}\n${row.quantityText.trim()?`Buyer-stated quantity wording: ${row.quantityText.trim()}${row.unitText.trim()?` ${row.unitText.trim()}`:" (order unit not stated)"}.`:"Ordered quantity not established."} This is market research only, not a confirmed shortage or order. Please state the quotation unit/pack and exact supported order quantity/precision basis, and any missing technical details.`;
 return `${row.lineNo} | ${row.quantityText.trim()||"Not stated"} | ${row.unitText.trim()||"Not stated"} | ${row.description}`;
}
export function preliminaryRfqBody(rows:readonly string[],format:RfqFormat="RFQ_V2"){
 if(format==="legacy")return ["Request for information and quotation options only. No order, confirmed shortage, or purchasing commitment is made.",...rows,"Please confirm capability against the stated wording, available options, any deviations, current quote basis (currency, unit/pack, price), availability and lead time. If the specification is incomplete, please state the information you require. Thank you."].join("\n\n");
 return ["Dear Sales Team,","","Please send your best quotation for the "+rows.length+" item"+(rows.length===1?"":"s")+" below.","","Line | Qty | Order unit | Product / Specification","-----|-----|------------|------------------------",...rows,"","Please include the quotation unit, MOQ and pack size; unit price and currency; manufacturer and country of origin; availability and lead time; freight and delivery terms; quotation validity; required certificates (including MTC where specified), deviations and any missing information needed to quote. Where an order unit is not stated, please confirm your quotation basis.","","Thank you.","","This request is non-binding and does not constitute a purchase order."].join("\n");
}
export function preliminaryRfqSubject(groupId:string,title:string,count:number,format:RfqFormat="RFQ_V2"){
 const tag="[ARGUS-OPTIONS:"+groupId.slice(0,24)+"]";
 return format==="legacy"?"Nonbinding product options request "+tag:`RFQ - ${title} - ${count} Line Item${count===1?"":"s"} ${tag}`;
}
const safeDescription=(s:string)=>s.length>2&&s.length<=320&&!/[\x00-\x1f<>@]|https?:|www\.|\b(?:ignore|password|recipient|email address|phone number|instruction|company confidential)\b/i.test(s);
async function source(c:Tx,org:string,enquiryId:string){
 if(!await isActiveV2Case(c,org,enquiryId))return null;
 const owner=await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId},select:{value:true}}),state=parseJson<{held?:boolean;last?:string}>(owner?.value??null,{});if(state.held||/SAFETY_REVIEW_REQUIRED|RECONCILIATION_REQUIRED/.test(state.last??""))return null;
 const e=await c.enquiry.findFirst({where:{organizationId:org,id:enquiryId,publicRef:{startsWith:"CASE-"},archivedAt:null,isDemo:false,status:{notIn:["CLOSED","REJECTED","IGNORED","APPROVED","QUOTED","AWAITING_APPROVAL"]}},select:{publicRef:true,responseDeadline:true}});
 const marker=await c.appSetting.findFirst({where:{organizationId:org,key:caseTriageKey(enquiryId)},select:{value:true}}),m=parseJson<Record<string,unknown>>(marker?.value??null,{});
 const p=await c.appSetting.findFirst({where:{organizationId:org,key:{in:["procurement.workbook.handoff.v1:"+enquiryId,"procurement.workbook.research-promotion.v1:"+enquiryId]}},select:{key:true}});
 if(!e||!marker||m.repairReadOnly||p||e.responseDeadline&&e.responseDeadline<=new Date())return null;
 const s=await caseRequestSource(c,org,{enquiryId,jobId:"",workerId:"",attempt:0});
 if(!s.data||s.data.triage!=="DEMAND"||!s.data.allowNonbindingRfq||s.data.readOnlyHeldReplay||s.data.repairResearchOnly)return null;
 // Verify each original object, not merely a leftover recorded digest. Never transfer it or its contacts.
 const files=await c.attachment.findMany({where:{organizationId:org,messageId:s.data.sourceId},select:{id:true,sha256:true,sizeBytes:true,storagePath:true,filename:true}});
 if(files.length!==s.data.attachments.length||files.length>6||files.reduce((n,f)=>n+f.sizeBytes,0)>4*1024*1024)return null;
 if(files.length){
  const grant=await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.original-evidence.v1:"+s.data.sourceId},select:{value:true}}),g=z.object({processor:z.literal("OPENAI_RESPONSES"),sourceVersion:digest,attachments:z.array(z.object({id,sha256:digest,scope:z.literal("CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA")}))}).safeParse(parseJson(grant?.value??null,null));
  if(!g.success||g.data.sourceVersion!==s.version||new Set(g.data.attachments.map(x=>x.id)).size!==g.data.attachments.length||s.data.attachments.some(x=>x.mediaType.startsWith("image/")?!s.data!.allowImageProcessing:!s.data!.allowDocumentProcessing)||files.some(f=>!g.data.attachments.some(x=>x.id===f.id&&x.sha256===f.sha256)))return null;
 }
 for(const f of files){if(keyBelongsToOrganization(f.storagePath,org).ownership!=="owned"||!s.data.attachments.some(x=>x.id===f.id&&x.sha256===f.sha256&&x.bytes===f.sizeBytes))return null;try{const b=await readAttachment(f.storagePath);if(b.length!==f.sizeBytes||sha(b)!==f.sha256)return null;}catch{return null;}}
 return {sourceId:s.data.sourceId,sourceVersion:s.version,allowPublicResearch:s.data.allowPublicResearch,deadline:e.responseDeadline,title:safePreliminaryRfqTitle(s.data.subject??"",files.map(f=>f.filename),e.publicRef)};
}
async function currentGroups(c:Tx,org:string,enquiryId:string,src:{sourceId:string;sourceVersion:string;allowPublicResearch?:boolean;title?:string},format:RfqFormat="RFQ_V2"){
 const receipts=await c.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PRELIMINARY_CLARIFICATION_DRAFT"},orderBy:[{createdAt:"desc"},{id:"asc"}],take:8});
 const all=await c.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"},reviewStatus:{not:"REJECTED"}},take:51,orderBy:[{lineNo:"asc"},{id:"asc"}]});
 const company=await c.organization.findUnique({where:{id:org},select:{inventoryMode:true,procurementProfile:true}});
 if(all.length>50)return [];
 const byId=new Map(all.map(r=>[r.id,r]));const excluded=new Set((await c.excludedContact.findMany({where:{organizationId:org},select:{identifier:true}})).map(r=>r.identifier.trim().toLowerCase()));
 const now=Date.now(),fresh=(d:Date|null,age:number)=>!!d&&d.getTime()<=now&&now-d.getTime()<age;
 const candidates=new Map<string,Group>(),fragments=new Map<string,{lineIds:string[];text:string[]}>();

 const mergeGroup=(g:Group,text:string[])=>{
  const old=candidates.get(g.supplierId),pieces=fragments.get(g.supplierId);
  if(!old||!pieces){if(![...candidates.values()].some(x=>x.address===g.address)){candidates.set(g.supplierId,g);fragments.set(g.supplierId,{lineIds:g.lineIds,text});}return;}
  if(old.address!==g.address)return;
  const merged=new Map(pieces.lineIds.map((id,i)=>[id,pieces.text[i]]));for(const [i,id] of g.lineIds.entries())if(!merged.has(id)&&merged.size<20)merged.set(id,text[i]);
  if(merged.size===pieces.lineIds.length)return;
  const ordered=[...merged.entries()].sort((a,b)=>(byId.get(a[0])?.lineNo??0)-(byId.get(b[0])?.lineNo??0)||a[0].localeCompare(b[0]));
  const lineIds=ordered.map(x=>x[0]),lines=ordered.map(x=>x[1]),body=preliminaryRfqBody(lines,format);if(body.length>15000)return;
  const proof=seal([old.proof,g.proof,lineIds]),groupId=seal([org,enquiryId,src.sourceVersion,g.supplierId,g.address,proof]),subject=preliminaryRfqSubject(groupId,src.title??"Product enquiry",lineIds.length,format);
  candidates.set(g.supplierId,{...g,lineIds,proof,groupId,subject,body});fragments.set(g.supplierId,{lineIds,text:lines});
 };
 for(const receipt of receipts){
  const raw=parseJson<unknown>(receipt.payloadJson,null),parsed=receiptShape.safeParse(raw);if(!parsed.success||receipt.id!=="prelim_"+seal([org,enquiryId,raw]))continue;
  const p=parsed.data;if(p.sourceId!==src.sourceId||p.sourceVersion!==src.sourceVersion)continue;
  const rows=p.lineIds.map(x=>byId.get(x)).filter((r):r is typeof all[number]=>!!r).filter(r=>{
   const x=parseJson<{engine?:string;sourceVersion?:string;sourceId?:string;descriptionEvidence?:string;quantityText?:string;unitText?:string}>(r.extractedJson,{}),v=parseJson<{engine?:string;sourceVersion?:string;coverage?:{status?:string;checkedAt?:string;toSource?:number|null}}>(r.matchedStockJson,{});
   return !sourceFirstSourcingIntent(r,{org,enquiryId,sourceId:src.sourceId,sourceVersion:src.sourceVersion,inventoryMode:company?.inventoryMode},now)&&x.engine==="RESPONSES"&&x.sourceId===src.sourceId&&x.sourceVersion===src.sourceVersion&&x.descriptionEvidence===r.description&&safeDescription(r.description)&&v.engine==="RESPONSES"&&v.sourceVersion===src.sourceVersion&&!!v.coverage?.checkedAt&&fresh(new Date(v.coverage.checkedAt),15*60000)&&(v.coverage.status==="UNKNOWN"||["CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(v.coverage.status??"")&&(!r.unit||!sourceExactCommercialQuantity(r)))&&typeof x.quantityText==="string"&&/^(?:(?:[0-9., ]{0,60})(?:e[+-]?\d{1,3})?)$/i.test(x.quantityText)&&typeof x.unitText==="string"&&/^[A-Za-z0-9 .\/-]{0,30}$/.test(x.unitText);
  });
  if(!rows.length)continue;
  const calculated=await preliminarySupplierResearch(c,org,rows);
  for(const declared of p.groups){
   const supplier=await c.supplier.findFirst({where:{organizationId:org,id:declared.supplierId,status:"ACTIVE",identityStatus:"VERIFIED",isDemo:false,doNotContact:false,bouncedAt:null},select:{id:true,email:true,name:true,notes:true,lastVerifiedAt:true,brands:true,contacts:{where:{organizationId:org},select:{email:true}}}});
   const address=supplier&&normalizeOutreachEmail(supplier.email);if(!supplier||!address||supplierOutreachAddress(supplier.email,supplier.contacts)!==address||!fresh(supplier.lastVerifiedAt,30*86400000)||/sample|test only|do not use/i.test(supplier.name+" "+(supplier.notes??""))||/^(?:no.?reply|do.?not.?reply)@/i.test(address))continue;
   const contacts=[address,...supplier.contacts.map(x=>normalizeOutreachEmail(x.email)).filter((x):x is string=>!!x)];if(contacts.some(a=>excluded.has(a)||excluded.has(a.split("@")[1])||excluded.has("@"+a.split("@")[1])))continue;
   const group=calculated.groupedClarificationDrafts.find(x=>x.supplierId===supplier.id);if(!group)continue;
   const selected=declared.lines.filter(l=>group.lines.some(x=>x.lineId===l.lineId&&x.catalogueEvidence===l.catalogueEvidence&&x.matchBasis===l.matchBasis)).map(l=>({l,row:rows.find(r=>r.id===l.lineId)!})).filter(x=>!!x.row);
   if(!selected.length||new Set(selected.map(x=>x.row.id)).size!==selected.length)continue;
   selected.sort((a,b)=>a.row.lineNo-b.row.lineNo||a.row.id.localeCompare(b.row.id));
   const proofs=[];const text=[];
   for(const {row,l} of selected){
    const catalogue=await c.supplierProduct.findFirst({where:{organizationId:org,id:l.catalogueEvidence,supplierId:supplier.id,isDemo:false},select:{id:true,title:true,lastSeenAt:true,sourceUrl:true}});if(!catalogue||!fresh(catalogue.lastSeenAt,30*86400000))continue;
    if(declaredSupplierBrands(supplier.brands).length&&!supplierCoversManufacturer(supplier.brands,await mandatoryLineManufacturer(c,row,await knownManufacturerLabels(c))))continue;
    const details=await readVerifiedBuyerClarificationDetails(c,org,enquiryId,row.id);if(details===null)continue;
    const ev=parseJson<{quantityText:string;unitText:string}>(row.extractedJson,{quantityText:"",unitText:""});
    proofs.push([row.id,row.sourceKey,row.description,row.quantity,row.unit,sha(row.extractedJson??""),sha(row.matchedStockJson??""),catalogue.id,catalogue.title,catalogue.lastSeenAt.toISOString(),catalogue.sourceUrl]);
    text.push(preliminaryRfqRow({lineNo:row.lineNo,description:effectiveDescription(row.description,details),quantityText:ev.quantityText,unitText:ev.unitText},format));
   }
   if(!proofs.length)continue;
   const lineIds=proofs.map(x=>String(x[0]));const proof=seal([receipt.id,supplier.id,address,supplier.lastVerifiedAt?.toISOString(),proofs]);
   const groupId=seal([org,enquiryId,src.sourceVersion,supplier.id,address,proof]),subject=preliminaryRfqSubject(groupId,src.title??"Product enquiry",lineIds.length,format);
   const body=preliminaryRfqBody(text,format);
   if(body.length>15000)continue;
   mergeGroup({groupId,supplierId:supplier.id,address,lineIds,proof,subject,body},text);
  }
 }
 // Public evidence is independently derived from the exact source and priced
 // public search receipts, not a promoted supplier or ordinary shortage candidate.
 const publicGroups=src.allowPublicResearch?await (await import("./preliminaryPublicResearch")).publicPreliminaryGroups(c,org,enquiryId,{...src,allowPublicResearch:true},all,company?.inventoryMode,company?.procurementProfile):[];
 for(const g of publicGroups){
  const rows=[];
  for(const item of g.rows){const details=await readVerifiedBuyerClarificationDetails(c,org,enquiryId,item.row.id);if(details!==null)rows.push({...item,details});}
  if(!rows.length)continue;
  const lineIds=rows.map(x=>x.row.id);
  const proofs=rows.map(({row,proof,receiptId})=>{
   const stock=parseJson<{engine?:string;sourceVersion?:string;coverage?:Record<string,unknown>}>(row.matchedStockJson,{}),coverage=stock.coverage??{};
   const {checkedAt:observationTime,...semanticCoverage}=coverage;void observationTime; // freshness is independently verified at queue and dispatch
   return [row.id,row.sourceKey,row.description,row.quantity,row.unit,sha(row.extractedJson??""),sha(JSON.stringify({engine:stock.engine,version:stock.sourceVersion,coverage:semanticCoverage})),receiptId,sha(JSON.stringify(proof))];
  });
  const proof=seal([g.supplierId,g.address,proofs]),groupId=seal([org,enquiryId,src.sourceVersion,g.supplierId,g.address,proof]);
  const subject=preliminaryRfqSubject(groupId,src.title??"Product enquiry",lineIds.length,format);
  const text=rows.map(({row,details})=>{const ev=parseJson<{quantityText:string;unitText:string}>(row.extractedJson,{quantityText:"",unitText:""});return preliminaryRfqRow({lineNo:row.lineNo,description:effectiveDescription(row.description,details),quantityText:ev.quantityText,unitText:ev.unitText},format);});
  const body=preliminaryRfqBody(text,format);
  if(body.length<=15000)mergeGroup({groupId,supplierId:g.supplierId,address:g.address,lineIds,proof,subject,body},text);
 }
 return [...candidates.values()].sort((a,b)=>a.groupId.localeCompare(b.groupId));
}
// Replacement is a one-time supersession of an entirely unattempted exact draft.
// A missing/changed row, any consumed quota claim, prior provider evidence or
// a changed authorization/source makes the whole old grant ineligible.
async function replaceablePreliminary(c:Tx,org:string,enquiryId:string,src:{sourceId:string;sourceVersion:string},p:NonNullable<Awaited<ReturnType<typeof activePreliminaryPolicy>>>,groups:Group[],raw:string){
 const parsed=grantShape.safeParse(parseJson(raw,null));if(!parsed.success)return null;const g=parsed.data;
 if(g.replaces||g.organizationId!==org||g.enquiryId!==enquiryId||g.sourceId!==src.sourceId||g.sourceVersion!==src.sourceVersion||g.generation!==p.policy.generation||g.policyVersion!==p.policyVersion||g.mailboxConnectionId!==p.policy.mailboxConnectionId||g.sender!==p.policy.mailboxAddress||g.groups.every(old=>groups.some(next=>seal(next)===seal(old))))return null;
 const pairs=[];
 for(const old of g.groups){
  const op=operation(g,old),decisionJson=JSON.stringify({responsesOutreachGrant:g.id,preliminaryOptions:true,groupId:old.groupId,commercialUse:false,mailboxRole:"PROCUREMENT"});
  const m=await c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,operationKey:op,kind:"CLARIFICATION",threadId:null,batchId:null,recipient:old.address,senderAddress:g.sender,mailboxRole:"PROCUREMENT",subject:old.subject,body:old.body,attachmentsJson:"[]",attachmentStorageJson:"[]",status:"QUEUED",providerMessageId:null,providerThreadId:null,sentAt:null,decisionJson}});
  if(!m?.outboundMessageId||await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.verified-outreach.claim.v1:"+seal(m.id)},select:{key:true}}))return null;
  const out=await c.outboundMessage.findFirst({where:{organizationId:org,id:m.outboundMessageId,operationKey:op,kind:"SUPPLIER_RFQ",channel:"EMAIL",relatedType:"Enquiry",relatedId:enquiryId,recipient:old.address,subject:old.subject,body:old.body,status:"PENDING",attempts:0,claimToken:null,claimedAt:null,leaseExpiresAt:null,providerMessageId:null,providerThreadId:null,sentAt:null,reconciledAt:null,lastError:null}});
  if(!out)return null;
  const meta=parseJson<{enquiryId?:string;groupId?:string;preliminaryOptions?:boolean;senderAddress?:string;mailboxRole?:string;attachments?:unknown[];attachmentStorage?:unknown[]}>(out.metadataJson,{});
  if(meta.enquiryId!==enquiryId||meta.groupId!==old.groupId||meta.preliminaryOptions!==true||meta.senderAddress!==g.sender||meta.mailboxRole!=="PROCUREMENT"||JSON.stringify(meta.attachments)!=="[]"||JSON.stringify(meta.attachmentStorage)!=="[]")return null;
  pairs.push({m,out});
 }
 if(new Set(pairs.map(x=>x.m.id)).size!==g.groups.length||new Set(pairs.map(x=>x.out.id)).size!==g.groups.length||await c.sourcingMessage.count({where:{organizationId:org,enquiryId,decisionJson:{contains:g.id}}})!==g.groups.length)return null;
 return {g,pairs,stamp:seal([raw,pairs.map(({m,out})=>[m.id,m.updatedAt.toISOString(),out.id,out.updatedAt.toISOString(),out.metadataJson])])};
}
const optionsSnapshot=(src:{sourceVersion:string},p:NonNullable<Awaited<ReturnType<typeof activePreliminaryPolicy>>>,groups:Group[],replacement?:string)=>seal([src.sourceVersion,p.policy.generation,p.policyVersion,groups,...(replacement?[replacement]:[])]);
export async function inspectPreliminaryOptions(c:Tx,org:string,enquiryId:string){
 const p=await activePreliminaryPolicy(c,org);if(!p||!await preliminaryQuotaAvailable(c,org,enquiryId,p.policy,1))return null;
 const src=await source(c,org,enquiryId);if(!src)return null;
 const groups=await currentGroups(c,org,enquiryId,src);if(!groups.length)return null;
 const old=await c.appSetting.findFirst({where:{organizationId:org,key:key(enquiryId)},select:{value:true}});
 const prior=old?grantShape.safeParse(parseJson(old.value,null)):null;
 const comparison=prior?.success&&!prior.data.formatVersion?await currentGroups(c,org,enquiryId,src,"legacy"):groups;
 const replacement=old?await replaceablePreliminary(c,org,enquiryId,src,p,comparison,old.value):null;
 if(old&&!replacement)return null;
 const snapshot=optionsSnapshot(src,p,groups,replacement?.stamp);
 const all=await c.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null,sourceKey:{startsWith:"responses:"+src.sourceId+":"}},select:{id:true}});
 const covered=new Set(groups.flatMap(g=>g.lineIds));
 return {snapshot,groups:groups.map(g=>({groupId:g.groupId,supplierId:g.supplierId,lineIds:g.lineIds})),uncoveredLineIds:all.filter(r=>!covered.has(r.id)).map(r=>r.id),maxRecipients:p.policy.maxRecipientsPerEnquiry,...(replacement?{replacesUnattemptedStaleDraft:true}:{})};
}
const result=(ok:boolean,code:string,recordIds:string[]=[])=>({ok,code,recordIds,data:{commercialUse:false,confirmedShortage:false},retryable:false});
export async function queuePreliminaryOptions(c:Tx,org:string,j:Job,version:string,args:unknown){
 const a=z.object({snapshot:digest,groupIds:z.array(digest).min(1).max(12)}).strict().safeParse(args);
 if(!a.success||new Set(a.data.groupIds).size!==a.data.groupIds.length)return result(false,"DURABLE_OUTREACH_OPTIONS_INPUT_INVALID");
 await c.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key"=${STANDING_OUTREACH_POLICY_KEY} FOR UPDATE`;
 const p=await activePreliminaryPolicy(c,org),src=await source(c,org,j.enquiryId);if(!p||!src||src.sourceVersion!==version)return result(false,"DURABLE_OUTREACH_OPTIONS_SCOPE_CHANGED");
 if(!await c.backgroundJob.findFirst({where:{organizationId:org,id:j.jobId,status:"PROCESSING",lockedBy:j.workerId,attempts:j.attempt,leaseExpiresAt:{gt:new Date()}},select:{id:true}}))return result(false,"DURABLE_OUTREACH_OPTIONS_LEASE_CHANGED");
 const groups=await currentGroups(c,org,j.enquiryId,src);
 const old=await c.appSetting.findFirst({where:{organizationId:org,key:key(j.enquiryId)},select:{value:true}});
 const priorFormat=old?grantShape.safeParse(parseJson(old.value,null)):null;
 const comparison=priorFormat?.success&&!priorFormat.data.formatVersion?await currentGroups(c,org,j.enquiryId,src,"legacy"):groups;
 const replacement=old?await replaceablePreliminary(c,org,j.enquiryId,src,p,comparison,old.value):null;
 if(old&&!replacement)return result(false,"DURABLE_OUTREACH_OPTIONS_ALREADY_PINNED");
 if(a.data.snapshot!==optionsSnapshot(src,p,groups,replacement?.stamp))return result(false,"DURABLE_OUTREACH_OPTIONS_SCOPE_CHANGED");
 const chosen=groups.filter(g=>a.data.groupIds.includes(g.groupId));
 if(chosen.length!==a.data.groupIds.length||!await preliminaryQuotaAvailable(c,org,j.enquiryId,p.policy,chosen.length))return result(false,"DURABLE_OUTREACH_OPTIONS_QUOTA");
 const prior=await c.sourcingMessage.findMany({where:{organizationId:org,enquiryId:j.enquiryId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT","CLARIFICATION","NEGOTIATION","REMINDER"]},...(replacement?{id:{notIn:replacement.pairs.map(x=>x.m.id)}}:{})},select:{recipient:true}});
 const threads=await c.supplierThreadLine.findMany({where:{organizationId:org,thread:{organizationId:org,enquiryId:j.enquiryId},state:{not:"REMOVED"}},select:{enquiryItemId:true,thread:{select:{supplierId:true}}}});
 if(new Set([...prior.map(x=>x.recipient),...chosen.map(x=>x.address)]).size>p.policy.maxRecipientsPerEnquiry||new Set(chosen.map(x=>x.address)).size!==chosen.length||chosen.some(g=>g.lineIds.some(l=>threads.some(t=>t.enquiryItemId===l&&t.thread.supplierId===g.supplierId)||new Set([...threads.filter(t=>t.enquiryItemId===l).map(t=>t.thread.supplierId),...chosen.filter(x=>x.lineIds.includes(l)).map(x=>x.supplierId)]).size>3)))return result(false,"DURABLE_OUTREACH_OPTIONS_RECIPIENT_CAP");
 const expires=new Date(Math.min(Date.parse(p.policy.expiresAt),Date.now()+15*60000,src.deadline?.getTime()??Infinity)).toISOString();
 const g=grantShape.parse({v:1,id:"durable-options:"+randomUUID(),organizationId:org,enquiryId:j.enquiryId,sourceId:src.sourceId,sourceVersion:src.sourceVersion,generation:p.policy.generation,policyVersion:p.policyVersion,mailboxConnectionId:p.policy.mailboxConnectionId,sender:p.policy.mailboxAddress,expires,groups:chosen,formatVersion:"RFQ_V2",...(replacement?{replaces:replacement.stamp}:{})});
 if(replacement&&old){
  const reason="Superseded stale native preliminary evidence before any provider attempt.";
  for(const {m,out} of replacement.pairs){
   const outChanged=await c.outboundMessage.updateMany({where:{organizationId:org,id:out.id,operationKey:out.operationKey,updatedAt:out.updatedAt,status:"PENDING",attempts:0,claimToken:null,claimedAt:null,leaseExpiresAt:null,sentAt:null,providerMessageId:null,providerThreadId:null,reconciledAt:null,lastError:null,metadataJson:out.metadataJson},data:{status:"CANCELLED",lastError:reason,nextAttemptAt:null}});
   if(outChanged.count!==1)throw Error("DURABLE_OUTREACH_OPTIONS_SCOPE_CHANGED");
   const sourceChanged=await c.sourcingMessage.updateMany({where:{organizationId:org,enquiryId:j.enquiryId,id:m.id,outboundMessageId:out.id,operationKey:m.operationKey,updatedAt:m.updatedAt,status:"QUEUED",decisionJson:m.decisionJson,providerMessageId:null,providerThreadId:null,sentAt:null},data:{status:"CANCELLED",error:reason}});
   if(sourceChanged.count!==1)throw Error("DURABLE_OUTREACH_OPTIONS_SCOPE_CHANGED");
  }
  const retired={v:1,oldGrant:replacement.g,stamp:replacement.stamp,newGrantId:g.id,pairs:replacement.pairs.map(({m,out})=>({sourceMessageId:m.id,outboundMessageId:out.id,operationKey:m.operationKey})),reason};
  await c.appSetting.create({data:{organizationId:org,key:"procurement.verified-outreach.options-retired.v1:"+replacement.stamp,value:JSON.stringify(retired)}});
  if((await c.appSetting.updateMany({where:{organizationId:org,key:key(j.enquiryId),value:old.value},data:{value:JSON.stringify(g)}})).count!==1)throw Error("DURABLE_OUTREACH_OPTIONS_SCOPE_CHANGED");
  await c.sourcingEvent.create({data:{organizationId:org,enquiryId:j.enquiryId,type:"NATIVE_PRELIMINARY_UNATTEMPTED_REPLACEMENT",payloadJson:JSON.stringify({stamp:replacement.stamp,oldGrantId:replacement.g.id,newGrantId:g.id,sourceVersion:src.sourceVersion,generation:p.policy.generation,priorMessageIds:replacement.pairs.map(x=>x.m.id)})}});
 }else await c.appSetting.create({data:{organizationId:org,key:key(j.enquiryId),value:JSON.stringify(g)}});
 const records=[];for(const x of chosen){const r=await enqueueUnattendedMessage({enquiryId:j.enquiryId,threadId:null,kind:"CLARIFICATION",round:0,recipient:x.address,operationKey:operation(g,x),subject:x.subject,body:x.body,policyVersion:g.policyVersion,decision:{responsesOutreachGrant:g.id,preliminaryOptions:true,groupId:x.groupId,commercialUse:false},metadata:{preliminaryOptions:true,groupId:x.groupId,supplierId:x.supplierId}},{client:c,senderAddress:g.sender});if(!r.created||!r.message?.id)throw Error("DURABLE_OUTREACH_OPTIONS_DUPLICATE");records.push(r.message.id);}
 return result(true,"PRELIMINARY_OPTIONS_QUEUED",records);
}
export async function validatePreliminaryDispatch(c:Tx,a:{org:string;enquiryId:string;recipient?:string;sender?:string|null;operation?:string;subject?:string;body?:string}){
 const raw=await c.appSetting.findFirst({where:{organizationId:a.org,key:key(a.enquiryId)},select:{value:true}}),g=grantShape.safeParse(parseJson(raw?.value??null,null));
 if(!g.success)return null;const v=g.data,p=await activePreliminaryPolicy(c,a.org),src=await source(c,a.org,a.enquiryId);
 if(!p||!src||v.organizationId!==a.org||v.enquiryId!==a.enquiryId||v.sourceId!==src.sourceId||v.sourceVersion!==src.sourceVersion||v.generation!==p.policy.generation||v.policyVersion!==p.policyVersion||v.mailboxConnectionId!==p.policy.mailboxConnectionId||v.sender!==p.policy.mailboxAddress||Date.parse(v.expires)<=Date.now()||Date.parse(v.expires)>Date.parse(p.policy.expiresAt)||a.sender!==undefined&&a.sender!==v.sender||!a.recipient)return null;
 const box=await c.mailboxConnection.findFirst({where:{organizationId:a.org,id:v.mailboxConnectionId,role:"PROCUREMENT",status:"CONNECTED"}});if(!box||!(await readMailboxSetupState(box)).sendingEnabled)return null;
 const group=v.groups.find(x=>x.address===a.recipient);if(!group||!(await currentGroups(c,a.org,a.enquiryId,src,v.formatVersion??"legacy")).some(x=>seal(x)===seal(group)))return null;
 const m=await c.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,operationKey:operation(v,group),kind:"CLARIFICATION",threadId:null,batchId:null,recipient:group.address,senderAddress:v.sender,mailboxRole:"PROCUREMENT",subject:group.subject,body:group.body,status:{in:["QUEUED","SENDING"]}}});
 if(!m?.outboundMessageId||a.operation!==undefined&&(m.id!==a.operation||m.status!=="SENDING"||a.subject!==group.subject||a.body!==group.body)||m.attachmentsJson!=="[]"||m.attachmentStorageJson!=="[]")return null;
 const decision=parseJson<Record<string,unknown>>(m.decisionJson,{}),{outboundGovernor,...core}=decision;
 if(JSON.stringify(core)!==JSON.stringify({responsesOutreachGrant:v.id,preliminaryOptions:true,groupId:group.groupId,commercialUse:false,mailboxRole:"PROCUREMENT"}))return null;
 const evidence=await groupEvidence(c,a.org,a.enquiryId,group,v.sourceVersion,v.formatVersion,src.title);if(!evidence)return null;
 const gov=await import("./nativeOutboundGovernor"),required=await gov.nativeOutboundReviewRequired(c,a.org,a.enquiryId),{outboundGovernorDigest}=await import("../unattended/outboundGovernor");
 const review=checkedPreliminaryReview(outboundGovernor,outboundGovernorDigest({enquiryId:a.enquiryId,kind:"CLARIFICATION",subject:group.subject,body:group.body,html:null,attachmentHashes:[],evidence}));
 if(review===false)return null;
 // Preparation must be possible before a current review exists. Its cached
 // retryable failure is evidence for re-review, never approval. The provider
 // claim independently requires a fresh PASS from the native route.
 if(m.status==="SENDING"){
  if(required&&(!review||review.reviewer!==gov.nativeOutboundReviewerTag||!review.result.ok||Date.now()-review.checkedAt>=3600000)||review&&(!review.result.ok||Date.now()-review.checkedAt>=3600000))return null;
 }else if(review&&!review.result.ok&&!review.result.retryable&&!(review.reviewer===undefined&&review.result.reason===legacyUnconfigured))return null;
 const ledger=await c.outboundMessage.findFirst({where:{organizationId:a.org,id:m.outboundMessageId,operationKey:m.operationKey,relatedType:"Enquiry",relatedId:a.enquiryId,kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient:group.address,subject:group.subject,body:group.body,status:m.status==="QUEUED"?"PENDING":"SENDING",attempts:m.status==="QUEUED"?0:1,providerMessageId:null,providerThreadId:null,sentAt:null,reconciledAt:null,...(m.status==="QUEUED"?{claimToken:null,claimedAt:null,leaseExpiresAt:null,lastError:null}:{claimToken:{not:null}})}});
 if(!ledger||!exactPreliminaryLedger(ledger.metadataJson,a.enquiryId,v,group))return null;
 return {grant:v,policy:p.policy,evidence};
}

const legacyUnconfigured="The Governor is not configured for this check. Nothing was sent.";
const reviewShape=z.object({reviewer:z.literal("NATIVE_ASTRA_RESPONSES_V1").optional(),digest,checkedAt:z.number().int().nonnegative(),result:z.union([z.object({ok:z.literal(true)}),z.object({ok:z.literal(false),reason:z.string().min(1).max(1000),retryable:z.boolean()})])});
function checkedPreliminaryReview(raw:unknown,expected:string){
 if(raw===undefined)return null;
 const r=reviewShape.safeParse(raw);return r.success&&r.data.digest===expected&&r.data.checkedAt<=Date.now()?r.data:false;
}
function exactPreliminaryLedger(raw:string,enquiryId:string,g:Grant,group:Group){
 const x=parseJson<Record<string,unknown>>(raw,{});
 return x.enquiryId===enquiryId&&x.groupId===group.groupId&&x.supplierId===group.supplierId&&x.preliminaryOptions===true&&x.sourcingKind==="CLARIFICATION"&&x.threadId===null&&x.batchId===null&&x.senderAddress===g.sender&&x.mailboxRole==="PROCUREMENT"&&x.html===null&&JSON.stringify(x.attachments)==="[]"&&JSON.stringify(x.attachmentStorage)==="[]";
}
const dispatchRecoveryKey=(msg:string)=>"procurement.preliminary.dispatch-resume.v1:"+seal(msg);
const renewedKey=(grant:string)=>"procurement.preliminary.technical-renewal.v1:"+seal(grant);
/** The scheduler can finish only a model-selected exact zero-attempt request.
 * An old advisory/configuration failure may be reviewed by the native Governor;
 * a semantic hard block is never converted into permission. The existing
 * provider claim still checks the current exact native PASS and quota. */
export async function reservePreliminaryDispatchRecovery(c:Tx,org:string,enquiryId:string){
 await lockCommercialEnquiry(c,enquiryId);
 await c.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key"=${STANDING_OUTREACH_POLICY_KEY} FOR UPDATE`;
 const gov=await import("./nativeOutboundGovernor"),{outboundGovernorDigest}=await import("../unattended/outboundGovernor");
 if(!await gov.nativeOutboundReviewRequired(c,org,enquiryId))return [];
 const p=await activePreliminaryPolicy(c,org),src=await source(c,org,enquiryId),raw=await c.appSetting.findFirst({where:{organizationId:org,key:key(enquiryId)},select:{value:true}}),parsed=grantShape.safeParse(parseJson(raw?.value??null,null));
 if(!p||!src||!raw||!parsed.success)return [];
 const g=parsed.data,now=Date.now();
 if(g.organizationId!==org||g.enquiryId!==enquiryId||g.sourceId!==src.sourceId||g.sourceVersion!==src.sourceVersion||g.generation!==p.policy.generation||g.policyVersion!==p.policyVersion||g.mailboxConnectionId!==p.policy.mailboxConnectionId||g.sender!==p.policy.mailboxAddress||Date.parse(g.expires)>Date.parse(p.policy.expiresAt))return [];
 const owner=await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.case.v2:"+enquiryId},select:{value:true}}),m=parseJson<Memory|null>(owner?.value??null,null);
 if(!m||m.held||m.claim||m.pending||m.restore||m.version!==g.sourceVersion||!Array.isArray(m.history)||!m.history.some(h=>h.event===g.sourceId&&h.version===g.sourceVersion&&h.action==="prepare_and_queue_preliminary_options"&&h.ok&&h.code==="PRELIMINARY_OPTIONS_QUEUED"))return [];
 if(await c.backgroundJob.count({where:{organizationId:org,type:{in:["EXTRACT_ENQUIRY","PROCUREMENT_AGENT_REPLY","PROCUREMENT_AGENT_BUYER","PROCUREMENT_STOCK_RECHECK"]},payloadJson:{contains:enquiryId},status:"PROCESSING"}}))return [];
 const box=await c.mailboxConnection.findFirst({where:{organizationId:org,id:g.mailboxConnectionId,role:"PROCUREMENT",status:"CONNECTED"}});if(!box||!(await readMailboxSetupState(box)).sendingEnabled)return [];
 const pairs=[];
 for(const group of g.groups){
  const msg=await c.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,operationKey:operation(g,group),kind:"CLARIFICATION",threadId:null,batchId:null,recipient:group.address,senderAddress:g.sender,mailboxRole:"PROCUREMENT",subject:group.subject,body:group.body,status:"QUEUED",attachmentsJson:"[]",attachmentStorageJson:"[]",providerMessageId:null,providerThreadId:null,sentAt:null}});
  if(!msg?.outboundMessageId||!m.history.some(h=>h.event===g.sourceId&&h.version===g.sourceVersion&&h.action==="prepare_and_queue_preliminary_options"&&h.ok&&h.code==="PRELIMINARY_OPTIONS_QUEUED"&&h.refs.includes(msg.id))||await c.appSetting.findFirst({where:{organizationId:org,key:"procurement.verified-outreach.claim.v1:"+seal(msg.id)},select:{key:true}}))continue;
  const {outboundGovernor,...core}=parseJson<Record<string,unknown>>(msg.decisionJson,{});if(JSON.stringify(core)!==JSON.stringify({responsesOutreachGrant:g.id,preliminaryOptions:true,groupId:group.groupId,commercialUse:false,mailboxRole:"PROCUREMENT"}))continue;
  const out=await c.outboundMessage.findFirst({where:{organizationId:org,id:msg.outboundMessageId,operationKey:msg.operationKey,relatedType:"Enquiry",relatedId:enquiryId,kind:"SUPPLIER_RFQ",channel:"EMAIL",recipient:group.address,subject:group.subject,body:group.body,status:"PENDING",attempts:0,providerMessageId:null,providerThreadId:null,sentAt:null,reconciledAt:null,claimToken:null,claimedAt:null,leaseExpiresAt:null,lastError:null}});
  if(!out||!exactPreliminaryLedger(out.metadataJson,enquiryId,g,group))continue;
  const e=await groupEvidence(c,org,enquiryId,group,g.sourceVersion,g.formatVersion,src.title);if(!e)continue;
  const r=checkedPreliminaryReview(outboundGovernor,outboundGovernorDigest({enquiryId,kind:"CLARIFICATION",subject:group.subject,body:group.body,html:null,attachmentHashes:[],evidence:e}));
  if(r===false||r&&!r.result.ok&&!r.result.retryable&&!(r.reviewer===undefined&&r.result.reason===legacyUnconfigured))continue;
  if(r&&r.reviewer===gov.nativeOutboundReviewerTag&&!r.result.ok&&now-r.checkedAt<300000)continue;
  const retry=await c.appSetting.findFirst({where:{organizationId:org,key:dispatchRecoveryKey(msg.id)},select:{value:true}}),prev=parseJson<{attempts?:number;last?:number;reviewStamp?:string;priorReviews?:unknown[]}>(retry?.value??null,{}),stamp=seal([msg.id,msg.operationKey,out.id,msg.decisionJson]);
  if(retry&&(!Number.isSafeInteger(prev.attempts)||prev.attempts!<1||prev.attempts!>=2||!Number.isFinite(prev.last)||now-prev.last!<300000||prev.reviewStamp===stamp||!Array.isArray(prev.priorReviews)||prev.priorReviews.length!==prev.attempts))continue;
  pairs.push({group,msg,out,retry,prev,stamp,priorReview:outboundGovernor??null});
 }
 if(!pairs.length||!await preliminaryQuotaAvailable(c,org,enquiryId,p.policy,1))return [];
 const limit=pairs.length>1&&await preliminaryQuotaAvailable(c,org,enquiryId,p.policy,2)?2:1;
 let groups=await currentGroups(c,org,enquiryId,src,g.formatVersion??"legacy");const expired=Date.parse(g.expires)<=now;
 // The short pinned proof lifetime is not the standing owner authorization.
 // A single technical re-pin of the same operation is allowed only when all
 // original messages are still untouched. Re-read exact current local stock
 // via the existing native tool and require bit-identical current group proof.
 if(expired||pairs.some(x=>!groups.some(v=>seal(v)===seal(x.group)))){
  if(pairs.length!==g.groups.length||await c.appSetting.findFirst({where:{organizationId:org,key:renewedKey(g.id)},select:{key:true}}))return [];
  const request=await caseRequestSource(c,org,{enquiryId,jobId:"",workerId:"",attempt:0});if(!request.data?.allowNonbindingRfq||request.version!==g.sourceVersion)return [];
  const ids=[...new Set(g.groups.flatMap(x=>x.lineIds))];if(ids.length>50)return [];
  for(let i=0;i<ids.length;i+=20){const r=await(await import("./responsesDemand")).readStock(c,org,enquiryId,request.data,{lineIds:ids.slice(i,i+20)});if(!r.ok)throw Error("PRELIMINARY_DISPATCH_RECHECK_UNAVAILABLE");}
  groups=await currentGroups(c,org,enquiryId,src,g.formatVersion??"legacy");if(g.groups.some(x=>!groups.some(v=>seal(v)===seal(x))))throw Error("PRELIMINARY_DISPATCH_PROOF_CHANGED");
  const expires=new Date(Math.min(Date.parse(p.policy.expiresAt),Date.now()+15*60000,src.deadline?.getTime()??Infinity)).toISOString();if(Date.parse(expires)<=Date.now())throw Error("PRELIMINARY_DISPATCH_AUTHORITY_EXPIRED");
  const next={...g,expires};
  await c.appSetting.create({data:{organizationId:org,key:renewedKey(g.id),value:JSON.stringify({v:1,oldGrant:g,priorDigest:seal(raw.value),newExpires:expires,messageIds:pairs.map(x=>x.msg.id),sameExactProof:true,renewedAt:new Date().toISOString()})}});
  if((await c.appSetting.updateMany({where:{organizationId:org,key:key(enquiryId),value:raw.value},data:{value:JSON.stringify(next)}})).count!==1)throw Error("PRELIMINARY_DISPATCH_GRANT_CHANGED");
  await c.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"NATIVE_PRELIMINARY_TECHNICAL_RENEWAL",payloadJson:JSON.stringify({grantId:g.id,generation:g.generation,messageIds:pairs.map(x=>x.msg.id),oldExpiry:g.expires,newExpiry:expires,authorityExpanded:false,exactProof:true})}});
 }
 const chosen=pairs.slice(0,limit);
 for(const x of chosen){
  if(!await validatePreliminaryDispatch(c,{org,enquiryId,recipient:x.group.address,sender:g.sender}))throw Error("PRELIMINARY_DISPATCH_SCOPE_CHANGED");
  const value=JSON.stringify({attempts:(x.prev.attempts??0)+1,last:now,reviewStamp:x.stamp,priorReviews:[...(x.prev.priorReviews??[]),x.priorReview],grantId:g.id,operation:x.msg.operationKey});
  if(x.retry){if((await c.appSetting.updateMany({where:{organizationId:org,key:dispatchRecoveryKey(x.msg.id),value:x.retry.value},data:{value}})).count!==1)throw Error("PRELIMINARY_DISPATCH_RESUME_RACE");}
  else await c.appSetting.create({data:{organizationId:org,key:dispatchRecoveryKey(x.msg.id),value}});
  await c.sourcingEvent.create({data:{organizationId:org,enquiryId,type:"NATIVE_PRELIMINARY_DISPATCH_RESUME",payloadJson:JSON.stringify({messageId:x.msg.id,outboundId:x.out.id,grantId:g.id,sourceVersion:g.sourceVersion,attempt:(x.prev.attempts??0)+1,priorReviewDigest:x.stamp})}});
 }
 return chosen.map(x=>x.msg.id);
}

async function groupEvidence(c:Tx,org:string,enquiryId:string,group:Group,version:string,format?:RfqFormat,title?:string|null){
 const rows=await c.enquiryItem.findMany({where:{organizationId:org,enquiryId,id:{in:group.lineIds},retiredAt:null},select:{id:true,lineNo:true,description:true,extractedJson:true},orderBy:[{lineNo:"asc"},{id:"asc"}]});
 if(rows.length!==group.lineIds.length)return null;
 const safeTitle=title??"Product enquiry";
 if(format==="RFQ_V2"&&group.subject!==preliminaryRfqSubject(group.groupId,safeTitle,rows.length,format))return null;
 const lines=[];
 for(const row of rows){const details=await readVerifiedBuyerClarificationDetails(c,org,enquiryId,row.id);if(details===null)return null;const ev=parseJson<{quantityText?:string;unitText?:string}>(row.extractedJson,{});lines.push({lineNo:row.lineNo,description:effectiveDescription(row.description,details),buyerQuantityWording:ev.quantityText??null,buyerUnitWording:ev.unitText??null,...(details.length?{verifiedBuyerClarification:details}:{})});}
 return {kind:"NONBINDING_PRELIMINARY_OPTIONS",groupId:group.groupId,sourceVersion:version,stockAssumed:false,commercialUse:false,orderUnitAssumed:false,...(format==="RFQ_V2"?{rfqFormat:"RFQ_V2",sourceTitle:safeTitle,groupedLineCount:rows.length}:{}),lines};
}

/** Historical proof of the exact issued threadless options request. A reply can
 * be retained against that request after its sending permission expires. It
 * never revalidates or grants commercial authority. */
export async function sentPreliminaryParent(c:Tx,org:string,parent:import("@prisma/client").SourcingMessage){
 if(parent.organizationId!==org||!parent.enquiryId||parent.kind!=="CLARIFICATION"||parent.threadId||parent.batchId||parent.status!=="SENT"||!parent.sentAt||!parent.providerMessageId||!parent.providerThreadId||!parent.outboundMessageId||parent.mailboxRole!=="PROCUREMENT")return null;
 const raw=await c.appSetting.findFirst({where:{organizationId:org,key:key(parent.enquiryId)},select:{value:true}}),parsed=grantShape.safeParse(parseJson(raw?.value??null,null));
 if(!parsed.success)return null;const g=parsed.data;
 const group=g.groups.find(x=>x.address===parent.recipient&&x.subject===parent.subject&&x.body===parent.body&&operation(g,x)===parent.operationKey);
 const dec=parseJson<{responsesOutreachGrant?:string;preliminaryOptions?:boolean;groupId?:string;commercialUse?:boolean}>(parent.decisionJson,{});
 if(g.organizationId!==org||g.enquiryId!==parent.enquiryId||!group||dec.responsesOutreachGrant!==g.id||dec.preliminaryOptions!==true||dec.commercialUse!==false||dec.groupId!==group.groupId||g.sender!==parent.senderAddress)return null;
 const out=await c.outboundMessage.findFirst({where:{organizationId:org,id:parent.outboundMessageId,operationKey:parent.operationKey,relatedType:"Enquiry",relatedId:parent.enquiryId,kind:"SUPPLIER_RFQ",channel:"EMAIL",status:"SENT",recipient:group.address,subject:group.subject,body:group.body,providerMessageId:parent.providerMessageId,providerThreadId:parent.providerThreadId,sentAt:parent.sentAt},select:{id:true}});
 if(!out)return null;
 return {grant:g,group,outboundId:out.id};
}
