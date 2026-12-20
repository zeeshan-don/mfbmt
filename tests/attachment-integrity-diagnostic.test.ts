import { describe, expect, it } from "vitest";
import { attachmentIntegrityDetail, attachmentIntegrityTitle, currentAttachmentIntegrityDiagnostic, proveAttachmentIntegrityDiagnostic,
  readAttachmentIntegrityDiagnostic } from "../src/lib/workflow/attachmentIntegrityDiagnostic";
import { passiveImageIntake } from "../src/lib/workflow/passiveImageIntake";
import { enquiryNextStep } from "../src/lib/enquiries/workspace";

const RFQ="Dear team,\nPlease send quote";
function fixture(){
  const input={
    enquiryId:"enq",messageId:"msg",contactId:"known-buyer",body:RFQ,originalBody:RFQ,
    attachments:[
      {id:"observed",messageId:"msg",sha256:"a".repeat(64),sizeBytes:4000,filename:"one.png"},
      {id:"unverified",messageId:"msg",sha256:"b".repeat(64),sizeBytes:7000,filename:"two.png"},
    ],
    readings:[
      {attachmentId:"observed",originalBytesVerified:true,analysis:{format:"PNG",pageCount:1,text:"",tables:[],images:[],
        processingStatus:"NEEDS_REVIEW",detectedMime:"image/png",extensionMismatch:false,declaredMimeMismatch:false,
        metadata:{width:551,height:228,sizeBytes:4000,frameCount:1 as number|null,imageReaderState:"OCR_DISABLED"}}},
      {attachmentId:"unverified",originalBytesVerified:true,analysis:{format:"PNG",pageCount:1,text:"",tables:[],images:[],
        processingStatus:"NEEDS_REVIEW",detectedMime:"image/png",extensionMismatch:false,declaredMimeMismatch:false,
        metadata:{width:356,height:330,sizeBytes:7000,frameCount:null as number|null,imageReaderState:"OCR_DISABLED"}}},
    ],
    roles:[
      {sourceDocumentId:"observed",filename:"one.png",role:"UNKNOWN",decision:"REVIEW",rationale:"Unassigned"},
      {sourceDocumentId:"unverified",filename:"two.png",role:"UNKNOWN",decision:"REVIEW",rationale:"Unassigned"},
    ],
    issues:["one.png: Unassigned","two.png: Unassigned"],
  };
  const proof=proveAttachmentIntegrityDiagnostic(input);
  const record={id:"enq",channel:"EMAIL",classification:"RFQ",contactId:"known-buyer",status:"NEEDS_REVIEW",reviewReason:attachmentIntegrityDetail,
    extractedJson:JSON.stringify({argusAttachmentIntegrityDiagnostic:proof})};
  const message={id:"msg",channel:"EMAIL",direction:"INBOUND",classification:"RFQ",body:RFQ,bodyRetained:true,
    processingStatus:"NEEDS_REVIEW",fromAddress:"buyer@example.invalid",rawMeta:null as string|null};
  const contact={id:"known-buyer",email:"buyer@example.invalid",kind:"CUSTOMER"};
  const files=input.attachments.map((a,i)=>({...a,processingStatus:"NEEDS_REVIEW",metadataJson:JSON.stringify(input.readings[i].analysis.metadata)}));
  return {input,proof,record,message,contact,files};
}

describe("unverified original attachment is operational evidence, not a product request",()=>{
  it("binds precisely one structural failure, not its readable sibling or pending-image state",()=>{
    const {input,proof,record,message,contact,files}=fixture();
    expect(proof?.files.map(f=>f.structure)).toEqual(["SINGLE_FRAME","UNVERIFIED"]);
    expect(passiveImageIntake(input)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,message,contact,files,true)).toEqual(proof);
    expect(proof).toMatchObject({kind:"ATTACHMENT_INTEGRITY_UNVERIFIED",bodySha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
  });
  it.each([
    "whole bytes not verified","replacement sender MIME","candidate actually read","non-OCR provider failure","authored amounts","other unresolved reason",
    "no structure failure","both files unverifiable","cross-message file","stored-size disagreement",
  ])("does not downgrade a different condition: %s",rule=>{
    const {input}=fixture();
    if(rule==="whole bytes not verified")input.readings[1].originalBytesVerified=false;
    if(rule==="replacement sender MIME")input.readings[1].analysis.declaredMimeMismatch=true;
    if(rule==="candidate actually read")input.readings[0].analysis.text="Part";
    if(rule==="non-OCR provider failure")input.readings[1].analysis.metadata.imageReaderState="VISION_PROVIDER_FAILURE";
    if(rule==="authored amounts")input.originalBody=RFQ+"\n15 SET";
    if(rule==="other unresolved reason")input.issues[1]="A different source was not fetched";
    if(rule==="no structure failure")input.readings[1].analysis.metadata.frameCount=1;
    if(rule==="both files unverifiable")input.readings[0].analysis.metadata.frameCount=null;
    if(rule==="cross-message file")input.attachments[1].messageId="unrelated";
    if(rule==="stored-size disagreement")input.readings[1].analysis.metadata.sizeBytes--;
    expect(proveAttachmentIntegrityDiagnostic(input)).toBeNull();
  });
  it("cannot suppress the queue for a stale body or file, failed provider, unknown buyer, or manual workflow",()=>{
    const {record,message,contact,files}=fixture();
    expect(readAttachmentIntegrityDiagnostic(record)).not.toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,1,message,contact,files,true)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,message,contact,files,false)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic({...record,channel:"MANUAL"},0,message,contact,files,true)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,{...message,body:RFQ+"\n[cid:a@example.invalid]"},contact,files,true)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,{...message,processingStatus:"FAILED"},contact,files,true)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,{...message,rawMeta:JSON.stringify({attachmentFetchIncomplete:true})},contact,files,true)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,message,{...contact,email:"changed@example.invalid"},files,true)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,message,contact,[files[0],{...files[1],sha256:"c".repeat(64)}],true)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,message,contact,[files[0],{...files[1],processingStatus:"FAILED"}],true)).toBeNull();
    expect(currentAttachmentIntegrityDiagnostic(record,0,message,contact,[files[0],{...files[1],metadataJson:"null"}],true)).toBeNull();
  });
  it("shows the integrity diagnostic without preempting final approvals",()=>{
    const input={status:"NEEDS_REVIEW",attachmentIntegrity:{title:attachmentIntegrityTitle,detail:attachmentIntegrityDetail},
      productCount:0,productBlockers:0,sourcingBlockers:0,hasProspectiveSuppliers:false,searchPending:false,allCovered:false};
    expect(enquiryNextStep(input)).toEqual({...input.attachmentIntegrity,tab:"products",action:"View attachment status"});
    expect(enquiryNextStep({...input,approvalTab:"selling-price"}).title).toBe("Review the customer quotation");
  });
});
