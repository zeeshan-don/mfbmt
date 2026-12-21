import {describe,expect,it} from "vitest";
import {proveAuthoredSingleCardDemand} from "../src/lib/workflow/singleCardDemand";
const title="Hex Bolt M8X18MM SS316 DIN 933",sha="a".repeat(64);
const body=["Please quote the following:","Material No: MW123","Description: "+title,"Qty: 17 Nos","Attachment: item-card.png"].join("\n");
const raw=["Material No. MW123 Material List. "+title,"Description: "+title,"Unit: EA","End of material card."].join("\n");
function make(){
 return {messageId:"m",body,attachments:[{id:"a",messageId:"m",filename:"item-card.png",sha256:sha,sizeBytes:789}],
   readings:[{attachmentId:"a",originalBytesVerified:true,analysis:{text:raw,format:"PNG",detectedMime:"image/png",pageCount:1,
   ocrUsed:true,status:"OCR_USED",processingStatus:"PARTIAL",processingStage:"OCR",unreadable:false,metadata:{sizeBytes:789,width:1024,height:425,ocrConfidence:94,frameCount:1}}}]};
}
describe("named card identity and body quantity are not interchangeable",()=>{
 it("retains exact authored count and its line plus original file identity without treating the material master as supplier part number",()=>{
  const p=proveAuthoredSingleCardDemand(make());
  expect(p?.table.rows[0].cells).toEqual([title,"17","Nos"]);
  expect(p?.card).toMatchObject({id:"a",sha256:sha,materialNumber:"MW123",amountSourceLine:4,roleSourceLine:5});
 });
 it("never uses the card unit, absent scope, another file or a neighbouring request to fill missing demand",()=>{
  for(const mutate of [
   (p:ReturnType<typeof make>)=>{p.body=p.body.replace("Qty: 17 Nos\n","");},
   (p:ReturnType<typeof make>)=>{p.body=p.body+"\n20 pcs";},
   (p:ReturnType<typeof make>)=>{p.body=p.body.replace("17 Nos","17/20 Nos");},
   (p:ReturnType<typeof make>)=>{p.body=p.body.replace("item-card.png","other.png");},
   (p:ReturnType<typeof make>)=>{p.body=p.body.replace("MW123","MW124");},
   (p:ReturnType<typeof make>)=>{p.body=p.body.replace("17 Nos","17 Sets");},
   (p:ReturnType<typeof make>)=>{p.attachments.push({...p.attachments[0],id:"extra"});},
   (p:ReturnType<typeof make>)=>{p.attachments[0].messageId="another-thread";},
   (p:ReturnType<typeof make>)=>{p.readings[0].analysis.text=p.readings[0].analysis.text.replace("End of material card.","");},
   (p:ReturnType<typeof make>)=>{p.readings[0].analysis.text=p.readings[0].analysis.text+"\nGrade 12.9 required";},
   (p:ReturnType<typeof make>)=>{p.readings[0].analysis.text=p.readings[0].analysis.text.replace("Description: "+title,"Description: "+title.replace("M8","M9"));},
   (p:ReturnType<typeof make>)=>{p.readings[0].originalBytesVerified=false;},
   (p:ReturnType<typeof make>)=>{p.readings[0].analysis.metadata.frameCount=2;},
   (p:ReturnType<typeof make>)=>{p.readings[0].analysis.metadata.ocrConfidence=70;},
  ]){const p=make();mutate(p);expect(proveAuthoredSingleCardDemand(p)).toBeNull();}
 });
});
