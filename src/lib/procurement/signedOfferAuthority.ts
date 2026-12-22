import {isStockStale,availableQuantity} from "../inventory/matching";
import {Prisma} from "@prisma/client";
import {requireTenantId} from "../tenant";
import {parseEmailAddress} from "../intake/identity";
import {procurementUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import {verifyCompanyEvidence,bodySha,sellerQuote,type QuoteClaim} from "./firmEvidenceWire";
import {currentBuyerCatalogue} from "./buyerCatalogue";
export type FirmClient=Pick<Prisma.TransactionClient,"appSetting"|"supplierEmailReply"|"sourcingMessage"|"supplierThread"|"supplierThreadLine"|"mailboxConnection"|"supplier"|"outboundMessage"|"enquiry"|"message"|"contact"|"enquiryItem"|"product"|"supplierProduct"|"inventoryStock">;
type Keys={org:string;enquiryId:string;threadId:string;itemId:string;replyId:string;eventId:string;price:string;currency:string};
type EventProof={ordinary?:boolean;doc?:{sha256:string};proofDigest?:string;nativeId:string;connectionId:string;provider:string;replyId:string;requestId:string;complete:boolean};
type Frozen={enquiryItemId:string;lineNo:number;description:string;quantity:number;unit:string;toSource:number;fromStock:number;supplierIds:string[]};
type Policy={enabled?:boolean;processor?:string;allowCommercialData?:boolean;allowProcurementText?:boolean;allowFirmCommercialEvidence?:boolean;procurementMailbox?:string;receivingLocation?:string;permittedSupplierPaymentTerms?:string[]};
type OfferRow={id:string;organizationId:string;enquiryId:string;enquiryItemId:string;threadId:string;supplierId:string;sourceReplyId:string|null;status:string;evidenceJson:string;eligible:boolean;matchStatus:string;unitPrice:unknown;currency:string|null;priceBasis:string;quantityAvailable:number|null;moq:number|null;packSize:number|null;leadTimeDays:number|null;freightPerShipment:unknown;validityDate:Date|null;paymentTerms:string|null};
export async function partnerAuthorityState(tx:FirmClient & Pick<Prisma.TransactionClient,"sourcingOfferVersion">,v:OfferRow):Promise<"OTHER"|"VERIFIED"|"BLOCKED">{
 const a=parseJson<{partner?:{eventId?:string;digest?:string;catalogueDigest?:string;sourceId?:string;quoteNumber?:string;revision?:number}}>(v.evidenceJson,{}).partner;
 if(!a)return "OTHER";
 if(!a.eventId||v.status!=="VALID"||!v.eligible||v.matchStatus!=="EXACT"||!v.sourceReplyId||v.unitPrice==null||!v.currency)return "BLOCKED";
 const latest=await tx.sourcingOfferVersion.findFirst({where:{organizationId:v.organizationId,threadId:v.threadId,enquiryItemId:v.enquiryItemId},orderBy:{version:"desc"},select:{id:true}});
 if(latest?.id!==v.id)return "BLOCKED";
 const snap=await verifiedPartnerOffer(tx,{org:v.organizationId,enquiryId:v.enquiryId,threadId:v.threadId,itemId:v.enquiryItemId,replyId:v.sourceReplyId,eventId:a.eventId,price:String(v.unitPrice),currency:v.currency});
 if(!snap||snap.sourceId!==a.sourceId||snap.proofDigest!==a.digest||snap.catalogueDigest!==a.catalogueDigest||snap.quoteNumber!==a.quoteNumber||snap.revision!==a.revision||!v.validityDate||snap.validUntil.valueOf()!==v.validityDate.valueOf()||v.paymentTerms!==snap.paymentTerms||v.priceBasis!=="DELIVERED"||String(v.freightPerShipment)!=="0"||v.quantityAvailable!==snap.offer.available||v.moq!==snap.offer.moq||v.packSize!==snap.offer.pack||v.leadTimeDays!==snap.offer.leadDays)return "BLOCKED";
 return "VERIFIED";
}
export async function verifiedPartnerOffer(tx:FirmClient,k:Keys){
 const {org,enquiryId,threadId,itemId,replyId,eventId}=k;if(await requireTenantId()!==org)return null;
 const policy=parseJson<Policy|null>((await tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}}))?.value??null,null);
 if(!policy?.enabled||policy.processor!=="OPENAI_RESPONSES"||!policy.allowProcurementText||!policy.allowCommercialData||!policy.allowFirmCommercialEvidence||!policy.procurementMailbox)return null;
 const ev=await tx.sourcingMessage.findFirst({where:{id:eventId,organizationId:org,enquiryId,threadId,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED",mailboxRole:"PROCUREMENT"}});
 const d=parseJson<EventProof|null>(ev?.decisionJson??null,null);
 if(!ev?.receivedAt||!d?.complete||!d.proofDigest||d.replyId!==replyId||ev.senderAddress?.toLowerCase()!==policy.procurementMailbox.toLowerCase())return null;
 const key="procurement.partner.reply.v1:"+eventId,seller=ev.recipient.toLowerCase(),evidence=await tx.appSetting.findFirst({where:{organizationId:org,key}});
 if(!evidence||bodySha(evidence.value)!==d.proofDigest)return null;
 let quote:QuoteClaim|null=null;
 if(d.ordinary){const w=parseJson<{kind?:string;domain?:string;rawDigest?:string;attachmentDigest?:string|null;claim?:unknown}>(evidence.value,{}),q=sellerQuote.safeParse(w.claim);
  if(w.kind!=="ORDINARY_DOMAIN_MAIL_V1"||!q.success||w.rawDigest!==q.data.jti||w.attachmentDigest!==(d.doc?.sha256??null)||q.data.aud!=="argus-procurement:"+org||q.data.exp*1000<=Date.now()||q.data.iat!==Math.floor(ev.receivedAt.valueOf()/1000))return null;
  const t=await tx.supplierThread.findFirst({where:{organizationId:org,id:threadId,enquiryId},select:{supplierId:true}});if(!t||!w.domain||(await import("./ordinaryMail")).ordinaryContact(policy,t.supplierId,seller,ev.receivedAt)?.domain!==w.domain)return null;
  quote=q.data;
 }else quote=verifyCompanyEvidence(evidence.value,"SUPPLIER_QUOTE",org,seller,ev.receivedAt);
 if(!quote||quote.bodySha256!==bodySha(ev.body)||quote.sellerAddress.toLowerCase()!==seller||!policy.permittedSupplierPaymentTerms?.includes(quote.paymentTerms))return null;
 const [box,thread,source,request,enq,item,buyerMail]=await Promise.all([
  tx.mailboxConnection.findFirst({where:{id:d.connectionId,organizationId:org,status:"CONNECTED",role:"PROCUREMENT",provider:d.provider,address:{equals:policy.procurementMailbox,mode:"insensitive"}}}),
  tx.supplierThread.findFirst({where:{id:threadId,organizationId:org,enquiryId,supplierEmail:{equals:seller,mode:"insensitive"}}}),
  tx.supplierEmailReply.findFirst({where:{id:replyId,organizationId:org,provider:d.provider,fromAddress:{equals:seller,mode:"insensitive"},mailboxRole:"PROCUREMENT",mailboxAddress:{equals:policy.procurementMailbox,mode:"insensitive"},receivedAt:ev.receivedAt}}),
  tx.sourcingMessage.findFirst({where:{id:d.requestId,organizationId:org,enquiryId,threadId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:"SENT",sentAt:{lt:ev.receivedAt},recipient:{equals:seller,mode:"insensitive"},mailboxRole:"PROCUREMENT",senderAddress:{equals:policy.procurementMailbox,mode:"insensitive"}}}),
  tx.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null},select:{publicRef:true,customerEmail:true,contactId:true,deliveryLocation:true,deliveryDate:true,currency:true,organization:{select:{defaultCurrency:true}}}}),
  tx.enquiryItem.findFirst({where:{id:itemId,enquiryId,organizationId:org,retiredAt:null},select:{id:true,lineNo:true,description:true,quantity:true,unit:true,sourceKey:true}}),
  tx.message.findFirst({where:{enquiryId,organizationId:org,channel:"EMAIL",direction:"INBOUND"},select:{id:true,fromAddress:true}})]);
 if(!box||!enq?.customerEmail||!enq.contactId||!buyerMail||!item?.sourceKey?.startsWith("responses:"+buyerMail.id+":")||!thread||!source||source.supplierId!==thread.supplierId||!request?.sentAt||!request.outboundMessageId||!request.providerMessageId||quote.rfqRef!==enq.publicRef||quote.threadRef!==thread.correlationToken||quote.iat<Math.floor(request.sentAt.valueOf()/1000))return null;
 const buyer=enq.customerEmail.trim().toLowerCase();if(parseEmailAddress(buyerMail.fromAddress)?.toLowerCase()!==buyer||!await tx.contact.findFirst({where:{id:enq.contactId,organizationId:org,kind:"CUSTOMER",email:buyer}}))return null;
 if(quote.destination!==(enq.deliveryLocation?.trim()||policy.receivingLocation?.trim()))return null;
 const sent=await tx.outboundMessage.findFirst({where:{id:request.outboundMessageId,organizationId:org,status:"SENT",kind:"SUPPLIER_RFQ",operationKey:request.operationKey,providerMessageId:request.providerMessageId,recipient:{equals:seller,mode:"insensitive"}}});
 const supplier=await tx.supplier.findFirst({where:{id:thread.supplierId,organizationId:org,status:"ACTIVE",identityStatus:"VERIFIED",doNotContact:false,bouncedAt:null,email:{equals:seller,mode:"insensitive"}}});
 if(!sent||!supplier)return null;
 const signed=await currentBuyerCatalogue(tx,org,buyer,request.sentAt);if(!signed)return null;
 const unit=procurementUnit(item.unit??""),frozen=parseJson<{rfqLineSnapshot?:Frozen[]}>(request.decisionJson,{}).rfqLineSnapshot;
 const match=frozen?.filter(x=>x.enquiryItemId===item.id);
 if(!unit||match?.length!==1||!match[0].supplierIds?.includes(supplier.id)||match[0].lineNo!==item.lineNo||match[0].description!==item.description||match[0].quantity!==item.quantity||procurementUnit(match[0].unit)!==unit)return null;
 const row=(await tx.supplierThreadLine.findFirst({where:{organizationId:org,threadId,enquiryItemId:item.id,lineNo:item.lineNo,state:{not:"REMOVED"}}}));
 const defs=signed.claim.lines.filter(x=>x.wording===item.description&&procurementUnit(x.unit)===unit);
 const offers=quote.lines.filter(x=>x.lineNo===item.lineNo);
 if(!row||row.requestedQty!==match[0].toSource||procurementUnit(row.unit)!==unit||defs.length!==1||offers.length!==1)return null;
 const rule=defs[0],offer=offers[0],binding=rule.suppliers.filter(s=>s.supplierId===supplier.id);
 if(binding.length!==1||binding[0].sellerSku!==offer.sellerSku||rule.canonicalDescription!==offer.canonicalDescription||offer.wording!==item.description||procurementUnit(offer.unit)!==unit||offer.quantity!==row.requestedQty||offer.available<row.requestedQty||offer.moq>row.requestedQty||row.requestedQty%offer.pack!==0||k.currency!==offer.currency||offer.currency!==(enq.currency||enq.organization.defaultCurrency)||!new Prisma.Decimal(offer.unitPrice).equals(k.price)||new Prisma.Decimal(offer.unitPrice).lte(0))return null;
 if(enq.deliveryDate&&ev.receivedAt.getTime()+offer.leadDays*86400000>enq.deliveryDate.getTime()+86399999)return null;
 const product=await tx.product.findFirst({where:{organizationId:org,sku:rule.productSku},select:{id:true,unit:true}});
 if(!product||procurementUnit(product.unit)!==unit||await tx.supplierProduct.count({where:{organizationId:org,supplierId:supplier.id,productId:product.id,sku:binding[0].sellerSku}})!==1)return null;
 const stock=await tx.inventoryStock.findMany({where:{organizationId:org,productId:product.id},select:{quantityOnHand:true,quantityReserved:true,lastUpdatedAt:true}}),now=new Date();
 if(!stock.length||stock.some(r=>isStockStale(r.lastUpdatedAt,now)||r.lastUpdatedAt>now||!Number.isFinite(r.quantityOnHand)||!Number.isFinite(r.quantityReserved)||r.quantityReserved<0)||Math.min(match[0].quantity,stock.reduce((sum,r)=>sum+availableQuantity(r.quantityOnHand,r.quantityReserved),0))!==match[0].fromStock)return null;
 return {offer,tax:quote.tax,leadBasis:quote.leadBasis,validUntil:new Date(quote.exp*1000),paymentTerms:quote.paymentTerms,destination:quote.destination,revision:quote.revision,quoteNumber:quote.quoteNumber,sourceId:quote.jti,proofDigest:d.proofDigest,catalogueDigest:signed.digest,productId:product.id};
}
