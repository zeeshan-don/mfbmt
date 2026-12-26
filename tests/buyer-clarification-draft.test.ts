import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { buildBuyerClarificationDraft } from "../src/lib/enquiries/buyerClarificationDraft";
import { verifyBodySchedule } from "../src/lib/intake/bodyScheduleProof";
import { readDemandTable } from "../src/lib/intake/procurementTable";
import { runWithTenant } from "../src/lib/tenant";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { buildPlanPayload, dispatchPendingForEnquiry, freezeOutreachPlan } from "../src/lib/unattended/planning";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { buyerSpecificationGap } from "../src/lib/workflow/buyerSpecificationGap";
import { procurementReadiness } from "../src/lib/workflow/procurementReadiness";
import { supplierSearchEligibility } from "../src/lib/workflow/supplierSearchEligibility";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";

const buyerEmail="purchasing@buyer.example";
const fixtureBody=[
  "Please quote the following.",
  "",
  "Description","Quantity","Unit",
  "6 mm Unifix","2","pcs",
  "Unifix M8","4","pcs",
  "Shellac Bottle","1000","pcs",
  "JUTE SACK 100 Kg","100","kg",
  "2-inch SS316 ball valve PN16 flanged","10","pcs",
  "Thank you",
].join("\n");

function fixture() {
  const messageId="synthetic-receipt";
  const organizationId="test-tenant";
  const enquiry={
    id:"sample-enquiry",organizationId,publicRef:"SYNTH-001",channel:"EMAIL",status:"NEEDS_REVIEW",
    classification:"RFQ",classificationConfidence:.95,customerEmail:buyerEmail,archivedAt:null,isDemo:false,
    responseDeadline:null,rawText:fixtureBody,extractedJson:JSON.stringify({procurement:{
      bodyVerification:{method:"original_body_cells",scope:"source_body_rows_only",completeBody:true},
      issues:[],verification:[],
    }}),
  };
  const message={id:messageId,enquiryId:enquiry.id,organizationId,channel:"EMAIL",direction:"INBOUND",
    fromAddress:buyerEmail,subject:"Example RFQ",bodyRetained:true,body:fixtureBody,bodyTablesJson:null,rawMeta:null};
  const proof=verifyBodySchedule(fixtureBody);
  if(proof.kind!=="verified")throw new Error("Invalid source fixture: "+JSON.stringify(proof));
  const schedule=readDemandTable(proof.table,true);
  const lines=schedule.rows.map((row,i)=>({
    id:"line-"+(i+1),lineNo:i+1,description:row.description,quantity:row.quantity,unit:row.unit,
    category:i===4?"Valves":"Other Industrial Supplies",
    reviewStatus:i===4?"CONFIRMED":"NEEDS_REVIEW",missingFields:"[]",retiredAt:null,
    specSource:"EXTRACTED",sourceKey:JSON.stringify([messageId,"body-schedule",proof.spans[i].from,proof.spans[i].to]),
    extractedJson:JSON.stringify({procurementEvidence:{...row,sourceDocumentId:messageId,filename:"Email body"},
      rowReview:i===4?undefined:{flags:["category_uncertain"]}}),
  }));
  return {enquiry,message,lines,buyer:{organizationId,email:buyerEmail,kind:"CUSTOMER"},excluded:false};
}

afterEach(()=>{
  vi.unstubAllGlobals();
  resetRecordedTransportMessages();
});

it("keeps identity and order-basis questions but researches confirmed current catalogue wording first",()=>{
  const x=fixture(), draft=buildBuyerClarificationDraft(x);
  expect(draft).toMatchObject({addressable:true,recipient:buyerEmail,subject:"Details needed for SYNTH-001"});
  expect(draft?.questions.map(q=>q.lineNo)).toEqual([1,2,4]);
  expect(draft?.body).toContain("Line 1 (6 mm Unifix)");
  expect(draft?.body).toContain("Line 2 (Unifix M8)");
  expect(draft?.body).not.toMatch(/shellac|bottle/i);
  expect(draft?.body).toContain("total order weight or how much each sack must hold");
  expect(draft?.body).not.toContain("ball valve");
  expect(draft?.body).not.toMatch(/AED|lead time|stock|price|5 kg|500 ml/i);
  expect(x.lines[3]).toMatchObject({quantity:100,unit:"kg"});
  expect(procurementReadiness(x.lines[3]).canRequest).toBe(false);
  expect(procurementReadiness(x.lines[4]).canRequest).toBe(true);
});

it.each(["UNKNOWN","SUPPLIER","PERSONAL","OTHER","old-from","other-tenant","changed-recipient","no-contact"])(
  "does not address an unapproved or inherited buyer identity: %s",kind=>{
    const x=fixture();
    if (kind==="old-from")x.message.fromAddress="fresh-sender@buyer.example";
    else if(kind==="other-tenant")x.buyer.organizationId="other-workspace";
    else if(kind==="changed-recipient")x.enquiry.customerEmail="other@buyer.example";
    else x.buyer.kind=kind;
    expect(buildBuyerClarificationDraft({...x,buyer:kind==="no-contact"?null:x.buyer})).toMatchObject({
      addressable:false,recipient:null,subject:null,body:null,questions:expect.any(Array),
    });
  },
);

it("does not draft from an excluded address, expired bid, stale or altered cells, known source damage, or foreign message",()=>{
  const x=fixture();
  expect(buildBuyerClarificationDraft({...x,excluded:true})).toBeNull();
  expect(buildBuyerClarificationDraft({...x,enquiry:{...x.enquiry,responseDeadline:new Date(0)}})).toBeNull();
  expect(buildBuyerClarificationDraft({...x,message:{...x.message,organizationId:"different"}})).toBeNull();
  expect(buildBuyerClarificationDraft({...x,message:{...x.message,body:fixtureBody.replace("1000","1001")}})).toBeNull();
  expect(buildBuyerClarificationDraft({...x,message:{...x.message,rawMeta:JSON.stringify({bodyTruncated:true})}})).toBeNull();
  expect(buildBuyerClarificationDraft({...x,message:{...x.message,rawMeta:JSON.stringify({attachmentFetchIncomplete:true})}})).toBeNull();
  expect(buildBuyerClarificationDraft({...x,enquiry:{...x.enquiry,extractedJson:null}})).toBeNull();
  expect(buildBuyerClarificationDraft({...x,lines:[...x.lines,{...x.lines[0],id:"duplicate"}]})).toBeNull();
  expect(buildBuyerClarificationDraft({...x,lines:x.lines.map((line,i)=>i===3?{...line,sourceKey:"wrong location"}:line)})).toBeNull();
});

it("does not turn optional terms, explicit identities, approved equivalents or unrelated holds into buyer questions",()=>{
  const x=fixture(), example=x.lines[0];
  const evidence=JSON.parse(example.extractedJson);
  const exact=evidence.procurementEvidence;
  const valid=(description:string,flags:string[],part?:string)=>({
    ...example,description,extractedJson:JSON.stringify({rowReview:{flags},procurementEvidence:{
      ...exact,description,fields:{partNumber:{value:part}},
    }}),
  });
  expect(buyerSpecificationGap(valid("Unifix 6 x 45 mm",["category_uncertain"],"UNX-6045"))).toBeNull();
  expect(buyerSpecificationGap(valid("Unifix 6 x 45 mm",["category_uncertain"]))?.kind).toBe("unidentified-unifix");
  expect(buyerSpecificationGap(valid("Unifix XYZ4",["category_uncertain"]))).toBeNull();
  expect(buyerSpecificationGap(valid("Unifix expansion anchor 6 x 45 mm",["category_uncertain"]))).toBeNull();
  expect(buyerSpecificationGap(valid("Unifix 6 x 45 mm or approved equivalent",["category_uncertain"],"UNX-6045"))).toBeNull();
  expect(buyerSpecificationGap(valid("Shellac Bottle 500 ml",["category_uncertain"]))).toBeNull();
  expect(buyerSpecificationGap(valid("Jute sack capacity 100 kg, 20 pcs",["category_uncertain"]))).toBeNull();
  expect(buyerSpecificationGap(valid("Unifix 6 x 45 mm",["governor_visual_source_needs_review","category_uncertain"]))).toBeNull();
  expect(buyerSpecificationGap(valid("Unifix 6 x 45 mm",["finish_source_mismatch"]))).toBeNull();
  expect(buyerSpecificationGap({...x.lines[4],missingFields:JSON.stringify(["lead time","unit price","stock"])})).toBeNull();
  const coveredByEquivalent = {
    inventoryStatus:"PARTIAL",quantityFromStock:1,inventoryCheckedAt:new Date(),stockIsStale:false,
    stockMatchStatus:"EQUIVALENT",matchedProductId:"fixture-approved-equivalent",sourcingStatus:"NOT_STARTED",
  };
  expect(supplierSearchEligibility({...x.lines[4],...coveredByEquivalent})).toMatchObject({eligible:true,fromStock:1,toSource:9});
  expect(supplierSearchEligibility({...x.lines[3],...coveredByEquivalent}).eligible).toBe(false);
});

it("skips supplier discovery for four held rows and denies an unowned historical RFQ freeze even for the independently ready sibling",async()=>{
  assertIsolatedTestEnvironment();
  const fetch = vi.fn().mockRejectedValue(new Error("External network denied in synthetic RFQ fixture"));
  vi.stubGlobal("fetch",fetch);
  const tenant=await rawDb.organization.create({data:{slug:"clarify-synthetic-"+randomUUID(),
    name:"Buyer workflow fixture",email:"sales@buyer.example",country:"AE",timezone:"Asia/Dubai",defaultCurrency:"AED"}});
  await runWithTenant({organizationId:tenant.id,source:"test"},async()=>{
    await db.sourcingPolicy.create({data:{organizationId:tenant.id,sourcingMode:"LEGACY_ENQUIRY",
      outreachEnabled:true,pausedAt:new Date(Date.now()-60_000)}});
    const x=fixture();
    const enquiry=await db.enquiry.create({data:{publicRef:"BOQ-SYNTH-1",rawText:fixtureBody,channel:"EMAIL",
      classification:"RFQ",currency:"AED",status:"NEEDS_REVIEW"}});
    const supplier=await db.supplier.create({data:{name:"Commercial valve specialist",email:"quotes@supplier.example",
      status:"ACTIVE",identityStatus:"VERIFIED",isDemo:false}});
    const lines=[];
    for (const {id: _id,...data} of x.lines) {
      const line=await db.enquiryItem.create({data:{...data,enquiryId:enquiry.id,
        inventoryStatus:"NONE",quantityFromStock:0,quantityToSource:data.quantity??undefined}});
      lines.push(line);
      // Even pre-existing candidate evidence cannot turn an unresolved row
      // into an RFQ. The ready sibling alone will retain its independent path.
      await db.sourcingCandidateEvidence.create({data:{enquiryId:enquiry.id,enquiryItemId:line.id,supplierId:supplier.id,
        supplierName:supplier.name,source:"INTERNAL_CATALOG",qualified:true,
        evidenceJson:JSON.stringify({capabilityText:line.description})}});
    }
    const held=lines.slice(0,4), ready=lines[4];
    const discovered=await discoverEnquiryLines(enquiry.id,{lineIds:held.map(line=>line.id)});
    expect(discovered.lines.map(row=>[row.lineNo,row.action,row.qualified.length])).toEqual([
      [1,"CLARIFY",0],[2,"CLARIFY",0],[3,"CLARIFY",0],[4,"CLARIFY",0],
    ]);
    for (const line of [ready,...held]) {
      // For the held rows inject old stale results to exercise the planner's
      // second readiness fence, independently of the new discovery hold.
      const resultJson=JSON.stringify({action:"DISCOVER",stockQty:0,toSource:line.quantity,qualified:[{
        supplierId:supplier.id,supplierName:supplier.name,supplierEmail:supplier.email,vendorType:"APPROVED",score:.95,
        sources:["INTERNAL_CATALOG"],evidence:[],
      }]});
      await db.sourcingDiscoveryLine.upsert({where:{enquiryId_enquiryItemId:{enquiryId:enquiry.id,enquiryItemId:line.id}},
        create:{enquiryId:enquiry.id,enquiryItemId:line.id,status:"DONE",resultJson},update:{status:"DONE",resultJson}});
    }
    const plan=await buildPlanPayload(enquiry.id);
    expect(plan.lines.map(line=>line.enquiryItemId)).toEqual([ready.id]);
    expect(plan.uncovered.map(row=>row.enquiryItemId)).toEqual(held.map(line=>line.id));
    // The pure planner still isolates the exact ready sibling. An old unowned
    // enquiry deliberately cannot freeze an actual native RFQ/outreach effect.
    await expect(freezeOutreachPlan(enquiry.id)).rejects.toThrow("SHORTLIST_SOURCE_OR_POLICY_CHANGED");
    expect(await db.sourcingMessage.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.supplierThread.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.sourcingOutreachPlan.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.outboundMessage.count({where:{organizationId:tenant.id}})).toBe(0);
    await expect(dispatchPendingForEnquiry(enquiry.id)).resolves.toMatchObject({attempted:0,sent:0});
    expect(getRecordedTransportMessages()).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });
},60_000);