import { describe,expect,it } from "vitest";
import {observeAuthoredCardPacket,readMaterialCardObservation} from "../src/lib/workflow/authoredCardEvidence";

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
