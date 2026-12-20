import {describe,expect,it} from "vitest";
import {hasPassiveImageIntake, passiveImageIntake, passiveImageReason, readPassiveImageIntake, shortImageQuoteRequest} from "../src/lib/workflow/passiveImageIntake";
import {enquiryNextStep} from "../src/lib/enquiries/workspace";
const file={id:"image-1",messageId:"msg",sha256:"a".repeat(64),filename:"img.png",sizeBytes:100};
const photo={attachmentId:file.id,originalBytesVerified:true,analysis:{format:"PNG",detectedMime:"image/png",pageCount:1,text:"",
  processingStatus:"NEEDS_REVIEW",metadata:{imageReaderState:"OCR_DISABLED",frameCount:1,width:800,height:250,sizeBytes:100}}};
const role={sourceDocumentId:file.id,filename:file.filename,role:"UNKNOWN",decision:"REVIEW",rationale:"No demand role"};
const fixture={enquiryId:"e",messageId:"msg",body:"Dear sir ,\nPlease send quote\n[cid:image001.png@1234.5]",attachments:[file],
  readings:[photo],roles:[role],issues:["img.png: No demand role"]};
describe("passive attachment intake is an evidence wait, never a product or approval",()=>{
 it("accepts only current image-only intent, unassigned original hash and disabled OCR state",()=>{
  const p=passiveImageIntake(fixture);
  expect(p).toEqual({version:1,kind:"ATTACHMENT_NOT_READ",enquiryId:"e",messageId:"msg",attachments:[{id:file.id,sha256:file.sha256}]});
  const row={id:"e",status:"NEEDS_REVIEW",reviewReason:passiveImageReason,extractedJson:JSON.stringify({argusImageIntakePending:p})};
  expect(hasPassiveImageIntake(row,0)).toBe(true);
  expect(hasPassiveImageIntake(row,1)).toBe(false);
  for(const invalid of [{...row,id:"another"},{...row,status:"READY"},{...row,extractedJson:"null"},{...row,reviewReason:"A provider failed"}]) expect(readPassiveImageIntake(invalid)).toBeNull();
  const next={status:"NEEDS_REVIEW",passiveImage:true,productCount:0,productBlockers:0,sourcingBlockers:0,
    hasProspectiveSuppliers:false,searchPending:false,allCovered:false};
  expect(enquiryNextStep(next).title).toBe("Attachment not read yet");
  expect(enquiryNextStep({...next,approvalTab:"selling-price"}).title).toBe("Review the customer quotation");
 });
 it.each(["Subject: RFQ\nFor reference only.", "Kind reminder\nPlease send quote", "Please send quote\nQty: 20 NOS",
  "Please send quote\nUse the third line of the catalogue", "Please send quote\n[image: request]", "Thanks for ordering; below is our quote"])
 ("does not infer current image-only demand from unrelated or richer content",body=>expect(shortImageQuoteRequest(body)).toBe(false));
 it("fails open to operational review for non-closure, true errors, unsafe bytes or previously processed evidence",()=>{
  for(const input of [{...fixture,attachments:[{...file,messageId:"quoted-thread"}]},
    {...fixture,readings:[{...photo,originalBytesVerified:false}]},
    {...fixture,readings:[{...photo,analysis:{...photo.analysis,declaredMimeMismatch:true}}]},
    {...fixture,readings:[{...photo,analysis:{...photo.analysis,metadata:{...photo.analysis.metadata,imageReaderState:"OCR_ERROR"}}}]},
    {...fixture,readings:[{...photo,analysis:{...photo.analysis,text:"known product"}}]},
    {...fixture,readings:[{...photo,analysis:{...photo.analysis,metadata:{...photo.analysis.metadata,frameCount:2}}}]},
    {...fixture,readings:[{...photo,analysis:{...photo.analysis,metadata:{...photo.analysis.metadata,sizeBytes:999}}}]},
    {...fixture,roles:[{...role,role:"PROCUREMENT_DEMAND",decision:"READ_DEMAND"}]},
    {...fixture,issues:[...fixture.issues,"Graph timeout"]},
    {...fixture,roles:[{...role,sourceDocumentId:"another"}]}]) expect(passiveImageIntake(input)).toBeNull();
 });
});
