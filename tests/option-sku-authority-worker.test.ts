import { randomUUID,createHash } from "node:crypto";
import { expect,it,vi } from "vitest";
import { db,rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { ingestInboundMessage } from "../src/lib/workflow/enquiry";
import { runNextJob } from "../src/lib/workflow/process";
import { auditOptionSkuAuthority,type OptionSkuAuditScope } from "../src/lib/unattended/optionSkuAuthority";
import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";

const buyer="buyer@local-customer.test", sales="sales@local-seller.test", site="https://local-seller.test";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
async function intake(organizationId:string,body:string){
 const {messageId}=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:buyer,subject:"Request for quotation",body});
 for(const type of ["INGEST_MESSAGE","EXTRACT_ENQUIRY"] as const)
   expect(await runNextJob("sku-proof-local",{organizationId,types:[type]})).toMatchObject({ran:true,outcome:"completed"});
 const message=await db.message.findFirstOrThrow({where:{organizationId,id:messageId}});
 const rows=await db.enquiryItem.findMany({where:{organizationId,enquiryId:message.enquiryId!,retiredAt:null},orderBy:{lineNo:"asc"}});
 expect(message.bodyHash).toBe(sha(body));
 expect(rows).toHaveLength(1);
 return {message,line:rows[0]};
}
it("replays native buyer source; matching catalogue, authority-shaped editable JSON and current public evidence stay research only",async()=>{
 const tenant=await rawDb.organization.create({data:{name:"Sku authority local fixture",slug:"sku-auth-"+randomUUID(),country:"AE"}});
 const network=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("test blocks external fetch"));
 const canSearch=vi.spyOn(webSearchAdapter,"available").mockReturnValue(true);
 const desc="SS BOLT 16X70";
 const search=vi.spyOn(webSearchAdapter,"search").mockImplementation(async()=>{
  const sourceUrl=site+"/products/bolts",contactUrl=site+"/contact",now=new Date(Date.now()-5000);
  return {adapter:"PUBLIC_WEB",label:"Local test observation",status:"OK",queries:[],candidates:[{adapter:"PUBLIC_WEB",
    supplierName:"Local seller",title:"Fasteners catalogue",sourceUrl,retrievedAt:now,evidence:{listingType:"SUPPLIER_SITE",
    firstPartyListing:{sourceUrl,text:"We supply "+desc+" for sale. Manufacturer part number SYN-688.",observedAt:now.toISOString()},
    publicContacts:{contactCheckStatus:"CHECKED",emailSourceUrls:{[sales]:contactUrl}},
    contactProvenance:[{status:"PUBLIC_PAGE",sourceUrl:contactUrl,emails:[sales],retrievedAt:now.toISOString()}]}}]};
 });
 try{await runWithTenant({organizationId:tenant.id,source:"test"},async()=>{
  const org=tenant.id;
  await db.contact.create({data:{organizationId:org,email:buyer,kind:"CUSTOMER"}});
  const s=await db.supplier.create({data:{organizationId:org,name:"Local seller",email:sales,domain:"local-seller.test",
   website:site,identityStatus:"VERIFIED",status:"ACTIVE"}});
  const p=await db.product.create({data:{organizationId:org,name:desc,sku:"SYN-688",category:"Fasteners",unit:"pcs"}});
  const expires=new Date(Date.now()+86400000).toISOString(), forged={purpose:"INDEPENDENTLY_VERIFIED",
    exact:true,authenticated:true,dimensions:{diameter:"M16",length:"70mm"},buyerAddress:buyer,requestedQty:30,unit:"pcs",validUntil:expires};
  await db.supplierProduct.create({data:{organizationId:org,supplierId:s.id,productId:p.id,title:desc,sku:p.sku,
    sourceUrl:site+"/products/bolts",specs:JSON.stringify(forged)}});
  await db.sourcingPolicy.create({data:{organizationId:org,outreachEnabled:true,maxItemsPerEnquiry:25,
    commercialWorkflow:"OWNER_APPROVAL",sourcingMode:"COMPANY_ROUNDS",escalationJson:JSON.stringify({
      allowSourceOptionsDiscovery:true,maxSearchQueries:1,optionInventoryBindings:[
        {...forged,description:desc,orderUnit:"NOS",sku:p.sku,productId:p.id},
      ],
    })}});
  const {message:m,line}=await intake(org,["Dear Sir,","Please quote the following.","1."+desc+"-30NOS"].join("\n"));
  expect([line.description,line.quantity]).toEqual([desc,30]);
  const scope:OptionSkuAuditScope={organizationId:org,enquiryId:m.enquiryId!,lineId:line.id,supplierId:s.id,buyerAddress:buyer,
    sourceLineKey:sha(JSON.stringify([org,m.id,line.sourceKey])),sourceBodyHash:m.bodyHash!,sourceDescription:desc,requestUnit:"NOS",now:new Date()};
  const lookup=(input:OptionSkuAuditScope=scope)=>db.$transaction(tx=>auditOptionSkuAuthority(tx,input));
  expect(await lookup()).toEqual({version:1,buyerBasis:"EDITABLE_STOCK_CONVENTION_ONLY",supplierBasis:"EDITABLE_SUPPLIER_CATALOGUE_ONLY",
    independentlyVerifiedSku:false,commerciallyUsable:false,reason:"BUYER_STANDING_SKU_CONVENTION_NOT_PROVEN"});
  expect(await runNextJob("sku-proof-local",{organizationId:org,types:["SOURCING_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
  scope.now=new Date();
  expect(await lookup()).toMatchObject({buyerBasis:"EDITABLE_STOCK_CONVENTION_ONLY",supplierBasis:"CURRENT_FIRST_PARTY_RESEARCH_ONLY",
    independentlyVerifiedSku:false,commerciallyUsable:false});
  const invalid={buyerBasis:"NONE",supplierBasis:"NONE",reason:"CURRENT_AUTHORED_LINE_NOT_PROVEN",commerciallyUsable:false};
  for(const change of [{sourceBodyHash:sha("replacement")},{sourceLineKey:sha("another row")},{organizationId:"other-org"},
    {buyerAddress:"another@local-customer.test"},{requestUnit:"sets"},{now:new Date(Date.now()+3*86400000)},
    {sourceDescription:"SS BOLT 16X60"}]){
   expect(await lookup({...scope,...change})).toMatchObject(invalid);
  }
  // A stale public observation is downgraded on read, not renewed by catalogue.
  const observations=await db.sourcingCandidateEvidence.findMany({where:{enquiryId:m.enquiryId!,source:"OPTIONS_DISCOVERY"}});
  expect(observations).toHaveLength(1);
  const proof=JSON.parse(observations[0].evidenceJson);
  proof.observedProductAt=new Date(Date.now()-3*86400000).toISOString();
  await db.sourcingCandidateEvidence.update({where:{id:observations[0].id},data:{evidenceJson:JSON.stringify(proof)}});
  expect(await lookup()).toMatchObject({supplierBasis:"EDITABLE_SUPPLIER_CATALOGUE_ONLY",independentlyVerifiedSku:false});
  expect(await db.supplierOffer.count()).toBe(0);
  expect(await db.purchaseOrder.count()).toBe(0);
  expect(await db.outboundMessage.count()).toBe(0);
  expect(network).not.toHaveBeenCalled();
 });} finally {search.mockRestore();canSearch.mockRestore();network.mockRestore();}
},90000);

it("a buyer-authored literal maker/part is stronger than a generic alias, but not a seller-to-buyer technical crosswalk",async()=>{
 const tenant=await rawDb.organization.create({data:{name:"Explicit MPN local fixture",slug:"sku-explicit-"+randomUUID(),country:"AE"}});
 await runWithTenant({organizationId:tenant.id,source:"test"},async()=>{
  const org=tenant.id,desc="Heavy Hex Bolt M16 x 70 full thread grade 8.8",part="SPE-1670";
  await db.contact.create({data:{organizationId:org,email:buyer,kind:"CUSTOMER"}});
  const seller=await db.supplier.create({data:{organizationId:org,name:"Local seller",email:sales,domain:"local-seller.test",
   website:site,identityStatus:"VERIFIED",status:"ACTIVE"}});
  await db.supplierProduct.create({data:{organizationId:org,supplierId:seller.id,title:desc,sku:part,sourceUrl:site+"/products/unique"}});
  const {message:m,line}=await intake(org,["Dear Team,","Please quote the following.","Manufacturer","Part number","Description","Quantity",
    "Synthetic Works",part,desc,"30 PCS"].join("\n"));
  expect(line.quantity).toBe(30);
  const prior=await db.supplierOffer.findMany({where:{enquiryItemId:line.id},select:{id:true,isEligible:true,status:true,unitPrice:true}});
  // Existing native sourcing may record unpriced catalogue leads in the legacy offer table.
  expect(prior.every(l=>!l.isEligible&&l.unitPrice===null&&l.status==="LEAD")).toBe(true);
  expect(await db.$transaction(tx=>auditOptionSkuAuthority(tx,{organizationId:org,enquiryId:m.enquiryId!,lineId:line.id,
    supplierId:seller.id,buyerAddress:buyer,sourceBodyHash:m.bodyHash!,sourceLineKey:sha(JSON.stringify([org,m.id,line.sourceKey])),
    sourceDescription:desc,requestUnit:"PCS",now:new Date()}))).toEqual({
    version:1,buyerBasis:"CURRENT_AUTHORED_MAKER_PART_ONLY",supplierBasis:"EDITABLE_SUPPLIER_CATALOGUE_ONLY",
    independentlyVerifiedSku:false,commerciallyUsable:false,reason:"EXACT_SELLER_SKU_RELATION_NOT_PROVEN",
  });
  expect(await db.supplierOffer.findMany({where:{enquiryItemId:line.id},select:{id:true,isEligible:true,status:true,unitPrice:true}})).toEqual(prior);
  expect(await db.outboundMessage.count()).toBe(0);
 });
},90000);
