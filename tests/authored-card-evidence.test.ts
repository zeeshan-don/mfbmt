import {passiveCardReason,readPassiveImageIntake} from "../src/lib/workflow/passiveImageIntake";
import { describe,expect,it } from "vitest";
import {observeAuthoredCardPacket,readMaterialCardObservation,passivePartialCard} from "../src/lib/workflow/authoredCardEvidence";

const text="Material No. ABC123 Material List.Socket insert, M8, 18MM\nUnit EA\nQty. grade S\nShelf life 0\nPurchase specification\nTHREAD SIZE: M8\nTHREAD LENGTH: 18MM\nMATERIAL: Steel\nPART NUMBER: R9";
const body="Please urgently provide quotation for the following.\nQty: 17 Nos\nThanks & Best Regards\nWorkshop";
function packet(messageId:string,bodyText:string){
 const attachmentId="a-"+messageId;
 return {enquiryId:"e-"+messageId,messageId,body:bodyText,attachments:[{id:attachmentId,messageId,sha256:"a".repeat(64),sizeBytes:900,filename:"photo.png"}],
  readings:[{attachmentId,originalBytesVerified:true,analysis:{text,format:"PNG",detectedMime:"image/png",ocrUsed:true,status:"OCR_USED",processingStatus:"PARTIAL",processingStage:"OCR",pageCount:1,
     metadata:{sizeBytes:900,frameCount:1,ocrConfidence:86}}}],roles:[],issues:[]};
}
describe("source-only observations from material-card OCR",()=>{
 it("retains only independently repeated technical field text inside one card",()=>{
   const card=readMaterialCardObservation(text);
   expect(card?.materialNumber).toBe("ABC123");
   expect(card?.corroboratedFields.map(f=>f.value)).toEqual(["M8","18MM"]);
   expect(card).not.toHaveProperty("quantity");expect(card).not.toHaveProperty("stock");expect(card).not.toHaveProperty("partNumber");
 });
 it("separates identical bytes in two requests; never fills a missing quantity or claims full coverage",()=>{
   const one=observeAuthoredCardPacket(packet("one",body));const two=observeAuthoredCardPacket(packet("two",body.replace("Qty: 17 Nos\n","")));
   expect(one?.authoredAmount).toEqual({scope:"BODY_ONLY",line:2,quote:"Qty: 17 Nos",value:17,unit:"Nos"});
   expect(two?.authoredAmount).toBeNull();expect(two?.observations[0].attachmentId).toBe("a-two");
   expect(one?.quantityAssociated).toBe(false);expect(two?.completeDemand).toBe(false);
 });
 it("rejects uncertain, mismatched, repeated, cached and cross-envelope readings",()=>{
   expect(readMaterialCardObservation(text.replace("18MM\nUnit","20MM\nUnit"))).toBeNull();
   expect(readMaterialCardObservation(text+"\nTHREAD SIZE: M9")).toBeNull();
   expect(readMaterialCardObservation(text+"\n"+text)).toBeNull();
   for(const mutate of [
     (p:ReturnType<typeof packet>)=>{p.readings[0].originalBytesVerified=false;},
     (p:ReturnType<typeof packet>)=>{p.attachments[0].messageId="another";},
     (p:ReturnType<typeof packet>)=>{p.readings[0].analysis.metadata.ocrConfidence=40;},
     (p:ReturnType<typeof packet>)=>{p.readings[0].analysis.metadata.frameCount=2;},
     (p:ReturnType<typeof packet>)=>{p.readings[0].analysis.metadata.sizeBytes=1;},
     (p:ReturnType<typeof packet>)=>{p.readings[0].analysis.ocrUsed=false;},
   ]){const p=packet("one",body);mutate(p);expect(observeAuthoredCardPacket(p)).toBeNull();}
 });
 it("keeps unassigned original companions; never treats their file size as a role",()=>{
   const p=packet("one",body);p.attachments.push({...p.attachments[0],id:"b",sha256:"b".repeat(64)});
   p.readings.push({...p.readings[0],attachmentId:"b",analysis:{...p.readings[0].analysis,text:"",ocrUsed:false}});
   expect(observeAuthoredCardPacket(p)?.unassignedAttachments).toEqual([{id:"b",sha256:"b".repeat(64)}]);
 });
});

describe("partially observed card never becomes a generic review suppression",()=>{
 const rationale="No sufficiently clear procurement schedule or technical-reference structure was found.";
 function p(){
  const base=packet("one",body);
  const a={...base.readings[0].analysis,metadata:{...base.readings[0].analysis.metadata,width:600,height:600}};
  return {...base,readings:[
   {...base.readings[0],analysis:a},
   {...base.readings[0],attachmentId:"b",analysis:{...a,status:"NEEDS_REVIEW",processingStatus:"NEEDS_REVIEW",processingStage:"NATIVE",ocrUsed:false,text:"",metadata:{...a.metadata,width:32,height:32,ocrConfidence:0}}}],
   attachments:[...base.attachments,{...base.attachments[0],id:"b",filename:"extra.png",sha256:"b".repeat(64)}],
   roles:[{sourceDocumentId:"a-one",filename:"photo.png",role:"UNKNOWN",decision:"REVIEW",rationale},{sourceDocumentId:"b",filename:"extra.png",role:"UNKNOWN",decision:"REVIEW",rationale}],
   issues:["photo.png: "+rationale,"extra.png: "+rationale]};
 }
 it("requires exact matching source records, current partial observation and no operational errors",()=>{
   const input=p(),card=observeAuthoredCardPacket(input),mark=passivePartialCard(input,card,input.body,"buyer");
   expect(mark?.kind).toBe("ATTACHMENT_CARD_OBSERVED");
   const record={id:input.enquiryId,status:"NEEDS_REVIEW",reviewReason:passiveCardReason};
   const stored=(m:unknown,c:unknown)=>({...record,extractedJson:JSON.stringify({argusImageIntakePending:m,argusCardEvidence:c})});
   expect(readPassiveImageIntake(stored(mark,card))).not.toBeNull();
   expect(readPassiveImageIntake(stored(mark,{...card,messageId:"other"}))).toBeNull();
   expect(readPassiveImageIntake(stored(mark,{...card,unassignedAttachments:[]}))).toBeNull();
   for(const change of [(v:ReturnType<typeof p>)=>{v.issues.push("quota");},(v:ReturnType<typeof p>)=>{v.readings[1].analysis.status="FAILED";},
     (v:ReturnType<typeof p>)=>{v.roles[0].decision="READ_DEMAND";},(v:ReturnType<typeof p>)=>{v.readings[1].analysis.text="20 pcs";}]){
     const v=p();change(v);expect(passivePartialCard(v,observeAuthoredCardPacket(v),v.body,"buyer")).toBeNull();
   }
 });
});
