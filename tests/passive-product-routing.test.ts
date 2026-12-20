import {describe,it,expect} from "vitest";
import {passiveProductRouting,hasPassiveProductRouting,passiveProductReviewReason} from "../src/lib/workflow/passiveProductRouting";
const source={key:"r",description:"DIN 931 M12 bolt",quantity:25,unit:"pcs",sourceDocumentId:"email",rowNumber:4};
const line={sourceKey:"r",specSource:"EXTRACTED",description:source.description,quantity:25,unit:"PCS",
  extractedJson:JSON.stringify({procurementEvidence:source, procurementIssues:["category_uncertain"]})};
const good={enquiryId:"test",messageId:"email",autonomous:true,knownBuyer:true,fullyRead:true,independentHold:false,requiresReview:true,sources:[source],lines:[line]};
describe("passive product routing is not a send or purchase approval",()=>{
 it("accepts optional gaps and preserves contradictory technical fields as internal holds",()=>{
  expect(passiveProductRouting(good)).toEqual({version:1,enquiryId:"test",messageId:"email",lineCount:1,status:"NEEDS_REVIEW"});
  const conflicted={...line,extractedJson:JSON.stringify({procurementEvidence:source,rowReview:{flags:["technical_conflict:overallLength"]}})};
  expect(passiveProductRouting({...good,lines:[conflicted]})?.status).toBe("NEEDS_REVIEW");
  expect(passiveProductRouting({...good,requiresReview:false})?.status).toBe("READY");
 });
 it("keeps source, protocol, confidence and independent operational failures visible",()=>{
  for(const input of [{...good,fullyRead:false},{...good,independentHold:true},{...good,knownBuyer:false},
    {...good,autonomous:false},{...good,sources:[source,source],lines:[line,line]},{...good,lines:[{...line,quantity:24}]},
    {...good,lines:[{...line,extractedJson:"null"}]},{...good,lines:[{...line,specSource:"MANUAL"}]},
    {...good,lines:[{...line,extractedJson:JSON.stringify({procurementEvidence:source,rowReview:{flags:["governor_read_failed"]}})}]}]) expect(passiveProductRouting(input)).toBeNull();
 });
 it("keeps original roll/pack codes as packaging evidence without allowing a conversion or arbitrary codes",()=>{
  for(const token of ["PAC","ROL"]) {
    const raw={...source,unit:null,filename:"Email body",issues:["unit_missing_or_invalid"],fields:{unit:{address:"C4",value:token}}};
    const persisted={...line,unit:token,extractedJson:JSON.stringify({procurementEvidence:raw,procurementIssues:["unit_missing_or_invalid"]})};
    expect(passiveProductRouting({...good,sources:[raw],lines:[persisted]})?.status).toBe("NEEDS_REVIEW");
    for(const bad of [{...raw,fields:{unit:{address:"C9",value:token}}},{...raw,fields:{unit:{address:"C4",value:"ZZZ"}}},
        {...raw,issues:["unit_conflict","unit_missing_or_invalid"]},{...raw,fields:{unit:{value:token,address:""}}}]) {
      expect(passiveProductRouting({...good,sources:[bad],lines:[persisted]})).toBeNull();
    }
    expect(passiveProductRouting({...good,sources:[raw],lines:[{...persisted,unit:"pcs"}]})).toBeNull();
  }
 });
 it("retains a set's structural assembly flag as a hold, without making individual pieces matching evidence",()=>{
  const s={...source,unit:"set"};
  const l={...line,unit:"SET",extractedJson:JSON.stringify({procurementEvidence:s,rowReview:{flags:["structural_fastener_assembly_verification"]}})};
  expect(passiveProductRouting({...good,sources:[s],lines:[l]})?.status).toBe("NEEDS_REVIEW");
  expect(passiveProductRouting({...good,lines:[{...line,extractedJson:JSON.stringify({procurementEvidence:source,rowReview:{flags:["structural_fastener_assembly_verification"]}})}]})).toBeNull();
 });
 it("requires every retained technical note to match its current source cell, without promoting it to a product attribute",()=>{
  const s={...source,filename:"Email body",otherFields:{"External note":{address:"E4",value:";Item text: keep both stated lengths 240 mm and 200 mm."}}};
  for(const [copied,pass] of [[s,true],[{...s,otherFields:{}},false],[{...s,otherFields:{"External note":{address:"E5",value:s.otherFields["External note"].value}}},false],[{...s,otherFields:{"External note":{address:"E4",value:";Item text: 240 mm"}}},false]] as const){
    const l={...line,extractedJson:JSON.stringify({procurementEvidence:copied})};
    expect(Boolean(passiveProductRouting({...good,retainedIndexedNotes:true,sources:[s],lines:[l]}))).toBe(pass);
  }
 });
 it("declines malformed retained unit evidence without breaking intake",()=>{
  for(const unit of [true, 1, {}, [], null, undefined]) {
    const malformed={...line,extractedJson:JSON.stringify({procurementEvidence:{...source,unit}})};
    expect(passiveProductRouting({...good,lines:[malformed]})).toBeNull();
  }
 });
 it("rejects old, malformed, copied or superseded routing records",()=>{
  const record={id:"test",status:"NEEDS_REVIEW",reviewReason:passiveProductReviewReason,extractedJson:JSON.stringify({argusProductRouting:passiveProductRouting(good)})};
  expect(hasPassiveProductRouting(record)).toBe(true);
  for(const bad of [{...record,id:"other"},{...record,status:"READY"},{...record,reviewReason:"operational fault"},{...record,extractedJson:"x"},{...record,extractedJson:"null"}]) expect(hasPassiveProductRouting(bad)).toBe(false);
 });
});