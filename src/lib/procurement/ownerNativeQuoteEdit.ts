import type {Prisma,CustomerQuotation,CustomerQuotationItem} from "@prisma/client";
import {Prisma as P} from "@prisma/client";
import {createHash} from "node:crypto";
import {db} from "../db";
import {currentTenant} from "../tenant";
import {lockCommercialEnquiry} from "../commercial/enquiryLock";
import {parseJson} from "../json";
import {nativeApprovalBlock} from "./nativeApprovalGate";
import {belowMarginFloor} from "../pricing/rules";
type Tx=Prisma.TransactionClient;
type Quote=CustomerQuotation&{items:CustomerQuotationItem[]};
type Prices={version:number;validityDate:string|null;subtotal:number;taxAmount:number;total:number;items:{id:string;unitPrice:number|null;lineTotal:number|null}[]};
type Seal={org:string;enquiryId:string;quoteId:string;actor:string;reason:string;originalApprovalId:string;previousApprovalId:string;anchorHash:string;fixedHash:string;base:Prices;before:Prices;after:Prices};
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const key=(id:string,v:number)=>"procurement.owner-quote-edit.v1:"+id+":"+v;
const money=(v:P.Decimal)=>v.toDecimalPlaces(2,P.Decimal.ROUND_HALF_UP);
const priced=(q:Quote):Prices=>({version:q.version,validityDate:q.validityDate?.toISOString()??null,subtotal:q.subtotal,taxAmount:q.taxAmount,total:q.total,items:q.items.map(x=>({id:x.id,unitPrice:x.unitPrice,lineTotal:x.lineTotal})).sort((a,b)=>a.id.localeCompare(b.id))});
const fixed=(q:Quote)=>hash([q.organizationId,q.enquiryId,q.id,q.quoteNumber,q.customerId,q.customerName,q.customerPhone,q.customerEmail,q.currency,q.paymentTerms,q.deliveryTerms,q.deliveryAddress,q.terms,q.notes,q.internalCostTotal,q.internalCostComplete,q.items.map(x=>[x.id,x.enquiryItemId,x.description,x.specs,x.quantity,x.unit,x.costPrice,x.stockQuantity,x.procureQuantity,x.stockUnitCost,x.procureUnitCost,x.costIncomplete,x.costStatus,x.supplierOfferId,x.countryOfOrigin,x.certification,x.leadTimeDays,x.deliveryTerms,x.deliveryLocation,x.validityDate,x.technicalNotes]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))]);
export async function nativeQuoteMarker(tx:Tx,org:string,id:string){
 const rows=await tx.appSetting.findMany({where:{organizationId:org,key:{in:["procurement.stock.quote.v1:"+id,"procurement.partner.quote.v1:"+id]}},select:{key:true,value:true}});
 return rows.length===1?rows[0]:null;
}
async function sealFor(tx:Tx,q:Quote){
 const row=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:q.organizationId,key:key(q.id,q.version)}}});
 if(!row)return null;
 return parseJson<Seal|null>(row.value,null);
}
function amounts(q:Quote,org:{taxEnabled:boolean;taxRatePct:number;minMarginPct:number}){
 if(!q.internalCostComplete||q.internalCostTotal==null||!Number.isFinite(q.internalCostTotal)||q.internalCostTotal<=0)return null;
 let sum=new P.Decimal(0);
 for(const l of q.items){
  if(l.unitPrice==null||!Number.isFinite(l.unitPrice)||l.unitPrice<=0||l.costPrice==null||!Number.isFinite(l.costPrice)||l.costPrice<=0||l.costIncomplete||l.priceStatus!=="PRICED"||!Number.isFinite(l.quantity)||l.quantity<=0)return null;
  const unit=new P.Decimal(String(l.unitPrice));if(!unit.equals(money(unit)))return null;
  const line=money(unit.mul(String(l.quantity)));if(l.lineTotal==null||!line.equals(String(l.lineTotal))||line.lte(0)||line.times(new P.Decimal(100).minus(org.minMarginPct)).lt(new P.Decimal(String(l.costPrice)).mul(String(l.quantity)).times(100)))return null;
  sum=sum.plus(line);
 }
 const subtotal=sum.toNumber();if(!Number.isFinite(subtotal)||belowMarginFloor(q.internalCostTotal,subtotal,org.minMarginPct)||new P.Decimal(String(q.internalCostTotal)).gt(sum))return null;
 const tax=org.taxEnabled?money(sum.mul(org.taxRatePct).div(100)):new P.Decimal(0);
 return {subtotal,taxAmount:tax.toNumber(),total:sum.plus(tax).toNumber()};
}
/** Validate latest explicit immutable owner revision, then supply original prices
 * to the existing independently reconstructed stock/allocation evidence gate. */
export async function ownerQuoteBasis<T extends Quote>(tx:Tx,q:T,acceptedAt?:Date):Promise<T|null>{
 const marker=await nativeQuoteMarker(tx,q.organizationId,q.id);const s=await sealFor(tx,q);
 if(!s){const any=await tx.appSetting.count({where:{organizationId:q.organizationId,key:{startsWith:"procurement.owner-quote-edit.v1:"+q.id+":"}}});return any?null:q;}
 if(!marker||s.org!==q.organizationId||s.enquiryId!==q.enquiryId||s.quoteId!==q.id||s.anchorHash!==hash(marker)||s.fixedHash!==fixed(q)||hash(s.after)!==hash(priced(q))||s.before.version+1!==s.after.version||s.base.version>=q.version)return null;
 if(!await tx.auditLog.findFirst({where:{organizationId:q.organizationId,actorId:s.actor,action:"quotation.native_owner_revision_sealed",entityType:"CustomerQuotation",entityId:q.id,metaJson:JSON.stringify({version:q.version,previousApprovalId:s.previousApprovalId,sealHash:hash(s)})},select:{id:true}}))return null;
 const org=await tx.organization.findUnique({where:{id:q.organizationId},select:{taxEnabled:true,taxRatePct:true,minMarginPct:true}});
 const totals=org&&amounts(q,org);
 if(!q.validityDate||(acceptedAt?q.validityDate<acceptedAt:q.validityDate<=new Date())||!s.base.validityDate||q.validityDate.valueOf()>Date.parse(s.base.validityDate)||!totals||totals.subtotal!==q.subtotal||totals.taxAmount!==q.taxAmount||totals.total!==q.total)return null;
 const prior=await tx.approval.findFirst({where:{id:s.previousApprovalId,organizationId:q.organizationId,enquiryId:q.enquiryId,entityId:q.id,type:"CUSTOMER_QUOTATION",documentVersion:"v"+s.before.version,status:"INVALIDATED",invalidatedAt:{not:null}},select:{id:true}});
 if(!prior||!await tx.user.findFirst({where:{organizationId:q.organizationId,id:s.actor,role:"OWNER"},select:{id:true}}))return null;
 if(s.base.version!==s.before.version){const p=await tx.appSetting.findUnique({where:{organizationId_key:{organizationId:q.organizationId,key:key(q.id,s.before.version)}}});const prev=parseJson<Seal|null>(p?.value??null,null);if(!prev||hash(prev.base)!==hash(s.base)||prev.originalApprovalId!==s.originalApprovalId||hash(prev.after)!==hash(s.before)||prev.fixedHash!==s.fixedHash||prev.anchorHash!==s.anchorHash)return null;}
 else if(s.originalApprovalId!==s.previousApprovalId||hash(s.base)!==hash(s.before))return null;
 const items=q.items.map(l=>{const p=s.base.items.find(x=>x.id===l.id);return p?{...l,unitPrice:p.unitPrice,lineTotal:p.lineTotal}:null;});
 if(items.some(l=>!l)||items.length!==s.base.items.length)return null;
 return {...q,version:s.base.version,validityDate:s.base.validityDate?new Date(s.base.validityDate):null,subtotal:s.base.subtotal,taxAmount:s.base.taxAmount,total:s.base.total,items:items as CustomerQuotationItem[]};
}
/** Resolve only a sealed current buyer version from the original native receipt. */
export async function currentOwnerQuoteApprovalId(tx:Tx,org:string,enquiry:string,id:string,original:string){
 const q=await tx.customerQuotation.findFirst({where:{organizationId:org,enquiryId:enquiry,id},include:{items:true}});if(!q)return null;
 const s=await sealFor(tx,q);if(!s)return await tx.appSetting.count({where:{organizationId:org,key:{startsWith:"procurement.owner-quote-edit.v1:"+id+":"}}})?null:original;
 if(s.originalApprovalId!==original||!await ownerQuoteBasis(tx,q))return null;
 const a=await tx.approval.findFirst({where:{organizationId:org,enquiryId:enquiry,entityId:id,type:"CUSTOMER_QUOTATION",documentVersion:"v"+q.version,invalidatedAt:null,status:{in:["PENDING","APPROVED"]}},orderBy:[{createdAt:"desc"},{id:"desc"}],select:{id:true}});
 return a&&await tx.auditLog.findFirst({where:{organizationId:org,actorId:s.actor,action:"quotation.native_owner_revision",entityType:"CustomerQuotation",entityId:id,metaJson:JSON.stringify({version:q.version,previousApprovalId:s.previousApprovalId,newApprovalId:a.id,sealHash:hash(s)})},select:{id:true}})?a.id:null;
}
type Result={ok:boolean;error?:string};
export async function editNativeQuotePrice(input:{quotationId:string;itemId?:string;unitPrice?:number|null;validityDate?:Date;reason?:string|null;userId:string;actorLabel:string;expectedVersion?:number;expectedApprovalHash?:string}):Promise<Result>{
 const tenant=await currentTenant();if(!tenant?.userId||tenant.userId!==input.userId||!(tenant.source==="session"||process.env.NODE_ENV==="test"&&tenant.source==="test"))return {ok:false,error:"Active owner required."};
 const org=tenant.organizationId,reason=input.reason?.trim();const price=input.unitPrice,validity=input.validityDate;
 if(!reason||reason.length>500||(validity?!!input.itemId||price!=null||!Number.isFinite(validity.valueOf()):!input.itemId||price==null||!Number.isFinite(price)||price<=0||!new P.Decimal(String(price)).equals(money(new P.Decimal(String(price))))))return {ok:false,error:"Enter a positive two-decimal price and a reason."};
 try{return await db.$transaction(async tx=>{
  const head=await tx.customerQuotation.findFirst({where:{organizationId:org,id:input.quotationId},select:{enquiryId:true}});if(!head)throw Error("Quotation not found.");
  await lockCommercialEnquiry(tx,head.enquiryId);
  const q=await tx.customerQuotation.findFirst({where:{organizationId:org,id:input.quotationId,enquiryId:head.enquiryId,status:"AWAITING_APPROVAL",sentAt:null,approvedAt:null},include:{items:true}});
  if(!q||q.version!==input.expectedVersion||q.correlationToken||q.providerMessageId||q.providerThreadId||q.sentTo||q.outcome)throw Error("Review the latest unissued draft before editing.");
  const a=await tx.approval.findFirst({where:{organizationId:org,enquiryId:q.enquiryId,entityId:q.id,type:"CUSTOMER_QUOTATION",status:"PENDING",documentVersion:"v"+q.version,invalidatedAt:null},orderBy:[{createdAt:"desc"},{id:"desc"}]});
  if(!a||!a.contentHash||a.contentHash!==input.expectedApprovalHash||await nativeApprovalBlock(tx,{organizationId:org,type:"CUSTOMER_QUOTATION",entityId:q.id,approvalId:a.id,actorId:input.userId,stage:"APPROVE"}))throw Error("Current owner approval and commercial authorization required.");
  const {buildQuotationPdfBuffer,bufferHash}=await import("../pdf/documents"),{quotationContentHash}=await import("../commercial/approvalBinding");const pdf=await buildQuotationPdfBuffer(q.id,tx);if(!pdf.ok||!a.boundRecipient||!a.boundSender||quotationContentHash({quotation:{...q,items:[...q.items].sort((a,b)=>a.id.localeCompare(b.id))},recipient:a.boundRecipient,sender:a.boundSender,mailboxRole:a.boundMailboxRole,attachmentHash:bufferHash(pdf.buffer)})!==a.contentHash)throw Error("Original approved-content proof changed; nothing was edited.");
  const marker=await nativeQuoteMarker(tx,org,q.id);if(!marker||parseJson<{revision?:unknown}>(marker.value,{}).revision)throw Error("This issued-buyer revision cannot be manually edited.");
  const effects=await Promise.all([tx.outboundMessage.count({where:{organizationId:org,OR:[{relatedId:q.id},{metadataJson:{contains:q.id}},{operationKey:{contains:q.id}}]}}),tx.stockReservation.count({where:{organizationId:org,quotationId:q.id}}),tx.customerAcceptanceReview.count({where:{organizationId:org,quotationId:q.id}}),tx.salesOrder.count({where:{organizationId:org,quotationId:q.id}}),tx.customerQuotation.count({where:{organizationId:org,enquiryId:q.enquiryId,version:{gt:q.version}}})]);if(effects.some(Boolean))throw Error("Prior commercial effects prevent an in-place pending revision.");
  if(await(await import("./stockDraftEvidence")).stockQuoteBlock(tx,org,q.enquiryId,q.id))throw Error("The verified source or pricing basis changed.");
  const line=q.items.find(l=>l.id===input.itemId);if(!validity&&!line)throw Error("Quotation line not found.");
  if(validity&&(!q.validityDate||validity<=new Date()||validity>q.validityDate))throw Error("Quotation validity may only be shortened within verified evidence.");
  if(validity?validity.valueOf()===q.validityDate?.valueOf():price===line?.unitPrice)return {ok:true};
  const base=await ownerQuoteBasis(tx,q);if(!base)throw Error("Owner revision proof changed.");
  const prior=await sealFor(tx,q),before=priced(q);
  const modified={...q,version:q.version+1,validityDate:validity??q.validityDate,items:q.items.map(l=>line&&l.id===line.id?{...l,unitPrice:price!,lineTotal:money(new P.Decimal(String(price)).mul(String(l.quantity))).toNumber()}:l)};
  const currency=await tx.organization.findUniqueOrThrow({where:{id:org},select:{taxEnabled:true,taxRatePct:true,minMarginPct:true}});
  const totals=amounts(modified,currency);if(!totals)throw Error("Selling price violates verified costs or the margin floor.");
  Object.assign(modified,totals);
  const seal:Seal={org,enquiryId:q.enquiryId,quoteId:q.id,actor:input.userId,reason,originalApprovalId:prior?.originalApprovalId??a.id,previousApprovalId:a.id,anchorHash:hash(marker),fixedHash:fixed(q),base:priced(base),before,after:priced(modified)};
  const invalidated=await tx.approval.updateMany({where:{organizationId:org,id:a.id,entityId:q.id,status:"PENDING",contentHash:a.contentHash,invalidatedAt:null},data:{status:"INVALIDATED",invalidatedAt:new Date(),invalidatedReason:"Owner revised selling price; fresh exact approval required."}});if(invalidated.count!==1)throw Error("Approval changed concurrently.");
  const updated=await tx.customerQuotation.updateMany({where:{organizationId:org,id:q.id,version:q.version,status:"AWAITING_APPROVAL",sentAt:null,approvedAt:null},data:{version:modified.version,validityDate:modified.validityDate,...totals,pdfPath:null,pdfGeneratedAt:null,changeSummary:"Owner revised buyer quotation; verified source and costs unchanged."}});if(updated.count!==1)throw Error("Quotation changed concurrently.");
  if(line)await tx.customerQuotationItem.update({where:{id:line.id},data:{unitPrice:price,lineTotal:modified.items.find(l=>l.id===line.id)!.lineTotal,pricingSource:"OWNER_OVERRIDE",overrideReason:reason,overrideById:input.userId,overrideAt:new Date()}});
  await tx.appSetting.create({data:{organizationId:org,key:key(q.id,modified.version),value:JSON.stringify(seal)}});
  await tx.auditLog.create({data:{organizationId:org,actorId:input.userId,actorLabel:input.actorLabel,action:"quotation.native_owner_revision_sealed",entityType:"CustomerQuotation",entityId:q.id,metaJson:JSON.stringify({version:modified.version,previousApprovalId:a.id,sealHash:hash(seal)})}});
  const bound=await(await import("../commercial/sendFlow")).bindQuotationApproval(q.id,tx);if(!bound.ok||!bound.approvalId||!await tx.approval.findFirst({where:{id:bound.approvalId,organizationId:org,entityId:q.id,documentVersion:"v"+modified.version,status:"PENDING",boundRecipient:a.boundRecipient,boundSender:a.boundSender,boundMailboxRole:"SALES",contentHash:{not:null}}}))throw Error(bound.error??"Revised document binding failed.");
  await tx.auditLog.create({data:{organizationId:org,actorId:input.userId,actorLabel:input.actorLabel,action:"quotation.native_owner_revision",entityType:"CustomerQuotation",entityId:q.id,metaJson:JSON.stringify({version:modified.version,previousApprovalId:a.id,newApprovalId:bound.approvalId,sealHash:hash(seal)})}});
  return {ok:true};
 },{isolationLevel:"Serializable",timeout:45000});}catch(e){const message=e instanceof Error?e.message:"";const exposed=new Set(["Quotation not found.","Review the latest unissued draft before editing.","Current owner approval and commercial authorization required.","Original approved-content proof changed; nothing was edited.","This issued-buyer revision cannot be manually edited.","Prior commercial effects prevent an in-place pending revision.","The verified source or pricing basis changed.","Quotation line not found.","Quotation validity may only be shortened within verified evidence.","Owner revision proof changed.","Selling price violates verified costs or the margin floor.","Approval changed concurrently.","Quotation changed concurrently.","Revised document binding failed."]);return {ok:false,error:exposed.has(message)?message:"Quotation edit not completed. Refresh the current draft and try again."};}
}
