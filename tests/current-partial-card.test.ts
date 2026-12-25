import {createHash} from "node:crypto";
import {describe,expect,it,vi} from "vitest";
const mocks=vi.hoisted(()=>({policy:vi.fn(),sources:vi.fn()}));
vi.mock("../src/lib/db",()=>({db:{sourcingPolicy:{findFirst:mocks.policy},enquiry:{findMany:mocks.sources}}}));
import {currentPartialCardIds} from "../src/lib/enquiries/current-partial-card";
import {passiveCardReason} from "../src/lib/workflow/passiveImageIntake";
const body="Please quote attached.";
const sha="a".repeat(64), file={id:"a",messageId:"m",sha256:sha,sizeBytes:100,processingStatus:"PARTIAL",metadataJson:JSON.stringify({frameCount:1,sizeBytes:100,ocrConfidence:88})};
const m={id:"m",channel:"EMAIL",direction:"INBOUND",classification:"RFQ",processingStatus:"NEEDS_REVIEW",bodyRetained:true,body,fromAddress:"buyer@work.test",rawMeta:"{}"};
const source={id:"e",Message:m,contact:{id:"c",kind:"CUSTOMER",email:"buyer@work.test"},attachments:[file]};
const partial={version:1,kind:"ATTACHMENT_CARD_OBSERVED",contactId:"c",enquiryId:"e",messageId:"m",sourceBodySha:createHash("sha256").update(body).digest("hex"),attachments:[{id:file.id,sha256:sha,sizeBytes:100,confidence:88,processingStatus:"PARTIAL"}]};
const observation={version:1,kind:"UNASSIGNED_IMAGE_CARD_EVIDENCE",enquiryId:"e",messageId:"m",completeDemand:false,quantityAssociated:false,observations:[{attachmentId:"a",sha256:sha}],unassignedAttachments:[]};
const record={id:"e",status:"NEEDS_REVIEW",channel:"EMAIL",classification:"RFQ",contactId:"c",items:[],reviewReason:passiveCardReason,extractedJson:JSON.stringify({argusCardEvidence:observation,argusImageIntakePending:partial})};
describe("current-source-only passive card presentation",()=>{
 it("does not hide an actionable event after the original, hash, policy, buyer or source status changes",async()=>{
  mocks.policy.mockResolvedValue({commercialWorkflow:"OWNER_APPROVAL"});mocks.sources.mockResolvedValue([source]);
  expect(await currentPartialCardIds([record])).toEqual(new Set(["e"]));
  for(const edited of [{...source,Message:{...m,body:"Other request"}},{...source,contact:{...source.contact,kind:"SUPPLIER"}},
   {...source,Message:{...m,rawMeta:JSON.stringify({authoredInlineAttachmentAmbiguous:true})}},
   {...source,Message:{...m,fromAddress:"somebody@work.test"}},{...source,attachments:[{...file,sha256:"b".repeat(64)}]},
   {...source,attachments:[{...file,processingStatus:"FAILED"}]},{...source,attachments:[]}]){
    mocks.sources.mockResolvedValue([edited]);expect((await currentPartialCardIds([record])).size).toBe(0);
  }
  mocks.sources.mockResolvedValue([source]);mocks.policy.mockResolvedValue({commercialWorkflow:"LEGACY_ENQUIRY"});
  expect((await currentPartialCardIds([record])).size).toBe(0);
 });
});
