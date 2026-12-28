import {afterEach,describe,expect,it,vi} from "vitest";
import {generateKeyPairSync,sign} from "node:crypto";
import {bodySha} from "../src/lib/procurement/firmEvidenceWire";
import {procurementRequestSourceVersion} from "../src/lib/procurement/requestSourceVersion";
import {captureOrdinaryBuyerBindings,preserveLegacyOrdinaryIssueStockProof,partnerAuthorityState,verifiedPartnerOffer,type FirmClient} from "../src/lib/procurement/signedOfferAuthority";

vi.mock("../src/lib/tenant",()=>({requireTenantId:async()=>"ws-a"}));
vi.mock("../src/lib/db",()=>({db:{}}));
vi.mock("../src/lib/procurement/responsesAgent",()=>({caseRequestSource:async(tx:FirmClient)=>{const m=await tx.message.findFirst({where:{id:"m1"},include:{attachments:true}});return m&&m.body!==null&&bodySha(m.body)===m.bodyHash?{data:{sourceId:m.id,sourceVersion:procurementRequestSourceVersion(m)},version:procurementRequestSourceVersion(m)}:{data:null};}}));
vi.mock("../src/lib/unattended/planning",()=>({nativeFreezeReceiptKey:(id:string)=>"fixture-freeze:"+id,nativeFrozenDraftProof:async(tx:FirmClient)=>bodySha((await tx.sourcingMessage.findFirst({where:{kind:"RFQ_INITIAL"}}))!.decisionJson)}));
afterEach(()=>vi.unstubAllEnvs());

const org="ws-a",buyer="buyer@buyer.test",seller="sales@supplier.test",sales="sales@argus.test",proc="proc@argus.test",wording="M8 flat washer DIN 125 A zinc-plated steel";
const k={org,enquiryId:"e1",threadId:"t1",itemId:"i1",replyId:"r1",eventId:"v1",price:"2",currency:"AED"};
const enc=(x:unknown)=>Buffer.from(JSON.stringify(x)).toString("base64url");

function fixture(literalWording=wording,fromStock=0){
 const toSource=12-fromStock;
 const wording=literalWording,now=Date.now(),sentAt=new Date(now-60_000),receivedAt=new Date(now-30_000),checkedAt=new Date(now-90_000),old=new Date(now-120_000),earlier=new Date(now-180_000);
 const policy={enabled:true,processor:"OPENAI_RESPONSES",allowCommercialData:true,allowProcurementText:true,allowFirmCommercialEvidence:true,allowSalesText:true,mailbox:sales,procurementMailbox:proc,receivingLocation:"Warehouse A",permittedSupplierPaymentTerms:["NET 30"],ordinaryOfferContacts:[{supplierId:"s1",address:seller,domain:"supplier.test",from:earlier.toISOString(),until:new Date(now+3600_000).toISOString()}]};
 const raw=wording+" - 12 PCS",m={id:"m1",body:"Please quote:\n"+raw,bodyHash:"",bodyTablesJson:null as string|null,subject:"Request for quotation",rawMeta:JSON.stringify({nativeSalesOrigin:{connectionId:"sales-box",address:sales,provider:"GMAIL"}}),fromAddress:buyer,bodyRetained:true,skipReason:null,receivedAt:earlier,attachments:[]};
 m.bodyHash=bodySha(m.body);
 const sv=bodySha(JSON.stringify([m.id,m.bodyHash,bodySha(m.subject),[],bodySha(m.rawMeta)]));
 const frozen={enquiryItemId:"i1",lineNo:2,description:wording,quantity:12,unit:"PCS",toSource,fromStock,supplierIds:["s1"]};
 const item={id:"i1",lineNo:2,description:wording,quantity:12,unit:"pcs",sourceKey:"responses:m1:2",sourceRef:"message:m1#L2",rawText:raw,extractedJson:JSON.stringify({engine:"RESPONSES",sourceId:m.id,sourceVersion:sv,sourceLine:2,level:"CURRENT_LINE_LITERAL",descriptionEvidence:wording,quantityText:"12",unitText:"PCS"}),matchedStockJson:JSON.stringify({engine:"RESPONSES",sourceVersion:sv,coverage:{id:"i1",status:fromStock>0?"CONFIRMED_PARTIAL":"CONFIRMED_SHORT",basis:"PHYSICAL_MATCH",match:"EXACT",productId:"p1",fromStock,toSource,checkedAt:checkedAt.toISOString()}}),matchedProductId:"p1",stockMatchStatus:"EXACT",inventoryCheckedAt:checkedAt,stockIsStale:false,quantityFromStock:fromStock,quantityToSource:toSource};
 const p={id:"p1",sku:"DIN125-M8-ZN",name:wording,unit:"pcs",category:"fasteners",brand:null,material:"steel",grade:null,size:"M8",pressureRating:null,schedule:null,standard:"DIN125 A",specs:"{}",fastenerSpecJson:null,industrialSpecJson:null,isDemo:false,createdAt:earlier,updatedAt:earlier};
 const rel={id:"sp1",productId:"p1",sku:"SELLER-M8",title:wording,description:wording,specs:"{}",isDemo:false,lastSeenAt:old,sourceUrl:null};
 const sp={id:"s1",lastVerifiedAt:old,isDemo:false};
 const enquiry={publicRef:"ENQ1",customerEmail:buyer,contactId:"customer1",deliveryLocation:"Warehouse A",deliveryDate:null as Date|null,currency:"AED",organization:{defaultCurrency:"AED"}};
 const body="Quotation for RFQ",claim={iss:"supplier.test",sub:seller,aud:"argus-procurement:"+org,jti:"raw-id",iat:Math.floor(receivedAt.valueOf()/1000),nbf:Math.floor(receivedAt.valueOf()/1000),exp:Math.floor((now+3600_000)/1000),version:1,sellerAddress:seller,rfqRef:"ENQ1",threadRef:"TOKEN1",quoteNumber:"Q1",revision:1,leadBasis:"CALENDAR_DAYS_FROM_RECEIPT_OF_PO",bodySha256:bodySha(body),destination:"Warehouse A",paymentTerms:"NET 30",freight:"INCLUDED_IN_UNIT_PRICE",duty:"INCLUDED_IN_UNIT_PRICE",tax:"EXPLICITLY_ZERO",completeDeliveredBasis:true,lines:[{lineNo:2,wording,sellerSku:rel.sku,canonicalDescription:wording,unit:"PCS",quantity:toSource,available:12,moq:1,pack:1,unitPrice:"2",currency:"AED",leadDays:2,deviations:"NONE"}]};
 const evidence=()=>JSON.stringify({kind:"ORDINARY_DOMAIN_MAIL_V1",domain:"supplier.test",rawDigest:claim.jti,attachmentDigest:null,claim});
 const event={receivedAt,senderAddress:proc,recipient:seller,body};
 const plan={id:"plan1",planJson:JSON.stringify({synthetic:true}),hash:bodySha(JSON.stringify({synthetic:true}))};let freezeProof:string|null=null;const companion=new Map<string,string>();
 const req={id:"req1",organizationId:org,enquiryId:"e1",threadId:"t1",kind:"RFQ_INITIAL",status:"SENT",recipient:seller,senderAddress:proc,sentAt,createdAt:new Date(now-70_000),outboundMessageId:"out1",providerMessageId:"provider1",operationKey:"rfq-initial:plan1:s1",decisionJson:JSON.stringify({rfqLineSnapshot:[frozen],planHash:plan.hash,responsesOutreachGrant:"recording"})};
 let catalogue:string|null=null,ordinary=true,stock=[{quantityOnHand:fromStock,quantityReserved:0,lastUpdatedAt:old}],products=[p],relations=[rel],duplicate=1;
 const thread={id:"t1",supplierId:"s1",correlationToken:"TOKEN1"};
 const tx={
  auditLog:{findFirst:vi.fn(async()=>null)},
  appSetting:{findFirst:vi.fn(async({where}:{where:{key:string;organizationId:string}})=>where.organizationId!==org?null:where.key==="fixture-freeze:plan1"&&freezeProof?{value:freezeProof}:companion.has(where.key)?{value:companion.get(where.key)}:where.key==="procurement.agent.v1"?{value:JSON.stringify(policy)}:where.key==="procurement.partner.reply.v1:v1"?{value:evidence()}:where.key==="procurement.partner.buyer.v1:"+bodySha(buyer)&&catalogue!==null?{value:catalogue}:null),create:vi.fn(async({data}:{data:{key:string;value:string}})=>{companion.set(data.key,data.value);return data})},
  sourcingMessage:{findFirst:vi.fn(async({where}:{where:{kind:string}})=>where.kind==="PROCUREMENT_AGENT_REPLY"?{...event,decisionJson:JSON.stringify({replyId:"r1",nativeId:"native1",connectionId:"proc-box",provider:"GMAIL",requestId:"req1",complete:true,ordinary,proofDigest:bodySha(evidence())})}:req),findMany:vi.fn(async()=>[req])},
  sourcingOutreachPlan:{findFirst:vi.fn(async()=>plan)},
  supplierThread:{findFirst:vi.fn(async()=>thread)},supplierEmailReply:{findFirst:vi.fn(async()=>({supplierId:"s1"}))},supplierThreadLine:{findFirst:vi.fn(async()=>({requestedQty:toSource,unit:"pcs"}))},
  mailboxConnection:{findFirst:vi.fn(async()=>({id:"box1"}))},enquiry:{findFirst:vi.fn(async()=>enquiry)},
  message:{findFirst:vi.fn(async()=>m)},enquiryItem:{findFirst:vi.fn(async()=>item),count:vi.fn(async()=>duplicate)},contact:{findFirst:vi.fn(async()=>({id:"customer1"}))},
  outboundMessage:{findFirst:vi.fn(async()=>({id:"out1"}))},supplier:{findFirst:vi.fn(async()=>sp)},
  product:{findMany:vi.fn(async()=>products),findFirst:vi.fn(async()=>p)},supplierProduct:{findMany:vi.fn(async()=>relations),count:vi.fn(async()=>1)},
  inventoryStock:{findMany:vi.fn(async()=>stock)},sourcingOfferVersion:{findFirst:vi.fn(async()=>({id:"offer1"}))}
 };
 const client=tx as unknown as FirmClient;
 return {tx,client,policy,m,item,p,rel,sp,claim,req,enquiry,old,earlier,receivedAt,now,stock,companion,seal:()=>{freezeProof=bodySha(req.decisionJson)},verify:()=>verifiedPartnerOffer(client,k),
  freeze:async()=>{const b=await captureOrdinaryBuyerBindings(client,{org,enquiryId:k.enquiryId,supplierId:"s1",sender:seller,sourceVersion:sv,lines:[frozen],boundAt:new Date(now-80_000)});req.decisionJson=JSON.stringify({rfqLineSnapshot:[frozen],ordinaryBuyerBindings:b,planHash:plan.hash,responsesOutreachGrant:"recording"});freezeProof=bodySha(req.decisionJson);return b;},catalogue:(v:string|null)=>{catalogue=v},ordinary:(v:boolean)=>{ordinary=v},products:(v:typeof products)=>{products=v},relations:(v:typeof relations)=>{relations=v},duplicate:(v:number)=>{duplicate=v},stockRows:(v:typeof stock)=>{stock=v}};
}
function signedCatalogue(f:ReturnType<typeof fixture>,conflict=false){
 const key=generateKeyPairSync("ed25519"),sec=Math.floor(f.now/1000),iat=sec-180;
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS",JSON.stringify([{organizationId:org,purpose:"BUYER_CATALOGUE",issuer:"buyer-erp",subject:buyer,kid:"test-buyer-key",publicKey:key.publicKey.export({format:"jwk"}),validFrom:new Date((sec-3600)*1000).toISOString(),validUntil:new Date((sec+3600)*1000).toISOString()}]));
 const c={iss:"buyer-erp",sub:buyer,aud:"argus-procurement:"+org,jti:"catalogue1",iat,nbf:iat,exp:sec+3600,version:1,lines:[{wording,unit:"PCS",productSku:f.p.sku,canonicalDescription:conflict?"Competing product":wording,suppliers:[{supplierId:"s1",sellerSku:f.rel.sku}]}]};
 const h=enc({alg:"EdDSA",typ:"argus-buyer-catalogue+jwt",kid:"test-buyer-key"}),p=enc(c),proof=h+"."+p+"."+sign(null,Buffer.from(h+"."+p),key.privateKey).toString("base64url");
 f.catalogue(JSON.stringify({proof,receivedAt:f.earlier.toISOString(),issued:iat,importer:"owner"}));
 return proof;
}
describe("ordinary native exact buyer catalogue authority",()=>{
 it("accepts the independently bound product and produces stable downstream revalidation without a registered buyer signature",async()=>{
  const f=fixture();vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","");
  expect(await f.freeze()).toHaveLength(1);const a=await f.verify();expect(a?.productId).toBe("p1");expect(a?.catalogueDigest).toMatch(/^ordinary-native-v1:[a-f0-9]{64}$/);expect((await f.verify())?.catalogueDigest).toBe(a?.catalogueDigest);
  expect(f.tx.product.findMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({organizationId:org})}));
  expect(f.tx.supplierProduct.findMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({organizationId:org,supplierId:"s1",sku:{equals:"SELLER-M8",mode:"insensitive"}})}));
  const v={id:"offer1",organizationId:org,enquiryId:k.enquiryId,enquiryItemId:k.itemId,threadId:k.threadId,supplierId:"s1",sourceReplyId:k.replyId,status:"VALID",evidenceJson:JSON.stringify({partner:{eventId:k.eventId,digest:a!.proofDigest,catalogueDigest:a!.catalogueDigest,sourceId:a!.sourceId,revision:a!.revision,quoteNumber:a!.quoteNumber}}),eligible:true,matchStatus:"EXACT",unitPrice:"2",currency:"AED",priceBasis:"DELIVERED",quantityAvailable:12,moq:1,packSize:1,leadTimeDays:2,freightPerShipment:0,validityDate:a!.validUntil,paymentTerms:a!.paymentTerms};
  const c=f.tx as unknown as Parameters<typeof partnerAuthorityState>[0];expect(await partnerAuthorityState(c,v)).toBe("VERIFIED");
  f.rel.description="Changed registered evidence";expect(await partnerAuthorityState(c,v)).toBe("BLOCKED");
 });
 it("uses the existing valid signed buyer authority and never falls back to a conflicting or revoked signed catalogue",async()=>{
  const f=fixture(),j=signedCatalogue(f);expect((await f.verify())?.catalogueDigest).toBe(bodySha(j));expect(f.tx.product.findMany).not.toHaveBeenCalled();
  vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","[]");expect(await f.verify()).toBeNull();
  const g=fixture();signedCatalogue(g,true);expect(await g.verify()).toBeNull();expect(g.tx.product.findMany).not.toHaveBeenCalled();
 });
 it("holds a changed currency even when the buyer and revised quote now agree",async()=>{
  const f=fixture();expect(await f.freeze()).toHaveLength(1);
  f.enquiry.currency="USD";f.claim.lines[0].currency="USD";
  expect(await verifiedPartnerOffer(f.client,{...k,currency:"USD"})).toBeNull();
 });
 it.each([
  ["reassigned buyer and source sender",(f:ReturnType<typeof fixture>)=>{f.enquiry.customerEmail="another@buyer.test";f.m.fromAddress="another@buyer.test";f.enquiry.contactId="customer2"}],
  ["reassigned customer contact",(f:ReturnType<typeof fixture>)=>{f.enquiry.contactId="another-contact"}],
  ["changed source event time",(f:ReturnType<typeof fixture>)=>{f.m.receivedAt=new Date(f.earlier.valueOf()+1000)}],
  ["changed destination matching new quote",(f:ReturnType<typeof fixture>)=>{f.enquiry.deliveryLocation="Warehouse B";f.claim.destination="Warehouse B"}],
  ["changed permitted payment terms and matching new quote",(f:ReturnType<typeof fixture>)=>{f.policy.permittedSupplierPaymentTerms=["NET 60"];f.claim.paymentTerms="NET 60"}],
  ["changed delivery deadline still feasible",(f:ReturnType<typeof fixture>)=>{f.enquiry.deliveryDate=new Date(f.now+10*86400_000)}],
  ["missing prospective snapshot",(f:ReturnType<typeof fixture>)=>{f.req.decisionJson=JSON.stringify({rfqLineSnapshot:JSON.parse(f.req.decisionJson).rfqLineSnapshot})}],
  ["invalid registered catalogue",(f:ReturnType<typeof fixture>)=>f.catalogue("{}")],
  ["missing supplier mapping",(f:ReturnType<typeof fixture>)=>f.relations([])],
  ["conflicting duplicate sku",(f:ReturnType<typeof fixture>)=>f.relations([f.rel,{...f.rel,id:"sp2",productId:"other-product"}])],
  ["unbound sku",(f:ReturnType<typeof fixture>)=>{f.rel.productId="another-product"}],
  ["duplicate product",(f:ReturnType<typeof fixture>)=>f.products([f.p,{...f.p,id:"p2"}])],
  ["duplicate demand binding",(f:ReturnType<typeof fixture>)=>f.duplicate(2)],
  ["wrong canonical specification",(f:ReturnType<typeof fixture>)=>{f.claim.lines[0].canonicalDescription="M10 washer"}],
  ["wrong quote quantity",(f:ReturnType<typeof fixture>)=>{f.claim.lines[0].quantity=11}],
  ["wrong price",(f:ReturnType<typeof fixture>)=>{f.claim.lines[0].unitPrice="3"}],
  ["wrong currency",(f:ReturnType<typeof fixture>)=>{f.claim.lines[0].currency="USD"}],
  ["unverified supplier",(f:ReturnType<typeof fixture>)=>{f.tx.supplier.findFirst.mockResolvedValue(null as never)}],
  ["late supplier verification",(f:ReturnType<typeof fixture>)=>{f.sp.lastVerifiedAt=new Date(f.now-10_000)}],
  ["late contact permission",(f:ReturnType<typeof fixture>)=>{f.policy.ordinaryOfferContacts[0].from=new Date(f.now-50_000).toISOString()}],
  ["late sku relation",(f:ReturnType<typeof fixture>)=>{f.rel.lastSeenAt=new Date(f.now-10_000)}],
  ["late product change",(f:ReturnType<typeof fixture>)=>{f.p.updatedAt=new Date(f.now-10_000)}],
  ["missing current stock",(f:ReturnType<typeof fixture>)=>f.stockRows([])],
  ["stock availability changed",(f:ReturnType<typeof fixture>)=>{f.stock[0].quantityOnHand=1}],
  ["stale stock",(f:ReturnType<typeof fixture>)=>{f.stock[0].lastUpdatedAt=new Date(f.now-365*86400_000)}],
  ["missing extraction proof",(f:ReturnType<typeof fixture>)=>{f.item.extractedJson="{}"}],
  ["changed source body",(f:ReturnType<typeof fixture>)=>{f.m.body="changed"}],
  ["unverified physical match",(f:ReturnType<typeof fixture>)=>{f.item.stockMatchStatus="EQUIVALENT"}],
  ["missing stock proof",(f:ReturnType<typeof fixture>)=>{f.item.matchedStockJson="{}"}],
  ["signed-supplier without buyer catalogue",(f:ReturnType<typeof fixture>)=>f.ordinary(false)]
 ] as const)("holds %s",async(_name,change)=>{const f=fixture();vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","");expect(await f.freeze()).toHaveLength(1);change(f);expect(await f.verify()).toBeNull();});
});
it("ordinary offer authority cannot reuse a previous source hash after provider-table metadata changes",async()=>{
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","");
 const f=fixture(),old=procurementRequestSourceVersion(f.m);expect(await f.freeze()).toHaveLength(1);expect(await f.verify()).not.toBeNull();
 expect(old).toBe(bodySha(JSON.stringify([f.m.id,f.m.bodyHash,bodySha(f.m.subject),[],bodySha(f.m.rawMeta)])));
 f.m.bodyTablesJson=JSON.stringify([{header:["Description","Qty","Unit"],rows:[{cells:["Different requirement","999","PCS"]}]}]);
 expect(procurementRequestSourceVersion(f.m)).not.toBe(old);
 expect(await f.verify()).toBeNull();
 expect(await f.freeze()).toEqual([]);
});
// Neither mutable policy/catalogue metadata nor a seller's web listing is the
// independently source-bound buyer product/stock authority. Exercise the exact
// current ordinary RFQ-time binder and subsequent quote verifier, not the retired
// options workflow or a fabricated public result as a commercial offer.
it("editable standing SKU aliases and matching public listing do not replace an exact native physical binding",async()=>{
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","");
 const f=fixture(),forged={purpose:"INDEPENDENTLY_VERIFIED",exact:true,authenticated:true,sku:f.p.sku,sellerSku:f.rel.sku,unit:"PCS",quantity:12};
 f.rel.specs=JSON.stringify(forged);f.p.specs=JSON.stringify(forged);Object.assign(f.rel,{sourceUrl:"https://supplier.test/catalogue/washer"});
 const stock=JSON.parse(f.item.matchedStockJson);
 f.item.matchedStockJson=JSON.stringify({...stock,coverage:{...stock.coverage,basis:"EDITABLE_ALIAS",match:"EXACT"}});
 expect(await f.freeze()).toEqual([]);expect(await f.verify()).toBeNull();expect(f.tx.product.findMany).not.toHaveBeenCalled();
 // Even correct-looking current catalogue/web evidence cannot retroactively
 // install a buyer binding once the supplier RFQ is frozen without it.
 f.item.matchedStockJson=JSON.stringify(stock);
 expect(await f.verify()).toBeNull();
 expect(await f.freeze()).toHaveLength(1);expect(await f.verify()).not.toBeNull();
});
it("an exact authored maker/part literal still does not authorize an unbound seller technical SKU crosswalk",async()=>{
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","");
 const f=fixture("Synthetic Works SPE-1670 Heavy Hex Bolt M16 x 70 full thread grade 8.8");
 f.p.sku="BUYER-SPE-1670";f.rel.sku="SPE-1670";f.claim.lines[0].sellerSku="SPE-1670";
 // Matching literal maker/part on both sides and public first-party wording
 // are not the relation to the uniquely buyer-matched physical product.
 const verifiedRelation={...f.rel};f.rel.productId="unrelated-product";Object.assign(f.rel,{sourceUrl:"https://supplier.test/catalogue/spe-1670"});
 expect(await f.freeze()).toEqual([]);expect(await f.verify()).toBeNull();
 Object.assign(f.rel,verifiedRelation);
 expect(await f.verify()).toBeNull(); // no retroactive freeze from a late mapping
 expect(await f.freeze()).toHaveLength(1);expect(await f.verify()).toMatchObject({productId:f.p.id});
 f.claim.lines[0].sellerSku="SPE-1670-OTHER";
 expect(await f.verify()).toBeNull(); // authenticated seller reply cannot change crosswalk
});

it("preserves prospective issue proof across unchanged current stock refresh, rejects changed current quantity and tampered frozen proof",async()=>{
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","");const f=fixture();const b=await f.freeze();expect(b[0]?.issueStockProof).toMatchObject({basis:"PHYSICAL_MATCH",productId:"p1",fromStock:0,toSource:12});const initial=await f.verify();expect(initial).not.toBeNull();
 const stock=JSON.parse(f.item.matchedStockJson);const refreshed=new Date(f.now-1000);f.item.inventoryCheckedAt=refreshed;f.item.matchedStockJson=JSON.stringify({...stock,coverage:{...stock.coverage,checkedAt:refreshed.toISOString()}});expect((await f.verify())?.catalogueDigest).toBe(initial?.catalogueDigest);
 f.stock[0].quantityOnHand=1;expect(await f.verify()).toBeNull();f.stock[0].quantityOnHand=0;expect(await f.verify()).not.toBeNull();
 f.item.matchedStockJson=JSON.stringify({...stock,coverage:{...stock.coverage,checkedAt:refreshed.toISOString(),productId:"wrong-product"}});expect(await f.verify()).toBeNull();f.item.matchedStockJson=JSON.stringify({...stock,coverage:{...stock.coverage,checkedAt:refreshed.toISOString()}});
 const packet=JSON.parse(f.req.decisionJson);packet.ordinaryBuyerBindings[0].issueStockProof.checkedAt=new Date(f.now-100_000).toISOString();f.req.decisionJson=JSON.stringify(packet);expect(await f.verify()).toBeNull();
});
it("appends authentic legacy issue proof before refresh exactly once and never recovers missing proof after refresh",async()=>{
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","");const f=fixture();await f.freeze();const packet=JSON.parse(f.req.decisionJson);delete packet.ordinaryBuyerBindings[0].issueStockProof;f.req.decisionJson=JSON.stringify(packet);f.seal();const old=f.req.decisionJson,initial=await f.verify();expect(initial).not.toBeNull();
 await preserveLegacyOrdinaryIssueStockProof(f.client,org,k.enquiryId,[k.itemId]);expect(f.companion.size).toBe(1);expect(f.req.decisionJson).toBe(old);
 const at=new Date(f.now-1000),stock=JSON.parse(f.item.matchedStockJson);f.item.inventoryCheckedAt=at;f.item.matchedStockJson=JSON.stringify({...stock,coverage:{...stock.coverage,checkedAt:at.toISOString()}});expect((await f.verify())?.catalogueDigest).toBe(initial?.catalogueDigest);
 await preserveLegacyOrdinaryIssueStockProof(f.client,org,k.enquiryId,[k.itemId]);expect(f.companion.size).toBe(1);
 const [key,v]=[...f.companion][0];const rv=JSON.parse(v);rv.proof.checkedAt=new Date(f.now-100_000).toISOString();f.companion.set(key,JSON.stringify(rv));expect(await f.verify()).toBeNull();f.companion.clear();expect(await f.verify()).toBeNull();await preserveLegacyOrdinaryIssueStockProof(f.client,org,k.enquiryId,[k.itemId]);expect(f.companion.size).toBe(0);expect(f.req.decisionJson).toBe(old);
});
it("does not let a frozen partial allocation borrow another buyer's current stock reservation",async()=>{
 vi.stubEnv("ARGUS_COMMERCIAL_EVIDENCE_PUBLIC_KEYS","");const f=fixture(wording,4);expect((await f.freeze())[0]?.issueStockProof).toMatchObject({basis:"PHYSICAL_MATCH",fromStock:4,toSource:8});expect(await f.verify()).not.toBeNull();
 const stock=JSON.parse(f.item.matchedStockJson),at=new Date(f.now-1000);f.item.inventoryCheckedAt=at;f.item.matchedStockJson=JSON.stringify({...stock,coverage:{...stock.coverage,checkedAt:at.toISOString()}});expect(await f.verify()).not.toBeNull();f.stock[0].quantityReserved=1;expect(await f.verify()).toBeNull();f.stock[0].quantityReserved=0;expect(await f.verify()).not.toBeNull();
 f.stock[0].quantityOnHand=3;expect(await f.verify()).toBeNull();f.stock[0].quantityOnHand=4;expect(await f.verify()).not.toBeNull();
 const expiry=f.claim.exp;f.claim.exp=Math.floor(Date.now()/1000)-1;expect(await f.verify()).toBeNull();f.claim.exp=expiry;expect(await f.verify()).not.toBeNull();
 f.policy.allowCommercialData=false;expect(await f.verify()).toBeNull();f.policy.allowCommercialData=true;f.policy.allowFirmCommercialEvidence=false;expect(await f.verify()).toBeNull();f.policy.allowFirmCommercialEvidence=true;expect(await f.verify()).not.toBeNull();
});