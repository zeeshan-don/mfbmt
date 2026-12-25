import "server-only";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {parseJson} from "../json";
import {requireTenantId} from "../tenant";
import {procurementUnit} from "../catalog/procurementUnits";
import {procurementReadiness} from "../workflow/procurementReadiness";
import {supplierSourcePurpose} from "../sourcing/sourcePurpose";
import {explicitFastenerSellerEvidence} from "../unattended/optionSourcingBasis";
import {exactOfficialObservation,officialObservationEvidenceId} from "../unattended/officialEvidenceFreshness";
import {hasOfficialOutreachContact,normalizeOutreachEmail,supplierOutreachAddress} from "../unattended/outreachShortlist";
import {rfqLineDescription} from "../unattended/rfqSpecs";
import type {PlanLineEntry,PlanPayload} from "../unattended/planning";
import {nativeCommercialConsentKey,readEffectiveNativePolicy} from "./nativeCommercialConsent";
import {nativeIntakeEnabled} from "./defaultIntakePolicy";
import {isActiveV2Case} from "./activeCaseOwnership";

type Tx=Prisma.TransactionClient;
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
const hash=(v:unknown)=>sha(JSON.stringify(v));
const hex=z.string().regex(/^[a-f0-9]{64}$/),id=z.string().min(1).max(180),email=z.string().email().max(254),domain=z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/).max(253);
const bindingShape=z.object({
 v:z.literal(1),organizationId:id,enquiryId:id,supplierId:id,recipient:email,domain,procurementSender:email,
 sourceId:id,sourceVersion:hex,lineId:id,lineDigest:hex,sourceDemandDigest:hex,
 candidateId:hex,evidenceId:id,evidenceDigest:hex,observedAt:z.string().datetime(),productPage:z.string().min(1).max(3000),contactPage:z.string().min(1).max(3000),
 shortlistDecisionDigest:hex,selectedReplayProof:hex,commercialConsentDigest:hex,planId:id,grantId:id,grantDigest:hex,boundAt:z.string().datetime(),
}).strict();
export type PublicOrdinarySellerBinding=z.infer<typeof bindingShape>;
const choiceShape=z.object({evidenceVersion:hex,lines:z.array(z.object({lineId:id,choices:z.array(z.object({candidateId:hex,evidenceId:id,reasonCodes:z.array(z.string()).min(1).max(8)}).strict()).min(1).max(3)}).strict()).min(1).max(50)}).strict();
const shortlistShape=z.object({organizationId:id,enquiryId:id,sourceVersion:hex,choice:choiceShape,decisionDigest:hex,selectedReplayProof:hex}).strict();
const recordedBindingShape=z.array(bindingShape).min(1).max(50);
const exactRecording=()=>{try{return process.env.NODE_ENV==="test"&&process.env.ARGUS_TRANSPORT==="recording"&&process.env.NODE_OPTIONS?.includes("integration-net-fence")===true&&new URL(process.env.DATABASE_URL??"").hostname==="127.0.0.1";}catch{return false;}};
type Scope={org:string;enquiryId:string;supplierId:string;sender:string;sourceVersion:string;senderAddress:string;grantId:string;planId:string;boundAt:Date};
type BindingRequest={org:string;enquiryId:string;supplierId:string;sender:string;requestId:string;receivedAt:Date};

/** This helper never promotes a prospect, creates a supplier/SKU, or interprets
 * an email as a firm offer. It supplies only historical, per-case evidence that
 * the exact first-party published domain/address was selected and contacted.
 * The ordinary mail verifier must STILL establish aligned DKIM on the exact
 * current reply; offer, buyer, amount, tax, delivery and approvals are separate. */
async function currentCommercialSource(tx:Tx,a:{org:string;enquiryId:string;senderAddress:string;sourceVersion:string}){
 if(await requireTenantId()!==a.org||!nativeIntakeEnabled()||!await isActiveV2Case(tx,a.org,a.enquiryId)||!hex.safeParse(a.sourceVersion).success)return null;
 const overlay=await tx.appSetting.findFirst({where:{organizationId:a.org,key:nativeCommercialConsentKey},select:{value:true}});
 if(!overlay)return null; // Never turn older manually pinned policy into public seller authority.
 const p=await readEffectiveNativePolicy(tx,a.org);
 if(!p||p.enabled!==true||p.processor!=="OPENAI_RESPONSES"||p.allowCommercialData!==true||p.allowFirmCommercialEvidence!==true||p.allowProcurementText!==true||p.allowNonbindingRfq!==true||normalizeOutreachEmail(p.procurementMailbox)!==a.senderAddress)return null;
 const current=(await (await import("./responsesAgent")).caseRequestSource(tx,a.org,{enquiryId:a.enquiryId,jobId:"",workerId:"",attempt:0})).data;
 if(!current||current.sourceVersion!==a.sourceVersion||current.triage!=="DEMAND"||!current.allowCommercialData||!current.allowNonbindingRfq||current.readOnlyHeldReplay||current.repairResearchOnly)return null;
 return {sourceId:current.sourceId,commercialConsentDigest:sha(overlay.value)};
}

async function activeSupplier(tx:Tx,a:{org:string;supplierId:string;sender:string}){
 if(normalizeOutreachEmail(a.sender)!==a.sender||!email.safeParse(a.sender).success)return null;
 const supplier=await tx.supplier.findFirst({where:{organizationId:a.org,id:a.supplierId,status:{in:["ACTIVE","UNVERIFIED"]},isDemo:false,doNotContact:false,bouncedAt:null},select:{id:true,name:true,email:true,domain:true,website:true,notes:true,contacts:{where:{organizationId:a.org},select:{email:true},orderBy:[{isPrimary:"desc"},{id:"asc"}]}}});
 if(!supplier||normalizeOutreachEmail(supplier.email)!==a.sender||supplierOutreachAddress(supplier.email,supplier.contacts)!==a.sender||/sample|test only|do not use/i.test(supplier.name+" "+(supplier.notes??""))||/^(?:no.?reply|do.?not.?reply)@/i.test(a.sender))return null;
 const addresses=[a.sender,...supplier.contacts.map(c=>normalizeOutreachEmail(c.email)).filter((x):x is string=>!!x)];
 const excluded=new Set(addresses.flatMap(x=>[x,x.split("@")[1],"@"+x.split("@")[1]]));
 const exclusions=await tx.excludedContact.findMany({where:{organizationId:a.org},select:{identifier:true}});
 if(exclusions.some(x=>excluded.has(x.identifier.trim().toLowerCase())))return null;
 return supplier;
}

const historicGrantShape=z.object({id:id,organizationId:id,enquiryId:id,sourceId:id,sourceVersion:hex,planDigest:hex,planPayloadHash:hex,policyVersion:z.number().int(),sender:email,kinds:z.array(z.string()),expires:z.string().datetime(),recipients:z.array(z.object({supplierId:id,address:email,lineIds:z.array(id),proofs:z.array(z.object({lineId:id,evidenceId:id,digest:hex,observed:z.number().int()}))}))}).passthrough();
async function originalGrant(tx:Tx,a:Scope,binding:{lineId:string;evidenceId:string;evidenceDigest:string;observedAt:string;sourceId:string},sentAt?:Date){
 if(a.grantId==="recording")return exactRecording()?hash(["recording",a.org,a.enquiryId,a.planId,a.sourceVersion,a.supplierId,a.sender,a.senderAddress]):null;
 if(!/^durable:[a-f0-9-]{36}$/.test(a.grantId))return null; // Historical live trial token is not a standing public seller proof.
 const raw=(await tx.appSetting.findFirst({where:{organizationId:a.org,key:"procurement.verified-outreach.case.v1:"+hash(a.enquiryId)},select:{value:true}}))?.value;
 const parsed=historicGrantShape.safeParse(parseJson(raw??null,null));if(!raw||!parsed.success)return null;
 const g=parsed.data,expires=Date.parse(g.expires),recipients=g.recipients.filter(r=>r.supplierId===a.supplierId&&r.address===a.sender);
 if(g.id!==a.grantId||g.organizationId!==a.org||g.enquiryId!==a.enquiryId||g.sourceId!==binding.sourceId||g.sourceVersion!==a.sourceVersion||g.sender!==a.senderAddress||!g.kinds.includes("RFQ_INITIAL")||expires<=a.boundAt.getTime()||sentAt&&expires<=sentAt.getTime()||recipients.length!==1||!recipients[0].lineIds.includes(binding.lineId))return null;
 const proofs=recipients[0].proofs.filter(q=>q.lineId===binding.lineId);
 if(proofs.length!==1||proofs[0].evidenceId!==binding.evidenceId||proofs[0].digest!==binding.evidenceDigest||proofs[0].observed!==Date.parse(binding.observedAt))return null;
 return sha(raw);
}

async function selectedPublicEvidence(tx:Tx,a:Scope,line:PlanLineEntry,sourceId:string,consentDigest:string){
 if(!Number.isFinite(a.boundAt.valueOf())||a.boundAt>new Date()||!line.supplierIds.includes(a.supplierId)||!procurementUnit(line.unit)||!Number.isFinite(line.quantity)||line.quantity<=0||!Number.isFinite(line.toSource)||line.toSource<=0||line.toSource>line.quantity)return null;
 const [supplier,choiceRow,item]=await Promise.all([
  activeSupplier(tx,a),
  tx.appSetting.findFirst({where:{organizationId:a.org,key:"procurement.case.shortlist.v1:"+hash([a.org,a.enquiryId,a.sourceVersion])},select:{value:true}}),
  tx.enquiryItem.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:line.enquiryItemId,retiredAt:null}}),
 ]);
 const selected=shortlistShape.safeParse(parseJson(choiceRow?.value??null,null));
 if(!supplier||!item||!selected.success||!item.sourceRef||!item.sourceKey?.startsWith("responses:"+sourceId+":")||item.specSource!=="EXTRACTED"||item.specConfirmedAt||item.reviewStatus==="REJECTED"||!procurementReadiness(item).canRequest||item.lineNo!==line.lineNo||item.quantity!==line.quantity||procurementUnit(item.unit)!==procurementUnit(line.unit)||rfqLineDescription(item)!==line.description)return null;
 const ex=parseJson<{engine?:string;sourceVersion?:string;sourceId?:string;descriptionEvidence?:string}>(item.extractedJson,{}),s=selected.data;
 if(ex.engine!=="RESPONSES"||ex.sourceVersion!==a.sourceVersion||ex.sourceId!==sourceId||ex.descriptionEvidence!==item.description||s.organizationId!==a.org||s.enquiryId!==a.enquiryId||s.sourceVersion!==a.sourceVersion||s.decisionDigest!==hash([a.org,a.enquiryId,a.sourceVersion,s.choice]))return null;
 const lineChoices=s.choice.lines.filter(l=>l.lineId===line.enquiryItemId),candidateId=hash([a.org,a.enquiryId,a.sourceVersion,line.enquiryItemId,a.supplierId]);
 if(lineChoices.length!==1)return null;
 const selectedEvidence=lineChoices[0].choices.filter(x=>x.candidateId===candidateId);
 if(selectedEvidence.length!==1)return null;
 const evidence=await tx.sourcingCandidateEvidence.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,enquiryItemId:line.enquiryItemId,id:selectedEvidence[0].evidenceId,supplierId:a.supplierId,source:"SEARCH",qualified:true}});
 if(!evidence||evidence.supplierName!==supplier.name||evidence.reason!==null)return null;
 const d=parseJson<{sourceUrl?:string;capabilityText?:string;observedProductPage?:boolean;observedProductAt?:string;contactProvenance?:Parameters<typeof hasOfficialOutreachContact>[0]["contact"]}>(evidence.evidenceJson,{});
 if(!d.sourceUrl||!d.capabilityText||d.observedProductPage!==true||supplierSourcePurpose(d.sourceUrl,d.capabilityText)!=="OTHER"||explicitFastenerSellerEvidence(item.description,d.capabilityText)===false||!hasOfficialOutreachContact({supplierWebsite:supplier.website,supplierDomain:supplier.domain,email:a.sender,capabilityUrl:d.sourceUrl,contact:d.contactProvenance}))return null;
 const observed=exactOfficialObservation({sourceUrl:d.sourceUrl,observedProductAt:d.observedProductAt,capabilityText:d.capabilityText,email:a.sender,contact:d.contactProvenance},a.boundAt);
 if(!observed||observed.checkedAt.valueOf()!==evidence.createdAt.valueOf()||officialObservationEvidenceId({enquiryId:a.enquiryId,enquiryItemId:item.id,supplierId:supplier.id,observation:observed})!==evidence.id)return null;
 const domainValue=a.sender.split("@")[1];if(!domain.safeParse(domainValue).success)return null;
 const sourceDemandDigest=hash([item.id,item.sourceKey,item.sourceRef,item.rawText,item.extractedJson,item.description,item.quantity,item.unit,item.missingFields,item.specSource,item.brand,item.size,item.material,item.grade,item.pressureRating,item.schedule,item.standard,item.industrialSpecJson,item.fastenerSpecJson]);
 const base={v:1,organizationId:a.org,enquiryId:a.enquiryId,supplierId:a.supplierId,recipient:a.sender,domain:domainValue,procurementSender:a.senderAddress,sourceId,sourceVersion:a.sourceVersion,lineId:item.id,lineDigest:hash(line),sourceDemandDigest,candidateId,evidenceId:evidence.id,evidenceDigest:sha(evidence.evidenceJson),observedAt:observed.checkedAt.toISOString(),productPage:observed.productPage,contactPage:observed.contactPage,shortlistDecisionDigest:s.decisionDigest,selectedReplayProof:s.selectedReplayProof,commercialConsentDigest:consentDigest,planId:a.planId,grantId:a.grantId,boundAt:a.boundAt.toISOString()};
 const grantDigest=await originalGrant(tx,a,base);if(!grantDigest)return null;
 const parsed=bindingShape.safeParse({...base,grantDigest});return parsed.success?parsed.data:null;
}

/** Freeze only: invoked after the exact native shortlist/grant were verified
 * in the existing enquiry lock transaction and before the first RFQ is queued. */
export async function capturePublicCaseSeller(tx:Tx,a:Scope&{lines:PlanLineEntry[]}):Promise<PublicOrdinarySellerBinding[]>{
 if(!a.lines.length||a.lines.length>50||new Set(a.lines.map(l=>l.enquiryItemId)).size!==a.lines.length)return [];
 const scope=await currentCommercialSource(tx,a);if(!scope)return [];
 const plan=await tx.sourcingOutreachPlan.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:a.planId,status:"FROZEN"},select:{planJson:true,hash:true}});
 const payload=parseJson<PlanPayload|null>(plan?.planJson??null,null);
 if(!plan||!payload||hash(payload)!==plan.hash||!Array.isArray(payload.lines)||!payload.suppliers?.some(s=>s.supplierId===a.supplierId&&s.supplierEmail===a.sender&&s.lines.length===a.lines.length&&s.lines.every(l=>a.lines.some(x=>x.enquiryItemId===l.enquiryItemId)))||a.lines.some(l=>!payload.lines.some(x=>x.enquiryItemId===l.enquiryItemId&&hash(x)===hash(l))))return [];
 if(await (await import("./outreachGrant")).currentOutreachGrant(tx,a.org,a.enquiryId,"RFQ_INITIAL",a.sender,a.senderAddress)!==a.grantId)return [];
 const out:PublicOrdinarySellerBinding[]=[];
 for(const line of a.lines){const b=await selectedPublicEvidence(tx,a,line,scope.sourceId,scope.commercialConsentDigest);if(b)out.push(b);}
 return out;
}

/** Revalidate the exact original sent RFQ + frozen receipt, not a model claim
 * or a fresh lookup that could silently replace a historical seller. */
async function currentPublicRequest(tx:Tx,a:BindingRequest){
 if(!Number.isFinite(a.receivedAt.valueOf())||a.receivedAt>new Date()||await requireTenantId()!==a.org)return null;
 const request=await tx.sourcingMessage.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:a.requestId,kind:"RFQ_INITIAL",batchId:null,status:"SENT",recipient:a.sender,mailboxRole:"PROCUREMENT",sentAt:{lt:a.receivedAt}}});
 if(!request?.sentAt||!request.threadId||!request.senderAddress||!request.providerMessageId||!request.providerThreadId||!request.outboundMessageId)return null;
 const d=parseJson<{planHash?:string;responsesOutreachGrant?:string;providerSimulated?:boolean;rfqLineSnapshot?:PlanLineEntry[];ordinaryPublicSellerBindings?:unknown}>(request.decisionJson,{}),saved=recordedBindingShape.safeParse(d.ordinaryPublicSellerBindings);
 if(!saved.success||!d.planHash||!d.responsesOutreachGrant||!Array.isArray(d.rfqLineSnapshot)||d.providerSimulated!==false&&!(exactRecording()&&d.responsesOutreachGrant==="recording"&&d.providerSimulated===true))return null;
 const first=saved.data[0];
 if(new Set(saved.data.map(b=>b.lineId)).size!==saved.data.length||saved.data.some(b=>b.organizationId!==a.org||b.enquiryId!==a.enquiryId||b.supplierId!==a.supplierId||b.recipient!==a.sender||b.procurementSender!==request.senderAddress||b.grantId!==d.responsesOutreachGrant||b.planId!==first.planId||b.domain!==first.domain||b.sourceVersion!==first.sourceVersion||b.sourceId!==first.sourceId||Date.parse(b.boundAt)>request.createdAt.valueOf()||request.createdAt>request.sentAt!))return null;
 const scope=await currentCommercialSource(tx,{org:a.org,enquiryId:a.enquiryId,sourceVersion:first.sourceVersion,senderAddress:request.senderAddress});
 if(!scope||scope.sourceId!==first.sourceId)return null;
 const [thread,outbound,plan,receipt]=await Promise.all([
  tx.supplierThread.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:request.threadId,supplierId:a.supplierId,supplierEmail:a.sender,providerThreadId:request.providerThreadId,firstSentAt:{not:null}}}),
  tx.outboundMessage.findFirst({where:{organizationId:a.org,id:request.outboundMessageId,operationKey:request.operationKey,kind:"SUPPLIER_RFQ",channel:"EMAIL",status:"SENT",providerMessageId:request.providerMessageId,providerThreadId:request.providerThreadId,recipient:a.sender,relatedType:"Enquiry",relatedId:a.enquiryId,sentAt:request.sentAt}}),
  tx.sourcingOutreachPlan.findFirst({where:{organizationId:a.org,enquiryId:a.enquiryId,id:first.planId,status:"FROZEN",hash:d.planHash},select:{planJson:true,hash:true}}),
  tx.appSetting.findFirst({where:{organizationId:a.org,key:"procurement.case.rfq.freeze.v1:"+first.planId},select:{value:true}}),
 ]);
 const payload=parseJson<PlanPayload|null>(plan?.planJson??null,null);
 if(!thread||thread.firstSentAt?.valueOf()!==request.sentAt.valueOf()||thread.providerMessageId!==request.providerMessageId||!outbound||outbound.attempts<1||outbound.subject!==request.subject||outbound.body!==request.body||!plan||!payload||hash(payload)!==plan.hash||!receipt||request.operationKey!=="rfq-initial:"+first.planId+":"+a.supplierId)return null;
 const {nativeFrozenDraftProof}=await import("../unattended/planning");
 if(receipt.value!==await nativeFrozenDraftProof(tx,a.org,a.enquiryId,first.planId,payload,plan.hash,first.sourceVersion,request.senderAddress,first.grantId))return null;
 const valid:PublicOrdinarySellerBinding[]=[];
 for(const old of saved.data){
  const line=d.rfqLineSnapshot.filter(x=>x.enquiryItemId===old.lineId);if(line.length!==1||old.commercialConsentDigest!==scope.commercialConsentDigest)return null;
  const b:Scope={org:a.org,enquiryId:a.enquiryId,supplierId:a.supplierId,sender:a.sender,sourceVersion:old.sourceVersion,senderAddress:old.procurementSender,grantId:old.grantId,planId:old.planId,boundAt:new Date(old.boundAt)};
  const rechecked=await selectedPublicEvidence(tx,b,line[0],scope.sourceId,scope.commercialConsentDigest);
  if(!rechecked||hash(rechecked)!==hash(old)||await originalGrant(tx,b,old,request.sentAt)!==old.grantDigest)return null;
  valid.push(old);
 }
 return valid;
}

/** Actual ordinary MIME verification (including exact aligned DKIM) is still
 * mandatory; this read-only result only scopes the acceptable sender domain. */
export async function publicOrdinaryContactForRequest(tx:Tx,a:BindingRequest){
 try{const b=await currentPublicRequest(tx,a);return b?.length?{domain:b[0].domain}:null;}catch{return null;}
}
export async function verifyPublicCaseSeller(tx:Tx,a:BindingRequest&{lineId:string}){
 try{const b=await currentPublicRequest(tx,a),hit=b?.filter(x=>x.lineId===a.lineId);if(hit?.length!==1)return null;const binding=hit[0];return {domain:binding.domain,digest:hash(binding),sourceVersion:binding.sourceVersion,sourceId:binding.sourceId,binding};}catch{return null;}
}
