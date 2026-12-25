import {procurementRequestSourceVersion} from "./requestSourceVersion";
import {isStockStale,availableQuantity} from "../inventory/matching";
import {Prisma} from "@prisma/client";
import {requireTenantId} from "../tenant";
import {parseEmailAddress} from "../intake/identity";
import {procurementUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import {verifyCompanyEvidence,bodySha,ordinarySellerQuote,type OrdinaryQuoteClaim} from "./firmEvidenceWire";
import {buyerCatalogueState} from "./buyerCatalogue";
import {scopeRetainedCustomerEmail,type StoredHtmlReplyScope} from "../email/inboundBody";
import {hasRecordedEmailAuthenticationFailure} from "../workflow/unknownSenderImageHold";
export type FirmClient=Pick<Prisma.TransactionClient,"appSetting"|"supplierEmailReply"|"sourcingMessage"|"supplierThread"|"supplierThreadLine"|"mailboxConnection"|"supplier"|"outboundMessage"|"enquiry"|"message"|"contact"|"enquiryItem"|"product"|"supplierProduct"|"inventoryStock">;
type Keys={org:string;enquiryId:string;threadId:string;itemId:string;replyId:string;eventId:string;price:string;currency:string};
type EventProof={ordinary?:boolean;doc?:{sha256:string};proofDigest?:string;nativeId:string;connectionId:string;provider:string;replyId:string;requestId:string;complete:boolean};
type Frozen={enquiryItemId:string;lineNo:number;description:string;quantity:number;unit:string;toSource:number;fromStock:number;supplierIds:string[]};
type Policy={enabled?:boolean;processor?:string;allowCommercialData?:boolean;allowProcurementText?:boolean;allowFirmCommercialEvidence?:boolean;procurementMailbox?:string;mailbox?:string;allowSalesText?:boolean;receivingLocation?:string;permittedSupplierPaymentTerms?:string[]};
type OfferRow={id:string;organizationId:string;enquiryId:string;enquiryItemId:string;threadId:string;supplierId:string;sourceReplyId:string|null;status:string;evidenceJson:string;eligible:boolean;matchStatus:string;unitPrice:unknown;currency:string|null;priceBasis:string;quantityAvailable:number|null;moq:number|null;packSize:number|null;leadTimeDays:number|null;freightPerShipment:unknown;validityDate:Date|null;paymentTerms:string|null};
export async function partnerAuthorityState(tx:FirmClient & Pick<Prisma.TransactionClient,"sourcingOfferVersion">,v:OfferRow):Promise<"OTHER"|"VERIFIED"|"BLOCKED">{
 const a=parseJson<{partner?:{eventId?:string;digest?:string;catalogueDigest?:string;sourceId?:string;quoteNumber?:string;revision?:number}}>(v.evidenceJson,{}).partner;
 if(!a)return "OTHER";
 if(!a.eventId||v.status!=="VALID"||!v.eligible||v.matchStatus!=="EXACT"||!v.sourceReplyId||v.unitPrice==null||!v.currency)return "BLOCKED";
 const latest=await tx.sourcingOfferVersion.findFirst({where:{organizationId:v.organizationId,threadId:v.threadId,enquiryItemId:v.enquiryItemId},orderBy:{version:"desc"},select:{id:true}});
 if(latest?.id!==v.id)return "BLOCKED";
 const snap=await verifiedPartnerOffer(tx,{org:v.organizationId,enquiryId:v.enquiryId,threadId:v.threadId,itemId:v.enquiryItemId,replyId:v.sourceReplyId,eventId:a.eventId,price:String(v.unitPrice),currency:v.currency});
 if(!snap||snap.sourceId!==a.sourceId||snap.proofDigest!==a.digest||snap.catalogueDigest!==a.catalogueDigest||snap.quoteNumber!==a.quoteNumber||snap.revision!==a.revision||!v.validityDate||snap.validUntil.valueOf()!==v.validityDate.valueOf()||v.paymentTerms!==snap.paymentTerms||v.priceBasis!==(snap.shipmentCharge?"EX_WORKS":"DELIVERED")||String(v.freightPerShipment)!==String(snap.shipmentCharge?new Prisma.Decimal(snap.shipmentCharge.amount):0)||!freightEvidenceMatches(v.evidenceJson,snap.freightEvidence)||snap.shipmentCharge&&(snap.shipmentCharge.supplierId!==v.supplierId||JSON.stringify(parseJson<{shipmentCharge?:unknown}>(v.evidenceJson,{}).shipmentCharge)!==JSON.stringify(snap.shipmentCharge))||v.quantityAvailable!==snap.offer.available||v.moq!==snap.offer.moq||v.packSize!==snap.offer.pack||v.leadTimeDays!==snap.offer.leadDays)return "BLOCKED";
 return "VERIFIED";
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
// A narrowly bounded native identity alternative for ordinary authenticated supplier replies.
// It never creates a product or supplier mapping and cannot authorize an unregistered SKU.
async function ordinaryNativeAuthority(tx:FirmClient,a:{org:string;enquiryId:string;itemId:string;buyerSourceId:string;buyer:string;customerContactId:string;terms:NativeTerms;policy:Policy;supplierId:string;sender:string;verifiedAt:Date|null;supplierIsDemo:boolean;sentAt:Date;wording:string;unit:string;frozen:Frozen;expectedSourceVersion:string;expectedSellerSku?:string}){
 const {org,enquiryId,itemId,buyerSourceId,policy,unit,frozen,sentAt}=a;
 const pin=(await import("./ordinaryMail")).ordinaryContact(policy,a.supplierId,a.sender,sentAt);
 const age=(d:Date|null)=>d instanceof Date&&Number.isFinite(d.valueOf())&&d<=sentAt&&sentAt.valueOf()-d.valueOf()<=30*86400000;
 if(!pin||a.supplierIsDemo||!age(a.verifiedAt)||!policy.allowSalesText||!policy.mailbox)return null;
 const [m,i]=await Promise.all([
  tx.message.findFirst({where:{organizationId:org,enquiryId,id:buyerSourceId,direction:"INBOUND",channel:"EMAIL"},select:{id:true,body:true,bodyHash:true,subject:true,rawMeta:true,bodyTablesJson:true,fromAddress:true,bodyRetained:true,skipReason:true,receivedAt:true,attachments:{select:{id:true,sha256:true,sizeBytes:true},orderBy:{id:"asc"}}}}),
  tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:itemId,retiredAt:null},select:{id:true,description:true,quantity:true,unit:true,sourceKey:true,sourceRef:true,rawText:true,extractedJson:true,matchedStockJson:true,matchedProductId:true,stockMatchStatus:true,inventoryCheckedAt:true,stockIsStale:true,quantityFromStock:true,quantityToSource:true}})
 ]);
 if(!m?.bodyRetained||!m.body||m.skipReason||m.attachments.length!==0||m.receivedAt>sentAt||bodySha(m.body)!==m.bodyHash||parseEmailAddress(m.fromAddress??"")?.toLowerCase()!==a.buyer||!i||i.description!==a.wording||i.quantity!==frozen.quantity||procurementUnit(i.unit??"")!==unit)return null;
 const meta=parseJson<{nativeSalesOrigin?:{connectionId:string;address:string;provider:string};excludedCategory?:unknown;emailHeaders?:Record<string,string>;attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;bodyTruncated?:boolean;htmlReplyScope?:StoredHtmlReplyScope}|null>(m.rawMeta,null);
 const origin=meta?.nativeSalesOrigin;
 if(!meta||meta.excludedCategory||meta.attachmentFetchIncomplete||meta.authoredInlineAttachmentAmbiguous||meta.bodyTruncated||hasRecordedEmailAuthenticationFailure(meta.emailHeaders)||Object.entries(meta.emailHeaders??{}).some(([k,v])=>/^list-unsubscribe/i.test(k)||(/^auto-submitted$/i.test(k)&&v.trim().toLowerCase()!=="no"))||!origin||typeof origin.address!=="string"||typeof origin.connectionId!=="string"||!["GMAIL","MICROSOFT365"].includes(origin.provider)||origin.address.toLowerCase()!==policy.mailbox.toLowerCase()||!await tx.mailboxConnection.findFirst({where:{organizationId:org,id:origin.connectionId,role:"SALES",status:"CONNECTED",provider:origin.provider,address:{equals:origin.address,mode:"insensitive"}},select:{id:true}}))return null;
 const authored=scopeRetainedCustomerEmail(m.body,m.subject,meta.htmlReplyScope);
 if(authored.ambiguousHtml||authored.hasHistoricalBody)return null;
 const sv=procurementRequestSourceVersion(m);
 const e=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string;sourceLine?:number;level?:string;descriptionEvidence?:string;quantityText?:string;unitText?:string}>(i.extractedJson,{});
 const c=parseJson<{engine?:string;sourceVersion?:string;coverage?:{id?:string;status?:string;basis?:string;match?:string;productId?:string;fromStock?:number;toSource?:number;checkedAt?:string}}>(i.matchedStockJson,{}),cov=c.coverage;
 const ln=e.sourceLine,raw=typeof ln==="number"&&Number.isInteger(ln)&&ln>0?authored.body.split(/\r?\n/)[ln-1]:null;
 if(sv!==a.expectedSourceVersion||e.engine!=="RESPONSES"||e.sourceId!==m.id||e.sourceVersion!==sv||e.level!=="CURRENT_LINE_LITERAL"||e.descriptionEvidence!==i.description||!raw||raw!==i.rawText||i.sourceKey!=="responses:"+m.id+":"+ln||i.sourceRef!=="message:"+m.id+"#L"+ln||typeof e.quantityText!=="string"||!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(e.quantityText)||Number(e.quantityText.replace(/,/g,""))!==i.quantity||procurementUnit(e.unitText??"")!==unit)return null;
 // Recheck the independent current physical buyer line, not a model's stored label.
 const esc=(v:string)=>v.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
 const normal=(v:string)=>v.trim().replace(/\s+/g," ");
 const wording=esc(normal(i.description)),amount=esc(e.quantityText)+"\\s*"+esc(e.unitText!);
 const prefix="(?:\\d{1,4}[.)]\\s*(?=[^0-9])|-\\s+)?",sep="(?:\\s*[-:|;\\u2013\\u2014]\\s*|\\s+)";
 if(!new RegExp("^"+prefix+"(?:"+wording+sep+amount+"|"+amount+sep+wording+")[.;]?$","u").test(normal(raw)))return null;
 const checked=Date.parse(cov?.checkedAt??"");
 if(c.engine!=="RESPONSES"||c.sourceVersion!==sv||cov?.id!==i.id||cov.basis!=="PHYSICAL_MATCH"||cov.match!=="EXACT"||!cov.productId||i.matchedProductId!==cov.productId||i.stockMatchStatus!=="EXACT"||i.stockIsStale||!i.inventoryCheckedAt||i.inventoryCheckedAt.valueOf()!==checked||!Number.isFinite(checked)||checked<m.receivedAt.valueOf()||checked>sentAt.valueOf()||sentAt.valueOf()-checked>=15*60000||!["CONFIRMED_SHORT","CONFIRMED_PARTIAL"].includes(cov.status??"")||cov.fromStock!==frozen.fromStock||cov.toSource!==frozen.toSource||i.quantityFromStock!==frozen.fromStock||i.quantityToSource!==frozen.toSource)return null;
 const products=await tx.product.findMany({where:{organizationId:org,name:{equals:i.description,mode:"insensitive"}},select:{id:true,sku:true,name:true,unit:true,category:true,brand:true,material:true,grade:true,size:true,pressureRating:true,schedule:true,standard:true,specs:true,fastenerSpecJson:true,industrialSpecJson:true,isDemo:true,createdAt:true,updatedAt:true},take:2});
 const p=products[0];
 if(products.length!==1||!p||p.id!==cov.productId||p.isDemo||!p.sku||p.name!==i.description||procurementUnit(p.unit)!==unit||p.createdAt>sentAt||p.updatedAt>sentAt||await tx.enquiryItem.count({where:{organizationId:org,enquiryId,retiredAt:null,matchedProductId:p.id}})!==1)return null;
 const relationSelect={id:true,productId:true,sku:true,title:true,description:true,specs:true,isDemo:true,lastSeenAt:true,sourceUrl:true} as const;
 const prebound=await tx.supplierProduct.findMany({where:{organizationId:org,supplierId:a.supplierId,productId:p.id,sku:{not:null}},select:relationSelect,take:2});
 if(prebound.length!==1||!prebound[0]?.sku||!/^[a-z0-9][a-z0-9._/-]{1,80}$/i.test(prebound[0].sku))return null;
 const sellerSku=prebound[0].sku;
 if(a.expectedSellerSku!==undefined&&a.expectedSellerSku!==sellerSku)return null;
 const relations=await tx.supplierProduct.findMany({where:{organizationId:org,supplierId:a.supplierId,sku:{equals:sellerSku,mode:"insensitive"}},select:relationSelect,take:2});
 const rel=relations[0];
 if(relations.length!==1||!rel||rel.id!==prebound[0].id||rel.isDemo||rel.productId!==p.id||rel.sku!==sellerSku||!age(rel.lastSeenAt))return null;
 // Existing downstream catalogueDigest binding revalidates this authority at every approval.
 const digest="ordinary-native-v1:"+bodySha(JSON.stringify([org,enquiryId,itemId,a.buyer,a.customerContactId,m.fromAddress,m.receivedAt.toISOString(),a.terms,sv,raw,ln,i.description,i.quantity,unit,checked,p,rel,pin,a.verifiedAt?.toISOString(),sentAt.toISOString(),[frozen.enquiryItemId,frozen.lineNo,frozen.description,frozen.quantity,frozen.unit,frozen.fromStock,frozen.toSource,[...frozen.supplierIds].sort()]]));
 return {productId:p.id,digest,sellerSku,sourceVersion:sv};
}
type OrdinaryBuyerBinding={lineId:string;boundAt:string;sourceVersion:string;sellerSku:string;digest:string};
// Capture positive authority only during the native RFQ freeze transaction. Existing
// RFQs or legacy outreach cannot acquire a binding retroactively on receipt of a quote.
export async function captureOrdinaryBuyerBindings(tx:FirmClient,a:{org:string;enquiryId:string;supplierId:string;sender:string;sourceVersion:string;lines:Frozen[];boundAt:Date}):Promise<OrdinaryBuyerBinding[]>{
 const {org,enquiryId,supplierId,sender,sourceVersion,boundAt}=a;
 if(await requireTenantId()!==org||!Number.isFinite(boundAt.valueOf())||boundAt>new Date()||!/^[a-f0-9]{64}$/.test(sourceVersion))return [];
 const [enq,supplier,p]=await Promise.all([
  tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId,archivedAt:null},select:{customerEmail:true,contactId:true,deliveryLocation:true,deliveryDate:true,currency:true,organization:{select:{defaultCurrency:true}}}}),
  tx.supplier.findFirst({where:{organizationId:org,id:supplierId,status:"ACTIVE",identityStatus:"VERIFIED",doNotContact:false,bouncedAt:null,email:{equals:sender,mode:"insensitive"}}}),
  tx.appSetting.findFirst({where:{organizationId:org,key:"procurement.agent.v1"}})
 ]);
 const policy=parseJson<Policy|null>(p?.value??null,null),buyer=enq?.customerEmail?.trim().toLowerCase();
 if(!buyer||!enq?.contactId||!supplier||!policy?.enabled||policy.processor!=="OPENAI_RESPONSES"||!policy.allowCommercialData||!policy.allowFirmCommercialEvidence||!policy.allowProcurementText||!await tx.contact.findFirst({where:{organizationId:org,id:enq.contactId,kind:"CUSTOMER",email:buyer}}))return [];
 const terms=nativeTerms(enq,policy);if(!terms)return [];
 const signed=await buyerCatalogueState(tx,org,buyer,boundAt);
 if(signed.kind!=="ABSENT")return []; // Registered catalogue has precedence, even if invalid.
 const bindings:OrdinaryBuyerBinding[]=[];
 for(const line of a.lines){
  if(!line.supplierIds.includes(supplierId)||line.toSource<=0)continue;
  const row=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:line.enquiryItemId,retiredAt:null},select:{sourceKey:true}});
  const unit=procurementUnit(line.unit),source=/^responses:([^:]+):\d+$/.exec(row?.sourceKey??"");
  if(!unit||!source)continue;
  const authority=await ordinaryNativeAuthority(tx,{org,enquiryId,itemId:line.enquiryItemId,buyerSourceId:source[1],buyer,customerContactId:enq.contactId,terms,policy,supplierId,sender,verifiedAt:supplier.lastVerifiedAt,supplierIsDemo:supplier.isDemo,sentAt:boundAt,wording:line.description,unit,frozen:line,expectedSourceVersion:sourceVersion});
  if(authority)bindings.push({lineId:line.enquiryItemId,boundAt:boundAt.toISOString(),sourceVersion,sellerSku:authority.sellerSku,digest:authority.digest});
 }
 return bindings;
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
 let quote:OrdinaryQuoteClaim|null=null;
 if(d.ordinary){const w=parseJson<{kind?:string;domain?:string;rawDigest?:string;attachmentDigest?:string|null;claim?:unknown}>(evidence.value,{}),q=ordinarySellerQuote.safeParse(w.claim);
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
 const signed=await buyerCatalogueState(tx,org,buyer,request.sentAt);if(signed.kind==="INVALID"||(signed.kind==="ABSENT"&&!d.ordinary))return null;
 const unit=procurementUnit(item.unit??""),frozen=parseJson<{rfqLineSnapshot?:Frozen[]}>(request.decisionJson,{}).rfqLineSnapshot;
 const match=frozen?.filter(x=>x.enquiryItemId===item.id);
 if(!unit||match?.length!==1||!match[0].supplierIds?.includes(supplier.id)||match[0].lineNo!==item.lineNo||match[0].description!==item.description||match[0].quantity!==item.quantity||procurementUnit(match[0].unit)!==unit)return null;
 const row=(await tx.supplierThreadLine.findFirst({where:{organizationId:org,threadId,enquiryItemId:item.id,lineNo:item.lineNo,state:{not:"REMOVED"}}}));
 const offers=quote.lines.filter(x=>x.lineNo===item.lineNo);
 if(!row||row.requestedQty!==match[0].toSource||procurementUnit(row.unit)!==unit||offers.length!==1)return null;
 const offer=offers[0];
 if(offer.wording!==item.description||procurementUnit(offer.unit)!==unit||offer.quantity!==row.requestedQty||offer.available<row.requestedQty||offer.moq>row.requestedQty||row.requestedQty%offer.pack!==0||k.currency!==offer.currency||offer.currency!==(enq.currency||enq.organization.defaultCurrency)||!new Prisma.Decimal(offer.unitPrice).equals(k.price)||new Prisma.Decimal(offer.unitPrice).lte(0))return null;
 if(enq.deliveryDate&&ev.receivedAt.getTime()+offer.leadDays*86400000>enq.deliveryDate.getTime()+86399999)return null;
 let productId:string,catalogueDigest:string;
 if(signed.kind==="VERIFIED"){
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
  if(matches.length!==1||!b||!Number.isFinite(boundAt.valueOf())||boundAt>request.createdAt||request.createdAt>request.sentAt||b.sellerSku!==offer.sellerSku||offer.canonicalDescription!==item.description||!(await import("./ordinaryMail")).ordinaryContact(policy,supplier.id,seller,request.sentAt))return null;
  const terms=nativeTerms(enq,policy);if(!terms)return null;
  const authority=await ordinaryNativeAuthority(tx,{org,enquiryId,itemId,buyerSourceId:buyerMail.id,buyer,customerContactId:enq.contactId,terms,policy,supplierId:supplier.id,sender:seller,verifiedAt:supplier.lastVerifiedAt,supplierIsDemo:supplier.isDemo,sentAt:boundAt,wording:item.description,unit,frozen:match[0],expectedSourceVersion:b.sourceVersion,expectedSellerSku:b.sellerSku});
  if(!authority||authority.digest!==b.digest)return null;
  productId=authority.productId;catalogueDigest=authority.digest;
 }
 const stock=await tx.inventoryStock.findMany({where:{organizationId:org,productId},select:{quantityOnHand:true,quantityReserved:true,lastUpdatedAt:true}}),now=new Date();
 if(!stock.length||stock.some(r=>isStockStale(r.lastUpdatedAt,now)||r.lastUpdatedAt>now||!Number.isFinite(r.quantityOnHand)||!Number.isFinite(r.quantityReserved)||r.quantityReserved<0)||Math.min(match[0].quantity,stock.reduce((sum,r)=>sum+availableQuantity(r.quantityOnHand,r.quantityReserved),0))!==match[0].fromStock)return null;
 const freightEvidence=quote.version===2?(await import("./ordinaryMail")).ordinaryExwFreightEvidence(quote):null;
 if(quote.version===2&&(!d.ordinary||!freightEvidence||offer.currency!=="AED"||quote.lines.some(l=>l.currency!=="AED")))return null;
 const shipmentCharge=quote.version===2?{kind:"SUPPLIER_PAYABLE_SHIPMENT" as const,amount:quote.freightTerms.amount,currency:quote.freightTerms.currency,quoteScope:bodySha(JSON.stringify([org,enquiryId,threadId,replyId,eventId,quote.quoteNumber,quote.revision,quote.destination,quote.lines,quote.freightTerms])),proofDigest:d.proofDigest,supplierId:supplier.id,supplierAddress:seller}:undefined;
 return {offer,tax:quote.tax,leadBasis:quote.leadBasis,validUntil:new Date(quote.exp*1000),paymentTerms:quote.paymentTerms,destination:quote.destination,revision:quote.revision,quoteNumber:quote.quoteNumber,sourceId:quote.jti,proofDigest:d.proofDigest,catalogueDigest,productId,freightEvidence,shipmentCharge,deliveryBasis:shipmentCharge?"EXW_SUPPLIER_FREIGHT" as const:"DELIVERED" as const};
}
