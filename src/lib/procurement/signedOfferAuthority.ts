import {procurementRequestSourceVersion} from "./requestSourceVersion";
import {isStockStale,availableQuantity} from "../inventory/matching";
import {Prisma,type SourcingMessage} from "@prisma/client";
import {requireTenantId} from "../tenant";
import {parseEmailAddress} from "../intake/identity";
import {procurementUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import {verifyCompanyEvidence,bodySha,ordinarySellerQuote,type OrdinaryQuoteClaim} from "./firmEvidenceWire";
import {buyerCatalogueState} from "./buyerCatalogue";
import {scopeRetainedCustomerEmail,type StoredHtmlReplyScope} from "../email/inboundBody";
import {hasRecordedEmailAuthenticationFailure} from "../workflow/unknownSenderImageHold";
import {readEffectiveNativePolicyJson,nativeCommercialConsentKey} from "./nativeCommercialConsent";
import {ordinaryFullQuantityCompatible} from "./ordinaryQuantity";
import {sourceFirstSourcingIntent} from "./sourceFirstCoverage";
import {z} from "zod";
import {currentNegotiationReply} from "./currentNegotiationReply";
export type FirmClient=Prisma.TransactionClient;
type Keys={org:string;enquiryId:string;threadId:string;itemId:string;replyId:string;eventId:string;price:string;currency:string;offerVersionId?:string};
type EventProof={ordinary?:boolean;doc?:{sha256:string};proofDigest?:string;nativeId:string;connectionId:string;provider:string;replyId:string;requestId:string;complete:boolean};
type Frozen={enquiryItemId:string;lineNo:number;description:string;quantity:number;unit:string;toSource:number;fromStock:number;supplierIds:string[];sourceFirstDemandDigest?:string};
type Policy={enabled?:boolean;processor?:string;allowCommercialData?:boolean;allowProcurementText?:boolean;allowFirmCommercialEvidence?:boolean;procurementMailbox?:string;mailbox?:string;allowSalesText?:boolean;receivingLocation?:string;permittedSupplierPaymentTerms?:string[]};
type VerifiedCaseSeller={kind:"VERIFIED_CASE_SELLER_V1";domain:string;sender:string;supplierId:string;verifiedAt:string;commercialConsentDigest:string};
type CaseSellerProof=VerifiedCaseSeller|{kind:"PUBLIC_FIRST_PARTY_V1";domain:string;proofDigest:string};
const issueStockSchema=z.discriminatedUnion("basis",[z.object({v:z.literal(1),basis:z.literal("PHYSICAL_MATCH"),checkedAt:z.string().datetime(),productId:z.string().min(1),fromStock:z.number().nonnegative(),toSource:z.number().positive(),status:z.enum(["CONFIRMED_SHORT","CONFIRMED_PARTIAL"])}).strict(),z.object({v:z.literal(1),basis:z.literal("SOURCING_FIRST_POLICY"),checkedAt:z.string().datetime(),sourceDemandDigest:z.string().regex(/^[0-9a-f]{64}$/)}).strict()]);
type IssueStockProof=z.infer<typeof issueStockSchema>;
type OrdinaryBuyerBinding={lineId:string;boundAt:string;sourceVersion:string;sellerSku:string|null;digest:string;caseSeller?:CaseSellerProof;issueStockProof?:IssueStockProof};
type OrdinaryRequest=Pick<SourcingMessage,"id"|"organizationId"|"enquiryId"|"threadId"|"recipient"|"senderAddress"|"kind"|"status"|"sentAt"|"createdAt"|"operationKey"|"outboundMessageId"|"providerMessageId"|"decisionJson">;
const ordinaryPolicyReady=(p:Policy|null)=>!!p?.enabled&&p.processor==="OPENAI_RESPONSES"&&p.allowCommercialData===true&&p.allowFirmCommercialEvidence===true&&p.allowProcurementText===true;
const recentVerification=(d:Date|null,at:Date)=>d instanceof Date&&Number.isFinite(d.valueOf())&&d<=at&&at.valueOf()-d.valueOf()<=30*86400000;
const sellerDomain=(address:string)=>/^[^@\s]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(address)?address.split("@")[1]:null;
async function hasCurrentCommercialCaseConsent(tx:FirmClient,org:string,policy:Policy|null){
 // The effective reader has already checked this exact owner receipt and its
 // current audited scope. An old direct policy by itself is not new case authority.
 return ordinaryPolicyReady(policy)&&!!await tx.appSetting.findFirst({where:{organizationId:org,key:nativeCommercialConsentKey},select:{key:true}});
}
async function verifiedCaseSeller(tx:FirmClient,org:string,supplierId:string,sender:string,at:Date):Promise<VerifiedCaseSeller|null>{
 const domain=sellerDomain(sender);if(!domain)return null;
 const [s,consent]=await Promise.all([tx.supplier.findFirst({where:{organizationId:org,id:supplierId,status:"ACTIVE",identityStatus:"VERIFIED",isDemo:false,doNotContact:false,bouncedAt:null,email:{equals:sender,mode:"insensitive"}},select:{id:true,name:true,notes:true,email:true,domain:true,lastVerifiedAt:true,contacts:{where:{organizationId:org},select:{email:true}}}}),tx.appSetting.findFirst({where:{organizationId:org,key:nativeCommercialConsentKey},select:{value:true}})]);
 if(!s||!consent||s.email?.trim().toLowerCase()!==sender||s.domain&&s.domain.trim().toLowerCase()!==domain||!recentVerification(s.lastVerifiedAt,at)||/^(?:no.?reply|do.?not.?reply)@/i.test(sender)||/sample|test only|do not use/i.test(s.name+" "+(s.notes??"")))return null;
 const addresses=[sender,...s.contacts.flatMap(c=>c.email?.trim().toLowerCase()?[c.email.trim().toLowerCase()]:[])],excluded=new Set(addresses.flatMap(x=>[x,x.split("@")[1],"@"+x.split("@")[1]]));
 if((await tx.excludedContact.findMany({where:{organizationId:org},select:{identifier:true}})).some(x=>excluded.has(x.identifier.trim().toLowerCase())))return null;
 return {kind:"VERIFIED_CASE_SELLER_V1",domain,sender,supplierId,verifiedAt:s.lastVerifiedAt!.toISOString(),commercialConsentDigest:bodySha(consent.value)};
}
async function verifyKnownCaseSeller(tx:FirmClient,x:{org:string;enquiryId:string;supplierId:string;seller:string;request:OrdinaryRequest;at:Date;binding:OrdinaryBuyerBinding},policy:Policy|null){
 try{
  const {org,enquiryId,supplierId,seller,request,at,binding}=x,proof=binding.caseSeller,boundAt=new Date(binding.boundAt);
  if(proof?.kind!=="VERIFIED_CASE_SELLER_V1"||!await hasCurrentCommercialCaseConsent(tx,org,policy)||request.organizationId!==org||request.enquiryId!==enquiryId||request.kind!=="RFQ_INITIAL"||request.status!=="SENT"||!request.sentAt||!request.outboundMessageId||!request.providerMessageId||request.recipient!==seller||!request.senderAddress||!Number.isFinite(boundAt.valueOf())||boundAt>request.createdAt||request.createdAt>request.sentAt||request.sentAt>=at)return null;
  const current=await verifiedCaseSeller(tx,org,supplierId,seller,boundAt);if(!current||JSON.stringify(current)!==JSON.stringify(proof))return null;
  const decision=parseJson<{planHash?:string;responsesOutreachGrant?:string}>(request.decisionJson,{}),key=/^rfq-initial:([^:]+):([^:]+)$/.exec(request.operationKey);
  if(!key||key[2]!==supplierId||!decision.planHash||!decision.responsesOutreachGrant)return null;
  const plan=await tx.sourcingOutreachPlan.findFirst({where:{organizationId:org,enquiryId,id:key[1],status:"FROZEN",hash:decision.planHash}});
  if(!plan)return null;
  const frozen=parseJson<import("../unattended/planning").PlanPayload|null>(plan.planJson,null);if(!frozen||bodySha(JSON.stringify(frozen))!==plan.hash)return null;
  const {nativeFreezeReceiptKey,nativeFrozenDraftProof}=await import("../unattended/planning");
  const receipt=await tx.appSetting.findFirst({where:{organizationId:org,key:nativeFreezeReceiptKey(plan.id)},select:{value:true}});
  if(!receipt||receipt.value!==await nativeFrozenDraftProof(tx,org,enquiryId,plan.id,frozen,plan.hash,binding.sourceVersion,request.senderAddress,decision.responsesOutreachGrant))return null;
  return current;
 }catch{return null}
}
/** Sender authority for parsing a current ordinary supplier reply, NOT offer or
 * purchase authority. Only exact current legacy pin or an independently frozen
 * case-scoped known/public seller may enter the aligned DKIM verifier. */
export async function ordinaryCaseSupplierContact(tx:FirmClient,x:{org:string;enquiryId:string;supplierId:string;seller:string;request:OrdinaryRequest;at:Date}):Promise<{domain:string}|null>{
 const {org,enquiryId,supplierId,seller,request,at}=x,policy=parseJson<Policy|null>(await readEffectiveNativePolicyJson(tx,org),null);
 if(await requireTenantId()!==org||!ordinaryPolicyReady(policy))return null;
 const pin=(await import("./ordinaryMail")).ordinaryContact(policy,supplierId,seller,at);
 if(pin&&await tx.supplier.findFirst({where:{id:supplierId,organizationId:org,email:{equals:seller,mode:"insensitive"},status:"ACTIVE",identityStatus:"VERIFIED",doNotContact:false,bouncedAt:null},select:{id:true}}))return {domain:pin.domain};
 const decision=parseJson<{ordinaryBuyerBindings?:OrdinaryBuyerBinding[];ordinaryPublicSellerBindings?:unknown[]}>(request.decisionJson,{});
 if(Array.isArray(decision.ordinaryBuyerBindings))for(const binding of decision.ordinaryBuyerBindings.slice(0,50)){
  if(binding?.caseSeller?.kind==="VERIFIED_CASE_SELLER_V1"){const p=await verifyKnownCaseSeller(tx,{...x,binding},policy);if(p)return {domain:p.domain};}
 }
 if(Array.isArray(decision.ordinaryPublicSellerBindings)&&decision.ordinaryPublicSellerBindings.length)return (await import("./publicOrdinarySellerAuthority")).publicOrdinaryContactForRequest(tx,{org,enquiryId,supplierId,sender:seller,requestId:request.id,receivedAt:at});
 return null;
}
type OfferRow={id:string;organizationId:string;enquiryId:string;enquiryItemId:string;threadId:string;supplierId:string;sourceReplyId:string|null;status:string;evidenceJson:string;eligible:boolean;matchStatus:string;unitPrice:unknown;currency:string|null;priceBasis:string;quantityAvailable:number|null;moq:number|null;packSize:number|null;leadTimeDays:number|null;freightPerShipment:unknown;validityDate:Date|null;paymentTerms:string|null};
export async function partnerAuthorityState(tx:FirmClient & Pick<Prisma.TransactionClient,"sourcingOfferVersion">,v:OfferRow,quoteId?:string):Promise<"OTHER"|"VERIFIED"|"BLOCKED">{
 if(!parseJson<{partner?:unknown}>(v.evidenceJson,{}).partner)return "OTHER";
 return await verifiedPartnerOfferVersion(tx,v,quoteId)?"VERIFIED":"BLOCKED";
}
/** Reuse the exact verified offer snapshot for native purchase facts instead
 * of re-running the entire physical/recipient/fee verification twice. */
export async function verifiedPartnerOfferVersion(tx:FirmClient,v:OfferRow,quoteId?:string){
 const a=parseJson<{partner?:{eventId?:string;digest?:string;catalogueDigest?:string;sourceId?:string;quoteNumber?:string;revision?:number}}>(v.evidenceJson,{}).partner;
 if(!a)return null;
 if(!a.eventId||v.status!=="VALID"||!v.eligible||v.matchStatus!=="EXACT"||!v.sourceReplyId||v.unitPrice==null||!v.currency)return null;
 const latest=await tx.sourcingOfferVersion.findFirst({where:{organizationId:v.organizationId,threadId:v.threadId,enquiryItemId:v.enquiryItemId},orderBy:{version:"desc"},select:{id:true}});
 if(latest?.id!==v.id)return null;
 const snap=await verifiedPartnerOffer(tx,{org:v.organizationId,enquiryId:v.enquiryId,threadId:v.threadId,itemId:v.enquiryItemId,replyId:v.sourceReplyId,eventId:a.eventId,price:String(v.unitPrice),currency:v.currency,offerVersionId:v.id},quoteId);
 if(!snap||snap.supplierId!==v.supplierId||snap.sourceId!==a.sourceId||snap.proofDigest!==a.digest||snap.catalogueDigest!==a.catalogueDigest||snap.quoteNumber!==a.quoteNumber||snap.revision!==a.revision||!v.validityDate||snap.validUntil.valueOf()!==v.validityDate.valueOf()||v.paymentTerms!==snap.paymentTerms||v.priceBasis!==(snap.shipmentCharge?"EX_WORKS":"DELIVERED")||String(v.freightPerShipment)!==String(snap.shipmentCharge?new Prisma.Decimal(snap.shipmentCharge.amount):0)||!freightEvidenceMatches(v.evidenceJson,snap.freightEvidence)||snap.shipmentCharge&&(snap.shipmentCharge.supplierId!==v.supplierId||JSON.stringify(parseJson<{shipmentCharge?:unknown}>(v.evidenceJson,{}).shipmentCharge)!==JSON.stringify(snap.shipmentCharge))||v.quantityAvailable!==snap.offer.available||v.moq!==snap.offer.moq||v.packSize!==snap.offer.pack||v.leadTimeDays!==snap.offer.leadDays)return null;
 return snap;
}
type FreightEvidence=NonNullable<ReturnType<typeof import("./ordinaryMail").ordinaryExwFreightEvidence>>;
function freightEvidenceMatches(json:string,expected:FreightEvidence|null){
 const evidence=parseJson<Record<string,unknown>>(json,{});
 if(!expected)return evidence.quoteWideExw===undefined&&evidence.quoteWideSingleShipment===undefined;
 return ["quoteWideExw","quoteWideSingleShipment","standardCharges"].every(k=>JSON.stringify(evidence[k])===JSON.stringify(expected[k as keyof FreightEvidence]));
}
type NativeTerms={destination:string;currency:string;requiredDelivery:string|null;permittedPayments:string[]};
function nativeTerms(enq:{deliveryLocation:string|null;deliveryDate:Date|null;currency:string|null;organization:{defaultCurrency:string}},policy:Policy):NativeTerms|null{
 const destination=enq.deliveryLocation?.trim()||policy.receivingLocation?.trim(),currency=enq.currency||enq.organization.defaultCurrency,payments=policy.permittedSupplierPaymentTerms;
 if(!destination||!currency||!Array.isArray(payments)||!payments.length||payments.some(p=>typeof p!=="string"||!p)||new Set(payments).size!==payments.length||enq.deliveryDate&&!Number.isFinite(enq.deliveryDate.valueOf()))return null;
 return {destination,currency,requiredDelivery:enq.deliveryDate?.toISOString()??null,permittedPayments:[...payments].sort()};
}
// A narrowly bounded identity alternative for ordinary authenticated replies.
// Static pinned authority keeps its required pre-existing SKU relation. New
// owner-consented case seller proof freezes exact source demand and seller;
// an authenticated later statement may supply its SKU, never create a Product.
async function ordinaryNativeAuthority(tx:FirmClient,a:{org:string;enquiryId:string;itemId:string;buyerSourceId:string;buyer:string;customerContactId:string;terms:NativeTerms;policy:Policy;supplierId:string;sender:string;verifiedAt:Date|null;supplierIsDemo:boolean;sentAt:Date;wording:string;unit:string;frozen:Frozen;expectedSourceVersion:string;expectedSellerSku?:string|null;caseSeller?:CaseSellerProof;issueStockProof?:unknown}){
 const {org,enquiryId,itemId,buyerSourceId,policy,unit,frozen,sentAt}=a;
 const pin=(await import("./ordinaryMail")).ordinaryContact(policy,a.supplierId,a.sender,sentAt);
 const age=(d:Date|null)=>d instanceof Date&&Number.isFinite(d.valueOf())&&d<=sentAt&&sentAt.valueOf()-d.valueOf()<=30*86400000;
 if((!a.caseSeller&&(!pin||!age(a.verifiedAt)))||a.supplierIsDemo||!policy.allowSalesText||!policy.mailbox)return null;
 const [m,i]=await Promise.all([
  tx.message.findFirst({where:{organizationId:org,enquiryId,id:buyerSourceId,direction:"INBOUND",channel:"EMAIL"},select:{id:true,body:true,bodyHash:true,subject:true,rawMeta:true,bodyTablesJson:true,fromAddress:true,bodyRetained:true,skipReason:true,receivedAt:true,attachments:{select:{id:true,sha256:true,sizeBytes:true},orderBy:{id:"asc"}}}}),
  tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:itemId,retiredAt:null},select:{id:true,description:true,quantity:true,unit:true,sourceKey:true,sourceRef:true,rawText:true,extractedJson:true,matchedStockJson:true,matchedProductId:true,stockMatchStatus:true,inventoryCheckedAt:true,stockIsStale:true,quantityFromStock:true,quantityToSource:true}})
 ]);
 if(!m?.bodyRetained||m.body===null||m.skipReason||m.attachments.length>1||m.receivedAt>sentAt||bodySha(m.body)!==m.bodyHash||parseEmailAddress(m.fromAddress??"")?.toLowerCase()!==a.buyer||!i||i.quantity!==frozen.quantity||procurementUnit(i.unit??"")!==unit)return null;
 const meta=parseJson<{nativeSalesOrigin?:{connectionId:string;address:string;provider:string};excludedCategory?:unknown;emailHeaders?:Record<string,string>;attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;bodyTruncated?:boolean;htmlReplyScope?:StoredHtmlReplyScope}|null>(m.rawMeta,null);
 const origin=meta?.nativeSalesOrigin;
 if(!meta||meta.excludedCategory||meta.attachmentFetchIncomplete||meta.authoredInlineAttachmentAmbiguous||meta.bodyTruncated||hasRecordedEmailAuthenticationFailure(meta.emailHeaders)||Object.entries(meta.emailHeaders??{}).some(([k,v])=>/^list-unsubscribe/i.test(k)||(/^auto-submitted$/i.test(k)&&v.trim().toLowerCase()!=="no"))||!origin||typeof origin.address!=="string"||typeof origin.connectionId!=="string"||!["GMAIL","MICROSOFT365"].includes(origin.provider)||origin.address.toLowerCase()!==policy.mailbox.toLowerCase()||!await tx.mailboxConnection.findFirst({where:{organizationId:org,id:origin.connectionId,role:"SALES",status:"CONNECTED",provider:origin.provider,address:{equals:origin.address,mode:"insensitive"}},select:{id:true}}))return null;
 const authored=scopeRetainedCustomerEmail(m.body,m.subject,meta.htmlReplyScope);
 if(authored.ambiguousHtml||authored.hasHistoricalBody)return null;
 const sv=procurementRequestSourceVersion(m);
 const e=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string;sourceLine?:number;level?:string;descriptionEvidence?:string;quantityText?:string;unitText?:string}>(i.extractedJson,{});
 const c=parseJson<{engine?:string;sourceVersion?:string;coverage?:{id?:string;status?:string;basis?:string;match?:string;productId?:string;fromStock?:number;toSource?:number;checkedAt?:string}}>(i.matchedStockJson,{}),cov=c.coverage;
 const ln=e.sourceLine,raw=typeof ln==="number"&&Number.isInteger(ln)&&ln>0?authored.body.split(/\r?\n/)[ln-1]:null;
 if(sv!==a.expectedSourceVersion||e.engine!=="RESPONSES"||e.sourceId!==m.id||e.sourceVersion!==sv||e.descriptionEvidence!==i.description)return null;
 const workbook=m.attachments.length===1?await (await import("./ordinaryWorkbookSource")).ordinaryWorkbookBuyerLine(tx,org,enquiryId,m.id,sv,itemId,frozen.quantity,unit):null;
 if(m.attachments.length&&(!workbook||workbook.rfqDescription!==a.wording))return null;
 const clarified=await(await import("./nativeBuyerClarificationReply")).readVerifiedBuyerClarificationDetails(tx,org,enquiryId,itemId);if(clarified===null)return null;const effectiveWording=clarified.length?i.description+" ("+clarified.map(f=>f.label+": "+f.value).join("; ")+")":i.description;
 if(!workbook){
 if(effectiveWording!==a.wording||e.level!=="CURRENT_LINE_LITERAL"||!raw||raw!==i.rawText||i.sourceKey!=="responses:"+m.id+":"+ln||i.sourceRef!=="message:"+m.id+"#L"+ln||typeof e.quantityText!=="string"||!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(e.quantityText)||Number(e.quantityText.replace(/,/g,""))!==i.quantity||procurementUnit(e.unitText??"")!==unit)return null;
 // Recheck the independent current physical buyer line, not a model's stored label.
 const esc=(v:string)=>v.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
 const normal=(v:string)=>v.trim().replace(/\s+/g," ");
 const wording=esc(normal(i.description)),amount=esc(e.quantityText)+"\\s*"+esc(e.unitText!);
 const prefix="(?:\\d{1,4}[.)](?:\\s+(?=\\S)|(?=[\\p{L}]))|-\\s+)?",sep="(?:\\s*[-:|;\\u2013\\u2014]\\s*|\\s+)";
 if(!new RegExp("^"+prefix+"(?:"+wording+sep+amount+"|"+amount+sep+wording+")[.;]?$","u").test(normal(raw)))return null;
 }
 const issued=a.issueStockProof===undefined?null:issueStockSchema.safeParse(a.issueStockProof);
 if(issued&&!issued.success)return null;
 const issue=issued?.success?issued.data:null;
 const checked=Date.parse(issue?.checkedAt??cov?.checkedAt??"");
 if(!Number.isFinite(checked)||checked<m.receivedAt.valueOf()||checked>sentAt.valueOf()||sentAt.valueOf()-checked>=15*60000)return null;
 let firstDemand:string|null=null,issueProof:IssueStockProof;
 if(frozen.sourceFirstDemandDigest!==undefined||issue?.basis==="SOURCING_FIRST_POLICY"||!issue&&cov?.basis==="SOURCING_FIRST_POLICY"){
  const [o,row]=await Promise.all([tx.organization.findUnique({where:{id:org},select:{inventoryMode:true}}),tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:itemId,retiredAt:null}})]);
  const intent=row&&sourceFirstSourcingIntent(row,{org,enquiryId,sourceId:m.id,sourceVersion:sv,inventoryMode:o?.inventoryMode},issue?Date.now():sentAt.valueOf(),issue?null:900000);
  if(!intent||intent.demandDigest!==frozen.sourceFirstDemandDigest||intent.quantity!==frozen.quantity||intent.unit!==unit||frozen.fromStock!==0||frozen.toSource!==intent.quantity||issue&&(issue.basis!=="SOURCING_FIRST_POLICY"||issue.sourceDemandDigest!==intent.demandDigest))return null;
  firstDemand=intent.demandDigest;issueProof={v:1,basis:"SOURCING_FIRST_POLICY",checkedAt:new Date(checked).toISOString(),sourceDemandDigest:firstDemand};
 }else{
  if(issue){const currentChecked=Date.parse(cov?.checkedAt??"");if(issue.basis!=="PHYSICAL_MATCH"||issue.fromStock!==frozen.fromStock||issue.toSource!==frozen.toSource||issue.status!==(frozen.fromStock>0?"CONFIRMED_PARTIAL":"CONFIRMED_SHORT")||c.engine!=="RESPONSES"||c.sourceVersion!==sv||cov?.id!==i.id||cov.basis!=="PHYSICAL_MATCH"||cov.match!=="EXACT"||cov.productId!==issue.productId||i.matchedProductId!==issue.productId||i.stockMatchStatus!=="EXACT"||i.stockIsStale||!i.inventoryCheckedAt||i.inventoryCheckedAt.valueOf()!==currentChecked||!Number.isFinite(currentChecked)||currentChecked<checked||currentChecked>Date.now())return null;issueProof=issue;}
  else{
   if(c.engine!=="RESPONSES"||c.sourceVersion!==sv||cov?.id!==i.id||cov.basis!=="PHYSICAL_MATCH"||cov.match!=="EXACT"||!cov.productId||i.matchedProductId!==cov.productId||i.stockMatchStatus!=="EXACT"||i.stockIsStale||!i.inventoryCheckedAt||i.inventoryCheckedAt.valueOf()!==checked||!["CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(cov.status??"")||cov.fromStock!==frozen.fromStock||cov.toSource!==frozen.toSource||i.quantityFromStock!==frozen.fromStock||i.quantityToSource!==frozen.toSource)return null;
   issueProof={v:1,basis:"PHYSICAL_MATCH",checkedAt:new Date(checked).toISOString(),productId:cov.productId,fromStock:frozen.fromStock,toSource:frozen.toSource,status:cov.status as "CONFIRMED_SHORT"|"CONFIRMED_PARTIAL"};
  }
 }
 const sourceOnly=!!firstDemand&&!!a.caseSeller;
 const products=sourceOnly?[]:await tx.product.findMany({where:{organizationId:org,name:{equals:i.description,mode:"insensitive"}},select:{id:true,sku:true,name:true,unit:true,category:true,brand:true,material:true,grade:true,size:true,pressureRating:true,schedule:true,standard:true,specs:true,fastenerSpecJson:true,industrialSpecJson:true,isDemo:true,createdAt:true,updatedAt:true},take:2});
 const p=products[0]??null;
 if(!sourceOnly&&(products.length!==1||!p||(!firstDemand&&(issueProof.basis!=="PHYSICAL_MATCH"||p.id!==issueProof.productId))||p.isDemo||!p.sku||p.name!==i.description||procurementUnit(p.unit)!==unit||p.createdAt>sentAt||p.updatedAt>sentAt||(!firstDemand&&await tx.enquiryItem.count({where:{organizationId:org,enquiryId,retiredAt:null,matchedProductId:p.id}})!==1)))return null;
 const relationSelect={id:true,productId:true,sku:true,title:true,description:true,specs:true,isDemo:true,lastSeenAt:true,sourceUrl:true} as const;
 let sellerSku:string|null=null,rel:Prisma.SupplierProductGetPayload<{select:typeof relationSelect}>|null=null;
 if(!a.caseSeller){if(!p)return null;
 const prebound=await tx.supplierProduct.findMany({where:{organizationId:org,supplierId:a.supplierId,productId:p.id,sku:{not:null}},select:relationSelect,take:2});
 if(prebound.length!==1||!prebound[0]?.sku||!/^[a-z0-9][a-z0-9._/-]{1,80}$/i.test(prebound[0].sku))return null;
 sellerSku=prebound[0].sku;
 if(a.expectedSellerSku!==undefined&&a.expectedSellerSku!==sellerSku)return null;
 const relations=await tx.supplierProduct.findMany({where:{organizationId:org,supplierId:a.supplierId,sku:{equals:sellerSku,mode:"insensitive"}},select:relationSelect,take:2});
 rel=relations[0]??null;
 if(relations.length!==1||!rel||rel.id!==prebound[0].id||rel.isDemo||rel.productId!==p.id||rel.sku!==sellerSku||!age(rel.lastSeenAt))return null;
 }else if(a.expectedSellerSku!==undefined&&a.expectedSellerSku!==null)return null;
 // Existing downstream catalogueDigest binding revalidates this authority at every approval.
 const digest=(a.caseSeller?"ordinary-case-seller-v1:":firstDemand?"ordinary-source-first-v1:":workbook?"ordinary-workbook-v1:":"ordinary-native-v1:")+bodySha(JSON.stringify([org,enquiryId,itemId,a.buyer,a.customerContactId,m.fromAddress,m.receivedAt.toISOString(),a.terms,sv,workbook??raw,ln,i.description,...(clarified.length?[clarified]:[]),i.quantity,unit,checked,p,rel,a.caseSeller??pin,a.caseSeller?null:a.verifiedAt?.toISOString(),sentAt.toISOString(),[frozen.enquiryItemId,frozen.lineNo,frozen.description,frozen.quantity,frozen.unit,frozen.fromStock,frozen.toSource,[...frozen.supplierIds].sort()],...(firstDemand?[firstDemand]:[])]));
 return {productId:p?.id??null,digest,sellerSku,sourceVersion:sv,sourceFirst:!!firstDemand,issueStockProof:issueProof};
}
const legacyIssueKey=(org:string,enquiryId:string,requestId:string,b:OrdinaryBuyerBinding)=>"procurement.ordinary.issue-stock.v1:"+bodySha(JSON.stringify([org,enquiryId,requestId,b.lineId,b.digest]));
async function exactFrozenProof(tx:FirmClient,org:string,enquiryId:string,request:OrdinaryRequest,sourceVersion:string){
 try{
  if(request.organizationId!==org||request.enquiryId!==enquiryId||request.kind!=="RFQ_INITIAL"||request.status!=="SENT"||!request.providerMessageId||!request.outboundMessageId||!request.sentAt||!request.senderAddress)return null;
  const d=parseJson<{planHash?:string;responsesOutreachGrant?:string}>(request.decisionJson,{}),k=/^rfq-initial:([^:]+):([^:]+)$/.exec(request.operationKey);if(!k||!d.planHash||!d.responsesOutreachGrant)return null;
  const plan=await tx.sourcingOutreachPlan.findFirst({where:{organizationId:org,enquiryId,id:k[1],status:"FROZEN",hash:d.planHash}});if(!plan)return null;
  const frozen=parseJson<import("../unattended/planning").PlanPayload|null>(plan.planJson,null);if(!frozen||bodySha(JSON.stringify(frozen))!==plan.hash)return null;
  const {nativeFreezeReceiptKey,nativeFrozenDraftProof}=await import("../unattended/planning"),receipt=await tx.appSetting.findFirst({where:{organizationId:org,key:nativeFreezeReceiptKey(plan.id)},select:{value:true}});
  return receipt&&receipt.value===await nativeFrozenDraftProof(tx,org,enquiryId,plan.id,frozen,plan.hash,sourceVersion,request.senderAddress,d.responsesOutreachGrant)?{digest:receipt.value,supplierId:k[2]}:null;
 }catch{return null;}
}
function legacyReceipt(org:string,enquiryId:string,request:OrdinaryRequest,b:OrdinaryBuyerBinding,freezeDigest:string,proof:IssueStockProof){return {v:1,org,enquiryId,requestId:request.id,lineId:b.lineId,bindingDigest:b.digest,sourceVersion:b.sourceVersion,freezeDigest,proof};}
/** Preserve only an independently verified original binding BEFORE native stock
 * observations are overwritten. Existing messages/freeze receipts remain immutable. */
export async function preserveLegacyOrdinaryIssueStockProof(tx:FirmClient,org:string,enquiryId:string,lineIds:string[]){
 if(await requireTenantId()!==org||!lineIds.length)return;
 const messages=await tx.sourcingMessage.findMany({where:{organizationId:org,enquiryId,kind:"RFQ_INITIAL",status:"SENT",decisionJson:{contains:"ordinaryBuyerBindings"}}});
 for(const request of messages){
  const d=parseJson<{ordinaryBuyerBindings?:OrdinaryBuyerBinding[];rfqLineSnapshot?:Frozen[];ordinaryPublicSellerBindings?:import("./publicOrdinarySellerAuthority").PublicOrdinarySellerBinding[]}>(request.decisionJson,{});
  if(!Array.isArray(d.ordinaryBuyerBindings)||!Array.isArray(d.rfqLineSnapshot))continue;
  for(const b of d.ordinaryBuyerBindings.filter(b=>b&&lineIds.includes(b.lineId)&&b.issueStockProof===undefined)){
   const key=legacyIssueKey(org,enquiryId,request.id,b);if(await tx.appSetting.findFirst({where:{organizationId:org,key},select:{key:true}}))continue;
   const freeze=await exactFrozenProof(tx,org,enquiryId,request,b.sourceVersion),boundAt=new Date(b.boundAt);if(!freeze||!Number.isFinite(boundAt.valueOf())||boundAt>request.createdAt||request.createdAt>request.sentAt!)continue;
   const fresh=await captureOrdinaryBuyerBindings(tx,{org,enquiryId,supplierId:freeze.supplierId,sender:request.recipient,sourceVersion:b.sourceVersion,lines:d.rfqLineSnapshot.filter(l=>l.enquiryItemId===b.lineId),boundAt,publicBindings:d.ordinaryPublicSellerBindings});
   if(fresh.length!==1||!fresh[0].issueStockProof)continue;
   const {issueStockProof:proof,...prior}=fresh[0];if(JSON.stringify(prior)!==JSON.stringify(b))continue;
   await tx.appSetting.create({data:{organizationId:org,key,value:JSON.stringify(legacyReceipt(org,enquiryId,request,b,freeze.digest,proof))}});
  }
 }
}
async function issuedStockProof(tx:FirmClient,org:string,enquiryId:string,request:OrdinaryRequest,b:OrdinaryBuyerBinding):Promise<{ok:true;proof?:IssueStockProof}|{ok:false}>{
 const stored=b.issueStockProof===undefined?await tx.appSetting.findFirst({where:{organizationId:org,key:legacyIssueKey(org,enquiryId,request.id,b)},select:{value:true}}):null;
 if(b.issueStockProof===undefined&&!stored)return {ok:true}; // old binding remains strict against the intact original row
 const freeze=await exactFrozenProof(tx,org,enquiryId,request,b.sourceVersion);if(!freeze)return {ok:false};
 const p=issueStockSchema.safeParse(b.issueStockProof??parseJson<{proof?:unknown}>(stored?.value??null,{}).proof);if(!p.success)return {ok:false};
 if(stored&&stored.value!==JSON.stringify(legacyReceipt(org,enquiryId,request,b,freeze.digest,p.data)))return {ok:false};
 return {ok:true,proof:p.data};
}
// Capture positive authority only during the native RFQ freeze transaction. Existing
// RFQs or legacy outreach cannot acquire a binding retroactively on receipt of a quote.
export async function captureOrdinaryBuyerBindings(tx:FirmClient,a:{org:string;enquiryId:string;supplierId:string;sender:string;sourceVersion:string;lines:Frozen[];boundAt:Date;publicBindings?:import("./publicOrdinarySellerAuthority").PublicOrdinarySellerBinding[]}):Promise<OrdinaryBuyerBinding[]>{
 const {org,enquiryId,supplierId,sender,sourceVersion,boundAt}=a;
 if(await requireTenantId()!==org||!Number.isFinite(boundAt.valueOf())||boundAt>new Date()||!/^[a-f0-9]{64}$/.test(sourceVersion))return [];
 const [enq,supplier,p]=await Promise.all([
  tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null},select:{customerEmail:true,contactId:true,deliveryLocation:true,deliveryDate:true,currency:true,organization:{select:{defaultCurrency:true}}}}),
  tx.supplier.findFirst({where:{organizationId:org,id:supplierId,status:"ACTIVE",identityStatus:"VERIFIED",doNotContact:false,bouncedAt:null,email:{equals:sender,mode:"insensitive"}}}),
  readEffectiveNativePolicyJson(tx,org)
 ]);
 const policy=parseJson<Policy|null>(p,null),buyer=enq?.customerEmail?.trim().toLowerCase();
 if(!buyer||!enq?.contactId||!policy?.enabled||policy.processor!=="OPENAI_RESPONSES"||!policy.allowCommercialData||!policy.allowFirmCommercialEvidence||!policy.allowProcurementText||(!supplier&&!a.publicBindings?.length))return [];
 if(!await tx.contact.findFirst({where:{organizationId:org,id:enq.contactId,kind:"CUSTOMER",email:buyer}})&&(await (await import("./nativeBuyerRecipient")).readCurrentNativeBuyerRecipient(tx,org,enquiryId))!==buyer)return [];
 const terms=nativeTerms(enq,policy);if(!terms)return [];
 const signed=await buyerCatalogueState(tx,org,buyer,boundAt);
 if(signed.kind!=="ABSENT")return []; // Registered catalogue has precedence, even if invalid.
 const pin=supplier?(await import("./ordinaryMail")).ordinaryContact(policy,supplierId,sender,boundAt):null;
 const newConsent=!pin&&await hasCurrentCommercialCaseConsent(tx,org,policy);
 const known=newConsent&&supplier?await verifiedCaseSeller(tx,org,supplierId,sender,boundAt):null;
 const bindings:OrdinaryBuyerBinding[]=[];
 for(const line of a.lines){
  if(!line.supplierIds.includes(supplierId)||line.toSource<=0)continue;
  const row=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:line.enquiryItemId,retiredAt:null},select:{sourceKey:true}});
  const unit=procurementUnit(line.unit),source=/^responses:([^:]+):(?:\d+|d:[^:]+:\d+)$/.exec(row?.sourceKey??"");
  if(!unit||!source)continue;
  const pub=newConsent&&a.publicBindings?.find(b=>b.lineId===line.enquiryItemId&&b.sourceVersion===sourceVersion&&b.sourceId===source[1]&&b.boundAt===boundAt.toISOString());
  const caseSeller:CaseSellerProof|undefined=pub?{kind:"PUBLIC_FIRST_PARTY_V1",domain:pub.domain,proofDigest:bodySha(JSON.stringify(pub))}:known??undefined;
  if(!pin&&!caseSeller)continue;
  const authority=await ordinaryNativeAuthority(tx,{org,enquiryId,itemId:line.enquiryItemId,buyerSourceId:source[1],buyer,customerContactId:enq.contactId,terms,policy,supplierId,sender,verifiedAt:supplier?.lastVerifiedAt??null,supplierIsDemo:supplier?.isDemo??false,sentAt:boundAt,wording:line.description,unit,frozen:line,expectedSourceVersion:sourceVersion,caseSeller});
  if(authority)bindings.push({lineId:line.enquiryItemId,boundAt:boundAt.toISOString(),sourceVersion,sellerSku:authority.sellerSku,digest:authority.digest,issueStockProof:authority.issueStockProof,...(caseSeller?{caseSeller}:{})});
 }
 return bindings;
}
export async function verifiedPartnerOffer(tx:FirmClient,k:Keys,quoteId?:string){
 const {org,enquiryId,threadId,itemId,replyId,eventId}=k;if(await requireTenantId()!==org)return null;
 const policy=parseJson<Policy|null>(await readEffectiveNativePolicyJson(tx,org),null);
 if(!policy?.enabled||policy.processor!=="OPENAI_RESPONSES"||!policy.allowProcurementText||!policy.allowCommercialData||!policy.allowFirmCommercialEvidence||!policy.procurementMailbox)return null;
 const ev=await tx.sourcingMessage.findFirst({where:{id:eventId,organizationId:org,enquiryId,threadId,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",mailboxRole:"PROCUREMENT"}});
 const d=parseJson<EventProof|null>(ev?.decisionJson??null,null);
 if(!ev?.receivedAt||!d?.complete||!d.proofDigest||d.replyId!==replyId||ev.senderAddress?.toLowerCase()!==policy.procurementMailbox.toLowerCase())return null;
 const key="procurement.partner.reply.v1:"+eventId,seller=ev.recipient.toLowerCase(),evidence=await tx.appSetting.findFirst({where:{organizationId:org,key}});
 if(!evidence||bodySha(evidence.value)!==d.proofDigest)return null;
 let quote:OrdinaryQuoteClaim|null=null,ordinaryDomain:string|undefined;
 if(d.ordinary){const w=parseJson<{kind?:string;domain?:string;rawDigest?:string;attachmentDigest?:string|null;claim?:unknown}>(evidence.value,{}),q=ordinarySellerQuote.safeParse(w.claim);
  if(w.kind!=="ORDINARY_DOMAIN_MAIL_V1"||!q.success||w.rawDigest!==q.data.jti||w.attachmentDigest!==(d.doc?.sha256??null)||q.data.aud!=="argus-procurement:"+org||q.data.exp*1000<=Date.now()||q.data.iat!==Math.floor(ev.receivedAt.valueOf()/1000))return null;
  if(!w.domain)return null;ordinaryDomain=w.domain;quote=q.data;
 }else quote=verifyCompanyEvidence(evidence.value,"SUPPLIER_QUOTE",org,seller,ev.receivedAt);
 if(!quote||quote.bodySha256!==bodySha(ev.body)||quote.sellerAddress.toLowerCase()!==seller||!policy.permittedSupplierPaymentTerms?.includes(quote.paymentTerms))return null;
 const original=await(await import("./responsesAgent")).caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0});if(!original.data)return null;
 const [box,thread,source,request,enq,item,buyerMail]=await Promise.all([
  tx.mailboxConnection.findFirst({where:{id:d.connectionId,organizationId:org,status:"CONNECTED",role:"PROCUREMENT",provider:d.provider,address:{equals:policy.procurementMailbox,mode:"insensitive"}}}),
  tx.supplierThread.findFirst({where:{id:threadId,organizationId:org,enquiryId,supplierEmail:{equals:seller,mode:"insensitive"}}}),
  tx.supplierEmailReply.findFirst({where:{id:replyId,organizationId:org,provider:d.provider,fromAddress:{equals:seller,mode:"insensitive"},mailboxRole:"PROCUREMENT",mailboxAddress:{equals:policy.procurementMailbox,mode:"insensitive"},receivedAt:ev.receivedAt}}),
  tx.sourcingMessage.findFirst({where:{id:d.requestId,organizationId:org,enquiryId,threadId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:"SENT",sentAt:{lt:ev.receivedAt},recipient:{equals:seller,mode:"insensitive"},mailboxRole:"PROCUREMENT",senderAddress:{equals:policy.procurementMailbox,mode:"insensitive"}}}),
  tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null},select:{publicRef:true,customerEmail:true,contactId:true,deliveryLocation:true,deliveryDate:true,currency:true,organization:{select:{defaultCurrency:true}}}}),
  tx.enquiryItem.findFirst({where:{id:itemId,enquiryId,organizationId:org,retiredAt:null},select:{id:true,lineNo:true,description:true,quantity:true,unit:true,sourceKey:true}}),
  tx.message.findFirst({where:{id:original.data.sourceId,enquiryId,organizationId:org,channel:"EMAIL",direction:"INBOUND"},select:{id:true,fromAddress:true}})]);
 if(!box||!enq?.customerEmail||!enq.contactId||!buyerMail||!item?.sourceKey?.startsWith("responses:"+buyerMail.id+":")||!thread||!source||source.supplierId!==thread.supplierId||!request?.sentAt||!request.outboundMessageId||!request.providerMessageId||quote.rfqRef!==enq.publicRef||quote.threadRef!==thread.correlationToken||quote.iat<Math.floor(request.sentAt.valueOf()/1000))return null;
 const buyer=enq.customerEmail.trim().toLowerCase();if(parseEmailAddress(buyerMail.fromAddress)?.toLowerCase()!==buyer)return null;
 if(!await tx.contact.findFirst({where:{id:enq.contactId,organizationId:org,kind:"CUSTOMER",email:buyer}})&&(!d.ordinary||(await (await import("./nativeBuyerRecipient")).readCurrentNativeBuyerRecipient(tx,org,enquiryId,buyerMail.id))!==buyer))return null;
 if(quote.destination!==(enq.deliveryLocation?.trim()||policy.receivingLocation?.trim()))return null;
 const sent=await tx.outboundMessage.findFirst({where:{id:request.outboundMessageId,organizationId:org,status:"SENT",kind:"SUPPLIER_RFQ",operationKey:request.operationKey,providerMessageId:request.providerMessageId,recipient:{equals:seller,mode:"insensitive"}}});
 if(d.ordinary&&(await ordinaryCaseSupplierContact(tx,{org,enquiryId,supplierId:thread.supplierId,seller,request,at:ev.receivedAt}))?.domain!==ordinaryDomain)return null;
 const supplier=await tx.supplier.findFirst({where:{id:thread.supplierId,organizationId:org,...(d.ordinary?{status:{in:["ACTIVE","UNVERIFIED"]},isDemo:false}:{status:"ACTIVE",identityStatus:"VERIFIED"}),doNotContact:false,bouncedAt:null,email:{equals:seller,mode:"insensitive"}}});
 if(!sent||!supplier||!await currentNegotiationReply(tx,request,source,ev.receivedAt))return null;
 const signed=await buyerCatalogueState(tx,org,buyer,request.sentAt);if(signed.kind==="INVALID"||(signed.kind==="ABSENT"&&!d.ordinary))return null;
 const unit=procurementUnit(item.unit??""),frozen=parseJson<{rfqLineSnapshot?:Frozen[]}>(request.decisionJson,{}).rfqLineSnapshot;
 const match=frozen?.filter(x=>x.enquiryItemId===item.id);
 if(!unit||match?.length!==1||!match[0].supplierIds?.includes(supplier.id)||match[0].lineNo!==item.lineNo||match[0].quantity!==item.quantity||procurementUnit(match[0].unit)!==unit)return null;
 let fullWording=item.description;
 const clarifiedWording=await(await import("./nativeBuyerClarificationReply")).readVerifiedBuyerClarificationDetails(tx,org,enquiryId,itemId);if(clarifiedWording===null)return null;const buyerWording=clarifiedWording.length?item.description+" ("+clarifiedWording.map(f=>f.label+": "+f.value).join("; ")+")":item.description;
 if(clarifiedWording.length){if(match[0].description!==buyerWording)return null;fullWording=buyerWording;}
 else if(match[0].description!==item.description){
  if(!d.ordinary||signed.kind!=="ABSENT"||!item.sourceKey?.startsWith("responses:"+buyerMail.id+":d:"))return null;
  const binding=parseJson<{ordinaryBuyerBindings?:OrdinaryBuyerBinding[]}>(request.decisionJson,{}).ordinaryBuyerBindings?.filter(b=>b.lineId===itemId);
  if(binding?.length!==1)return null;
  const w=await (await import("./ordinaryWorkbookSource")).ordinaryWorkbookBuyerLine(tx,org,enquiryId,buyerMail.id,binding[0].sourceVersion,itemId,match[0].quantity,unit);
  if(!w||w.rfqDescription!==match[0].description)return null;fullWording=w.rfqDescription;
 }
 const row=(await tx.supplierThreadLine.findFirst({where:{organizationId:org,threadId,enquiryItemId:item.id,lineNo:item.lineNo,state:{not:"REMOVED"}}}));
 const offers=quote.lines.filter(x=>x.lineNo===item.lineNo);
 if(!row||row.requestedQty!==match[0].toSource||procurementUnit(row.unit)!==unit||offers.length!==1)return null;
 const offer=offers[0];
 const fractional=[offer.quantity,offer.available,offer.moq,offer.pack,item.quantity].some(v=>v!=null&&!Number.isInteger(v));
 if(d.ordinary&&fractional&&(match[0].fromStock!==0||match[0].toSource!==item.quantity))return null;
 const exactQuantity=d.ordinary?ordinaryFullQuantityCompatible(row.requestedQty,offer.available,offer.moq,offer.pack,unit):offer.available>=row.requestedQty&&offer.moq<=row.requestedQty&&row.requestedQty%offer.pack===0;
 if(offer.wording!==fullWording||procurementUnit(offer.unit)!==unit||offer.quantity!==row.requestedQty||!exactQuantity||k.currency!==offer.currency||offer.currency!==(enq.currency||enq.organization.defaultCurrency)||!new Prisma.Decimal(offer.unitPrice).equals(k.price)||new Prisma.Decimal(offer.unitPrice).lte(0))return null;
 if(enq.deliveryDate&&ev.receivedAt.getTime()+offer.leadDays*86400000>enq.deliveryDate.getTime()+86399999)return null;
 let productId:string|null,catalogueDigest:string,sourceFirst=false;
 if(signed.kind==="VERIFIED"){
  if(!await tx.supplier.findFirst({where:{id:thread.supplierId,organizationId:org,status:"ACTIVE",identityStatus:"VERIFIED",doNotContact:false,bouncedAt:null,email:{equals:seller,mode:"insensitive"}},select:{id:true}}))return null;
  const defs=signed.claim.lines.filter(x=>x.wording===item.description&&procurementUnit(x.unit)===unit);
  if(defs.length!==1)return null;
  const rule=defs[0],binding=rule.suppliers.filter(s=>s.supplierId===supplier.id);
  if(binding.length!==1||binding[0].sellerSku!==offer.sellerSku||rule.canonicalDescription!==offer.canonicalDescription)return null;
  const product=await tx.product.findFirst({where:{organizationId:org,sku:rule.productSku},select:{id:true,unit:true}});
  if(!product||procurementUnit(product.unit)!==unit||await tx.supplierProduct.count({where:{organizationId:org,supplierId:supplier.id,productId:product.id,sku:binding[0].sellerSku}})!==1)return null;
  productId=product.id;catalogueDigest=signed.digest;
 }else{
  const bindings=parseJson<{ordinaryBuyerBindings?:OrdinaryBuyerBinding[]}>(request.decisionJson,{}).ordinaryBuyerBindings;
  const matches=Array.isArray(bindings)?bindings.filter(x=>x?.lineId===itemId):[];
  const b=matches[0],boundAt=new Date(b?.boundAt??"");
  if(matches.length!==1||!b||!Number.isFinite(boundAt.valueOf())||boundAt>request.createdAt||request.createdAt>request.sentAt||(b.sellerSku!==null&&b.sellerSku!==offer.sellerSku)||offer.canonicalDescription!==fullWording)return null;
  let caseSeller:CaseSellerProof|undefined;
  if(b.caseSeller?.kind==="VERIFIED_CASE_SELLER_V1")caseSeller=await verifyKnownCaseSeller(tx,{org,enquiryId,supplierId:supplier.id,seller,request,at:ev.receivedAt,binding:b},policy)??undefined;
  else if(b.caseSeller?.kind==="PUBLIC_FIRST_PARTY_V1"){
   const pub=await (await import("./publicOrdinarySellerAuthority")).verifyPublicCaseSeller(tx,{org,enquiryId,supplierId:supplier.id,sender:seller,requestId:request.id,lineId:itemId,receivedAt:ev.receivedAt});
   if(pub&&pub.domain===b.caseSeller.domain&&pub.digest===b.caseSeller.proofDigest&&pub.sourceVersion===b.sourceVersion&&pub.sourceId===buyerMail.id)caseSeller={kind:"PUBLIC_FIRST_PARTY_V1",domain:pub.domain,proofDigest:pub.digest};
  }
  if(b.caseSeller&&!caseSeller||!caseSeller&&(b.sellerSku===null||!(await import("./ordinaryMail")).ordinaryContact(policy,supplier.id,seller,request.sentAt)))return null;
  const terms=nativeTerms(enq,policy);if(!terms)return null;
  const issue=await issuedStockProof(tx,org,enquiryId,request,b);if(!issue.ok)return null;
  const authority=await ordinaryNativeAuthority(tx,{org,enquiryId,itemId,buyerSourceId:buyerMail.id,buyer,customerContactId:enq.contactId,terms,policy,supplierId:supplier.id,sender:seller,verifiedAt:supplier.lastVerifiedAt,supplierIsDemo:supplier.isDemo,sentAt:boundAt,wording:fullWording,unit,frozen:match[0],expectedSourceVersion:b.sourceVersion,expectedSellerSku:b.sellerSku,caseSeller,issueStockProof:issue.proof});
  if(!authority||authority.digest!==b.digest)return null;
  productId=authority.productId;catalogueDigest=authority.digest;sourceFirst=authority.sourceFirst;
 }
 if(!sourceFirst){if(!productId)return null;const stock=await tx.inventoryStock.findMany({where:{organizationId:org,productId},select:{locationId:true,quantityOnHand:true,quantityReserved:true,lastUpdatedAt:true}}),now=new Date();
 if(!stock.length||stock.some(r=>isStockStale(r.lastUpdatedAt,now)||r.lastUpdatedAt>now||!Number.isFinite(r.quantityOnHand)||!Number.isFinite(r.quantityReserved)||r.quantityReserved<0))return null;
 let credit=new Map<string,number>();
 if(quoteId&&match[0].fromStock>0){
  const own=await (await import("./nativeOwnReservationCredit")).nativeOwnReservationCredit(tx,{org,enquiryId,quoteId,itemId,productId,offerVersionId:k.offerVersionId??"",quantity:match[0].quantity,fromStock:match[0].fromStock,toSource:match[0].toSource,unit,supplierId:supplier.id},stock,now);
  if(!own)return null;credit=own;
 }
 if(Math.min(match[0].quantity,stock.reduce((sum,r)=>sum+availableQuantity(r.quantityOnHand,r.quantityReserved-(credit.get(r.locationId)??0)),0))!==match[0].fromStock)return null;}
 const freightEvidence=quote.version===2?(await import("./ordinaryMail")).ordinaryExwFreightEvidence(quote):null;
 if(quote.version===2&&(!d.ordinary||!freightEvidence||offer.currency!=="AED"||quote.lines.some(l=>l.currency!=="AED")))return null;
 const shipmentCharge=quote.version===2?{kind:"SUPPLIER_PAYABLE_SHIPMENT" as const,amount:quote.freightTerms.amount,currency:quote.freightTerms.currency,quoteScope:bodySha(JSON.stringify([org,enquiryId,threadId,replyId,eventId,quote.quoteNumber,quote.revision,quote.destination,quote.lines,quote.freightTerms])),proofDigest:d.proofDigest,supplierId:supplier.id,supplierAddress:seller}:undefined;
 return {offer,tax:quote.tax,leadBasis:quote.leadBasis,validUntil:new Date(quote.exp*1000),paymentTerms:quote.paymentTerms,destination:quote.destination,revision:quote.revision,quoteNumber:quote.quoteNumber,sourceId:quote.jti,proofDigest:d.proofDigest,catalogueDigest,productId,supplierId:supplier.id,supplierAddress:seller,freightEvidence,shipmentCharge,deliveryBasis:shipmentCharge?"EXW_SUPPLIER_FREIGHT" as const:"DELIVERED" as const};
}
