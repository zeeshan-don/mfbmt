import { createHash } from "node:crypto";
import { verifyBodySchedule } from "../../src/lib/intake/bodyScheduleProof";
import { readDemandTable } from "../../src/lib/intake/procurementTable";
import { parseFastenerSpec } from "../../src/lib/fasteners/spec";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
export function example(description="DIN 931 HEX BOLT M12 metric coarse",missing=["Length"],additionalDescriptions:readonly string[]=[]){
 const body=["Please quote these items.","","Description","Quantity","Unit",description,"25","EA",
  ...additionalDescriptions.flatMap(d=>[d,"25","EA"]),"Thanks"].join("\n");
 const proof=verifyBodySchedule(body);if(proof.kind!=="verified")throw Error("unproved fixture");
 const lines=readDemandTable(proof.table,true).rows.map((row,i)=>{
  const span=proof.spans[i];
  const extracted={procurementEvidence:{...row,sourceDocumentId:"M",filename:"Email body"},rowReview:{flags:[]},procurementIssues:[]};
  return {id:i===0?"L":"L"+(i+1),lineNo:i+1,description:row.description,quantity:row.quantity,unit:row.unit,category:"Fasteners",
   specSource:"EXTRACTED",reviewStatus:"NEEDS_CLARIFICATION",retiredAt:null,missingFields:JSON.stringify(missing),
   extractedJson:JSON.stringify(extracted),fastenerSpecJson:JSON.stringify(parseFastenerSpec({description:row.description})),
   sourceKey:JSON.stringify(["M","body-schedule",span.from,span.to])};
 });
 const report={procurement:{bodyVerification:{method:"original_body_cells",scope:"source_body_rows_only",completeBody:true,spans:proof.spans},
  roles:[{sourceDocumentId:"M",role:"PROCUREMENT_DEMAND",decision:"EXTRACT_ROWS"}],issues:[],verification:[]}};
 const enquiry={id:"E",organizationId:"T",channel:"EMAIL",rawText:body,status:"NEEDS_REVIEW",classification:"RFQ",classificationConfidence:.95,
   archivedAt:null,isDemo:false,customerEmail:"buyer@example.test",extractedJson:JSON.stringify(report),responseDeadline:null};
 const message={id:"M",enquiryId:"E",organizationId:"T",channel:"EMAIL",direction:"INBOUND",classification:"RFQ",subject:"Quote request",
   fromAddress:"buyer@example.test",bodyHash:sha(body),bodyRetained:true,body,bodyTablesJson:null,rawMeta:null,_count:{attachments:0}};
 const buyer={kind:"CUSTOMER",organizationId:"T",email:"buyer@example.test"};
 return {enquiry,message,buyer,lines,excluded:false,now:new Date("2026-01-01")};
}
