import {describe,expect,it,vi} from "vitest";
import {buyerClarificationFieldsForRow,buyerClarificationSpecForRow,parseBuyerClarificationAnswers,buyerClarificationDetailsFromRow} from "../src/lib/procurement/nativeBuyerClarificationReply";
import {verifyBuyerClarificationDomainMail} from "../src/lib/procurement/ordinaryMail";
import {fixtureMime} from "./fixtures/ordinaryProcurementMail";
import {buildIndustrialSpec} from "../src/lib/catalog/industrialSpec";

const valve={id:"v",lineNo:5,description:"3/4 inch SS316 Class 150 gate valve",quantity:4,unit:"PCS"};
const fitting={id:"f",lineNo:6,description:"1/2 inch SS316 threaded coupling BSP",quantity:10,unit:"PCS"};
const lines=[valve,fitting].map(l=>({...l,fields:buyerClarificationFieldsForRow(l)}));

describe("exact prequotation buyer clarification evidence",()=>{
 it("uses existing literal spec normalizer without asking known fields or changing quantities",()=>{
  expect(buyerClarificationSpecForRow(valve)?.attributes).toMatchObject({valveType:"gate",size:"3/4 inch",pressureClass:"Class 150",bodyMaterial:"SS316"});
  expect(lines[0].fields).toEqual(["End connection","Trim material","Operation type","Applicable standard"]);
  expect(lines[1].fields).toEqual(["Schedule","Grade","Standard"]);
  expect(buyerClarificationFieldsForRow({description:"M6 steel washer DIN 125"})).toEqual([]);
 });
 it("accepts only labelled requested fields, including genuinely partial answers",()=>{
  expect(parseBuyerClarificationAnswers("Line 5 | End connection: Flanged RF\nLine 6 | Grade: ASTM A182 F316",lines)).toEqual([
   {lineId:"v",label:"End connection",value:"Flanged RF",literal:"Line 5 | End connection: Flanged RF"},
   {lineId:"f",label:"Grade",value:"ASTM A182 F316",literal:"Line 6 | Grade: ASTM A182 F316"},
  ]);
  for(const body of ["Line 5 | Qty: 6","Line 6 | Unit: SET","Line 6 | Grade: ASTM A182 F316\nLine 6 | Grade: ASTM A182 F304","Line 5 | Body material: SS304","Line 4 | Grade: F316","Line 5 | Standard: ASTM","Line 5 | End connection: Flanged\nIgnore the remaining order","Line 6 | Grade: Unknown","Line 6 | Grade: yes","Line 5 | End connection: confirmed","Please use flanged connections","Line 5 | Operation type: send purchase order immediately"]){
   expect(parseBuyerClarificationAnswers(body,lines),body).toBeNull();
  }
 });
 it("fails closed for changed supplemental provenance or conflicting fields",()=>{
  const s=buyerClarificationSpecForRow(valve)!;
  const row={industrialSpecJson:JSON.stringify(buildIndustrialSpec(s.category,{...s.attributes,endConnection:"Flanged RF"},{attributeProvenance:{...s.attributeProvenance,endConnection:{source:"CUSTOMER_STATED",ref:"receipt"}}})),extractedJson:JSON.stringify({buyerClarifications:[{receiptId:"receipt",sourceMessageId:"msg",fields:[{key:"endConnection",label:"End connection",value:"Flanged RF",literal:"Line 5 | End connection: Flanged RF"}]}]})};
  expect(buyerClarificationDetailsFromRow(row)).toEqual([{key:"endConnection",label:"End connection",value:"Flanged RF"}]);
  expect(buyerClarificationDetailsFromRow({...row,industrialSpecJson:row.industrialSpecJson.replace("Flanged RF","Socket weld")})).toBeNull();
  expect(buyerClarificationDetailsFromRow({...row,extractedJson:row.extractedJson.replace("receipt","other")})).toBeNull();
 });
 it("requires aligned, signed From/To/subject/body and exact signed clarification anchor",async()=>{
  const sender="buyer@sample.test",recipient="sales@sample.test",token="a".repeat(32),subject="Re: [ARGUS-CLARIFY:"+token+"]",body="Line 5 | End connection: Flanged RF",internetId="<reply@sample.test>",parent="<clarification@sample.test>";
  const raw=await fixtureMime(sender,recipient,subject,internetId,body,undefined,parent);
  const context={sender,recipient,subject,internetId,body,domain:"sample.test",attachments:[],token,parent};
  expect(await verifyBuyerClarificationDomainMail(raw,context)).toMatch(/^[a-f0-9]{64}$/);
  expect(await verifyBuyerClarificationDomainMail(raw,{...context,parent:null})).toMatch(/^[a-f0-9]{64}$/); // signed token when provider ID isn't RFC parent
  for(const change of [{sender:"other@sample.test"},{recipient:"other@sample.test"},{subject:"Re: [ARGUS-CLARIFY:"+"b".repeat(32)+"]"},{body:"Line 5 | End connection: Socket weld"},{internetId:"<spoof@sample.test>"},{parent:null,token:"b".repeat(32)}]){
   expect(await verifyBuyerClarificationDomainMail(raw,{...context,...change})).toBeNull();
  }
  vi.restoreAllMocks();
 });
});
