import {randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {procurementWorkListScope} from "../src/lib/enquiries/procurementListScope";
it("retains non-enquiry original records outside procurement lists and includes first-contact, unresolved, and genuine completed work",async()=>{
 const first=await rawDb.organization.create({data:{name:"Fixture",slug:randomUUID()}}),other=await rawDb.organization.create({data:{name:"Foreign fixture",slug:randomUUID()}});
 const make=(org:string,classification:string,status:string,publicRef:string)=>runWithTenant({organizationId:org,source:"test"},()=>db.enquiry.create({data:{organizationId:org,classification,status,channel:"EMAIL",publicRef,rawText:"Retained synthetic original",customerEmail:null}}));
 const ignored=await make(first.id,"BUSINESS_OTHER","IGNORED","NON-DEMAND");
 const unknown=await make(first.id,"UNCLEAR","NEW","NEW-SENDER");
 const genuine=await make(first.id,"RFQ","EXTRACTING","FIRST-DEMAND");
 const held=await make(first.id,"UNCLEAR","NEEDS_REVIEW","UNRESOLVED-EVIDENCE");
 const completed=await make(first.id,"RFQ","CLOSED","CLOSED-PROCUREMENT");
 await make(other.id,"RFQ","EXTRACTING","FOREIGN");
 await runWithTenant({organizationId:first.id,source:"test"},async()=>{
  const rows=await db.enquiry.findMany({where:{archivedAt:null,...procurementWorkListScope}});
  expect(rows.map(r=>r.id).sort()).toEqual([unknown.id,genuine.id,held.id,completed.id].sort());
  expect(await db.enquiry.count({where:procurementWorkListScope})).toBe(4);
  expect((await db.enquiry.findUniqueOrThrow({where:{id:ignored.id}})).rawText).toBe("Retained synthetic original");
  expect(await db.enquiry.count()).toBe(5);
 });
});
