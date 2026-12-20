import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { buildPlanPayload } from "../src/lib/unattended/planning";
import { verifyBodySchedule } from "../src/lib/intake/bodyScheduleProof";
import { readDemandTable } from "../src/lib/intake/procurementTable";
import { parseFastenerSpec } from "../src/lib/fasteners/spec";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";
import { sourceBackedOptions } from "../src/lib/workflow/sourceBackedOptions";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
function example(description="DIN 931 HEX BOLT M12 metric coarse",missing=["Length"]){
 const body=["Please quote these items.","","Description","Quantity","Unit",description,"25","EA","Thanks"].join("\n");
 const proof=verifyBodySchedule(body);if(proof.kind!=="verified")throw Error("unproved fixture");
 const row=readDemandTable(proof.table,true).rows[0],span=proof.spans[0];
 const extracted= {procurementEvidence:{...row,sourceDocumentId:"M",filename:"Email body"},rowReview:{flags:[]},procurementIssues:[]};
 const line={id:"L",lineNo:1,description:row.description,quantity:row.quantity,unit:row.unit,category:"Fasteners",
   specSource:"EXTRACTED",reviewStatus:"NEEDS_CLARIFICATION",retiredAt:null,missingFields:JSON.stringify(missing),
   extractedJson:JSON.stringify(extracted),fastenerSpecJson:JSON.stringify(parseFastenerSpec({description})),
   sourceKey:JSON.stringify(["M","body-schedule",span.from,span.to])};
 const report={procurement:{bodyVerification:{method:"original_body_cells",scope:"source_body_rows_only",completeBody:true,spans:proof.spans},
  roles:[{sourceDocumentId:"M",role:"PROCUREMENT_DEMAND",decision:"EXTRACT_ROWS"}],issues:[],verification:[]}};
 const enquiry={id:"E",organizationId:"T",channel:"EMAIL",rawText:body,status:"NEEDS_REVIEW",classification:"RFQ",classificationConfidence:.95,
   archivedAt:null,isDemo:false,customerEmail:"buyer@example.test",extractedJson:JSON.stringify(report),responseDeadline:null};
 const message={id:"M",enquiryId:"E",organizationId:"T",channel:"EMAIL",direction:"INBOUND",classification:"RFQ",subject:"Quote request",
   fromAddress:"buyer@example.test",bodyHash:sha(body),bodyRetained:true,body,bodyTablesJson:null,rawMeta:null,_count:{attachments:0}};
 const buyer={kind:"CUSTOMER",organizationId:"T",email:"buyer@example.test"};
 return {enquiry,message,buyer,lines:[line],excluded:false,now:new Date("2026-01-01")};
}
it("preserves a buyer's original incomplete RFQ without inventing bolt length or approving price, stock, order or dispatch",()=>{
 const x=example(); const prior=JSON.stringify(x);
 const result=sourceBackedOptions(x).get("L");
 expect(result).toMatchObject({kind:"NONBINDING_SUPPLIER_OPTIONS",description:x.lines[0].description,quantity:25,unit:"EA",missing:["length"]});
 expect(result?.supplierQuestion).toContain("state the length");
 expect(result?.supplierQuestion).not.toMatch(/\b(?:40 mm|240|200|owner|buyer|confirmed price)\b/i);
 expect(Object.keys(result!)).not.toContain("recipient");
 expect(JSON.stringify(x)).toBe(prior); expect(procurementReadiness(x.lines[0]).canRequest).toBe(false);
});
it("does not encode a special case for one product name",()=>{
 const x=example("THREADED ROD M12 metric coarse",["Length"]);
 expect(sourceBackedOptions(x).get("L")).toMatchObject({description:"THREADED ROD M12 metric coarse",missing:["length"]});
});
it.each(["hash","scope","count","unit","role","tenant","unknown","excluded","expired","attachments","duplicate","inactive","reviewedConflict","issue","attachmentDamage","headerAlt","badNative","mismatchedSpan","quantityUnknown","unknownIdentity","alternate","stale"] as const)("fails closed on %s",which=>{
 const x=example(),l=x.lines[0]; const row=JSON.parse(l.extractedJson);const report=JSON.parse(x.enquiry.extractedJson);
 if(which==="hash")x.message.bodyHash="different";
 if(which==="scope")x.enquiry.status="CLOSED";
 if(which==="count")l.quantity=26;
 if(which==="unit")l.unit="kg";
 if(which==="role")x.message.classification="SUPPLIER";
 if(which==="tenant")x.message.organizationId="OTHER";
 if(which==="unknown")x.buyer.kind="UNKNOWN";
 if(which==="excluded")x.excluded=true;
 if(which==="expired")Object.assign(x.enquiry,{responseDeadline:new Date(0)});
 if(which==="attachments")x.message._count.attachments=1;
 if(which==="duplicate")x.lines.push({...l,id:"L2"});
 if(which==="inactive")l.reviewStatus="REJECTED";
 if(which==="reviewedConflict")row.rowReview={flags:["technical_conflict:length"],reviewed:true};
 if(which==="issue")row.procurementIssues=["quantity_mismatch"];
 if(which==="attachmentDamage")Object.assign(x.message,{rawMeta:JSON.stringify({attachmentFetchIncomplete:true})});
 if(which==="badNative")Object.assign(x.message,{bodyTablesJson:"[null]"});
 if(which==="headerAlt")Object.assign(x.message,{bodyTablesJson:"{"});
 if(which==="mismatchedSpan")report.procurement.bodyVerification.spans=[{from:999,to:999}];
 if(which==="quantityUnknown")l.quantity=null;
 if(which==="unknownIdentity")l.category="Other Industrial Supplies";
 if(which==="alternate")x.enquiry.rawText=x.message.body=x.message.body.replace("M12","M12 or M16");
 if(which==="stale")l.sourceKey=JSON.stringify(["OLD","body-schedule",1,2]);
 l.extractedJson=JSON.stringify(row);x.enquiry.extractedJson=JSON.stringify(report);
 expect(sourceBackedOptions(x).size).toBe(0);
});
it("requires a known shortage specification and declines wholly unidentifiable products or alternative identities",()=>{
 const x=example("M12 or M16 hex bolt metric coarse");
 expect(sourceBackedOptions(x).size).toBe(0);
});
it("leaves advisory-only industrial cases on their existing ready path",()=>{
 const x=example("Custom steel pipe fitting",["Size"]);x.lines[0].fastenerSpecJson="null";x.lines[0].category="Pipe Fittings";
 expect(procurementReadiness(x.lines[0]).canRequest).toBe(true);
 expect(sourceBackedOptions(x).size).toBe(0);
});

it("normal collection planning keeps the source brief separate from qualified sendable lines, in both data and status",async()=>{
 const x=example();const none={findMany:async()=>[]};
 const client={sourcingPolicy:{findFirst:async()=>({sourcingMode:"COMPANY_ROUNDS",maxItemsPerEnquiry:50,planningDeadlineHours:1,version:1})},
   enquiry:{findUnique:async()=>({...x.enquiry,contactId:"C",items:x.lines})},sourcingDiscoveryLine:none,sourcingCandidateEvidence:none,
   supplierThread:none,excludedContact:none,supplier:none,supplierQuoteItem:none,
   message:{findFirst:vi.fn(async()=>x.message)},contact:{findFirst:vi.fn(async()=>x.buyer)},
   sourcingOutreachPlan:{findFirst:async()=>null}};
 const plan=await buildPlanPayload(x.enquiry.id,client as unknown as Parameters<typeof buildPlanPayload>[1]);
 expect(client.message.findFirst).toHaveBeenCalledOnce();
 expect(plan.suppliers).toEqual([]);expect(plan.lines).toEqual([]);
 expect(plan.uncovered).toHaveLength(1);
 expect(plan.uncovered[0]).toMatchObject({enquiryItemId:"L",supplierOptions:{kind:"NONBINDING_SUPPLIER_OPTIONS",quantity:25,unit:"EA"}});
 expect(plan.uncovered[0].reason).not.toMatch(/owner|review before|buyer clarification/i);
});
