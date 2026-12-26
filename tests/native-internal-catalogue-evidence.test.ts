import {randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {nativeFrozenRfqFixture} from "./fixtures/nativeRfqDraft";

it("records exactly evidenced internal supplier catalogue candidates by real native enquiry line, without manufacturing a supplier offer",async()=>{
 const org=(await rawDb.organization.create({data:{name:"Native catalogue fixture",slug:"native-catalogue-"+randomUUID(),defaultCurrency:"AED"}})).id;
 const foreign=(await rawDb.organization.create({data:{name:"Foreign catalogue",slug:"native-cat-foreign-"+randomUUID(),defaultCurrency:"AED"}})).id;
 const rows=[
  {description:"Elbow 1 inch SS316",quantity:5,unit:"PCS",category:"Stainless Steel Fittings"},
  {description:"Elbow 6 inch Carbon Steel WPB Class 150 SCH 40 ASTM A234",quantity:20,unit:"PCS",category:"Pipe Fittings"},
 ] as const;
 const stranger=await rawDb.supplier.create({data:{organizationId:foreign,name:"Foreign exact catalogue",email:"foreign@foreign-catalogue.invalid",domain:"foreign-catalogue.invalid",status:"ACTIVE",identityStatus:"VERIFIED"}});
 await rawDb.supplierProduct.createMany({data:rows.map(r=>({organizationId:foreign,supplierId:stranger.id,title:r.description,unitPrice:1,currency:"AED"}))});
 await runWithTenant({organizationId:org,source:"test"},async()=>{
  const caseFixture=await nativeFrozenRfqFixture(org,{rows});
  const items=await db.enquiryItem.findMany({where:{enquiryId:caseFixture.enquiryId},orderBy:{lineNo:"asc"}});
  expect(items.map(r=>[r.description,r.quantity])).toEqual(rows.map(r=>[r.description,r.quantity]));
  for(const [i,item] of items.entries()){
   const evidence=await db.sourcingCandidateEvidence.findMany({where:{enquiryId:caseFixture.enquiryId,enquiryItemId:item.id,qualified:true}});
   expect(new Set(evidence.map(r=>r.supplierId))).toEqual(new Set([caseFixture.vendorId]));
   expect(evidence.some(r=>r.source==="INTERNAL_CATALOG"&&JSON.parse(r.evidenceJson).capabilityText.includes(rows[i].description))).toBe(true);
   expect(evidence.every(r=>r.organizationId===org&&r.supplierId!==stranger.id)).toBe(true);
   const discovery=await db.sourcingDiscoveryLine.findUniqueOrThrow({where:{enquiryId_enquiryItemId:{enquiryId:caseFixture.enquiryId,enquiryItemId:item.id}}});
   expect(discovery.status).toBe("DONE");
   expect(JSON.parse(discovery.resultJson).qualified).toEqual([expect.objectContaining({supplierId:caseFixture.vendorId,supplierEmail:caseFixture.recipient,sources:expect.arrayContaining(["INTERNAL_CATALOG"])})]);
  }
  expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:caseFixture.enquiryId,qualified:true,source:"SEARCH"}})).toBe(0);
  expect(await db.aiUsage.count({where:{organizationId:org,enquiryId:caseFixture.enquiryId,jobType:"procurement.web.responses"}})).toBe(0);
  expect(await db.supplierOffer.count({where:{enquiryItem:{enquiryId:caseFixture.enquiryId}}})).toBe(0);
  expect(await db.sourcingOfferVersion.count({where:{enquiryId:caseFixture.enquiryId}})).toBe(0);
  expect(await db.approval.count()).toBe(0);
  expect(await caseFixture.ledger()).toMatchObject({status:"PENDING",sentAt:null,attempts:0});
 });
},120_000);
