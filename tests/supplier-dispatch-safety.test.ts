import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { nativeFrozenRfqFixture } from "./fixtures/nativeRfqDraft";
import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";
import { getRecordedTransportMessages, resetRecordedTransportMessages, configureRecordingTransport, getRecordingProviderReceipts } from "../src/lib/unattended/transport";
import { isActiveV2Case } from "../src/lib/procurement/activeCaseOwnership";
import { dispatchPendingForEnquiry } from "../src/lib/unattended/planning";
import { createHash, randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { consolidatedRfqSupplierIsEligible, verifiedSupplierDispatchAttachments } from "../src/lib/unattended/supplierDispatchSafety";

const baseSupplier = { status: "ACTIVE", isDemo: false, doNotContact: false, bouncedAt: null as Date | null,
  email: "rfq@vendor.example", contacts: [{ email: "procurement@vendor.example" }] };
const baseRecipient = { queuedRecipient: " RFQ@Vendor.Example ", pinnedBatchRecipient: "rfq@vendor.example",
  batchStatus: "QUEUED", supplier: baseSupplier, excluded: [] as string[] };

describe("consolidated RFQ current supplier and exact recipient", () => {
  it("permits a still-authorized pinned contact case-insensitively", () => {
    expect(consolidatedRfqSupplierIsEligible(baseRecipient)).toBe(true);
  });
  it.each([
    { doNotContact: true }, { status: "BLOCKED" }, { status: "INACTIVE" },
    { bouncedAt: new Date("2026-01-01") }, { isDemo: true },
    { email: "replacement@vendor.example" },
    { email: "replacement@vendor.example", contacts: [{ email: "rfq@vendor.example" }] },
  ])("blocks a currently disallowed or replaced supplier contact (%j)", (changes) => {
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, supplier: { ...baseSupplier, ...changes } })).toBe(false);
  });
  it("blocks excluded addresses, including a supplier address not selected to send", () => {
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, excluded: ["RFQ@vendor.example"] })).toBe(false);
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, excluded: ["procurement@vendor.example"] })).toBe(false);
  });
  it("refuses a newly pinned address, a closed batch and a missing supplier", () => {
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, pinnedBatchRecipient: "procurement@vendor.example" })).toBe(false);
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, batchStatus: "CANCELLED" })).toBe(false);
    expect(consolidatedRfqSupplierIsEligible({ ...baseRecipient, supplier: null })).toBe(false);
  });
});

describe("queued supplier attachment manifest", () => {
  const filename = "rfq.xlsx";
  const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const path = "fixture/org/workbook";
  const body = "A spreadsheet with editable quotation columns is attached. Please reply with the completed workbook.";
  let bytes: Buffer;
  let attachmentsJson: string;
  let storageRow: { filename: string; contentType: string; sizeBytes: number; storagePath: string; sha256: string };
  beforeAll(async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("RFQ").addRow(["Item", "Quantity", "Quote"]);
    bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    storageRow = { filename, contentType, sizeBytes: bytes.length, storagePath: path,
      sha256: createHash("sha256").update(bytes).digest("hex") };
    attachmentsJson = JSON.stringify([{ filename, contentType, size: bytes.length }]);
  });

  const read = () => vi.fn().mockImplementation(async (requested: string) => {
    if (requested !== path) throw new Error("Not found");
    return bytes;
  });
  const input = () => ({ body, html: null, companyRfq: true, attachmentsJson,
    attachmentStorageJson: JSON.stringify([storageRow]) });

  it("passes only the unchanged queued workbook bytes to transport preparation", async () => {
    const load = read();
    await expect(verifiedSupplierDispatchAttachments(input(), load)).resolves.toMatchObject({ ok: true,
      attachments: [{ filename, contentType, content: bytes }],
      attachmentHashes: [{ filename, sha256: storageRow.sha256, size: bytes.length }] });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(path);
  });

  it("never sends cover-note-only when both attachment records disappear", async () => {
    const load = read();
    await expect(verifiedSupplierDispatchAttachments({ ...input(), attachmentsJson: "[]", attachmentStorageJson: "[]" }, load))
      .resolves.toMatchObject({ ok: false, supplierSafetyHold: true, reason: expect.stringContaining("promised workbook") });
    expect(load).not.toHaveBeenCalled();
  });

  it("permits a genuine company inline RFQ when no workbook was ever promised", async () => {
    await expect(verifiedSupplierDispatchAttachments({ ...input(), body: "You may reply in the email body or with a spreadsheet.",
      attachmentsJson: "[]", attachmentStorageJson: "[]" }, read())).resolves.toEqual({ ok: true, attachments: [], attachmentHashes: [] });
  });

  it("blocks missing metadata, malformed JSON, changed file type, and missing storage path", async () => {
    for (const attachmentStorageJson of ["[]", "malformed", "[null]", JSON.stringify([{ ...storageRow, contentType: "text/plain" }]),
      JSON.stringify([{ ...storageRow, storagePath: "" }])]) {
      const load = read();
      await expect(verifiedSupplierDispatchAttachments({ ...input(), attachmentStorageJson }, load))
        .resolves.toMatchObject({ ok: false, supplierSafetyHold: true });
      expect(load).not.toHaveBeenCalled();
    }
  });

  it.each(["ENOENT", "EACCES"])("blocks missing or unreadable workbook bytes (%s)", async (failure) => {
    await expect(verifiedSupplierDispatchAttachments(input(), vi.fn().mockRejectedValue(new Error(failure))))
      .resolves.toMatchObject({ ok: false, supplierSafetyHold: true, reason: expect.stringContaining("missing or unreadable") });
  });

  it("blocks replaced bytes even if file size has not changed", async () => {
    const altered = Buffer.from(bytes);
    altered[0] = altered[0]! ^ 0x01;
    await expect(verifiedSupplierDispatchAttachments(input(), vi.fn().mockResolvedValue(altered)))
      .resolves.toMatchObject({ ok: false, supplierSafetyHold: true, reason: expect.stringContaining("changed") });
  });
});

// The historical threadless COMPANY_ROUNDS workflow is no longer executable.
// The immutable old characterization is tracked in removed-history.json.
// Exercise identical business boundaries through the actual connected Sales
// intake, V2 case, exact shortlist freeze, linked ledger and recording transport.
const reviewMocks=vi.hoisted(()=>({enabled:vi.fn(),review:vi.fn(),supervise:vi.fn()}));
vi.mock("../src/lib/ai/governor",async original=>({
  ...await original<typeof import("../src/lib/ai/governor")>(),
  governorEnabled:reviewMocks.enabled,
}));
vi.mock("../src/lib/unattended/outboundGovernor",async original=>({
  ...await original<typeof import("../src/lib/unattended/outboundGovernor")>(),
  verifyOutboundDraft:reviewMocks.review,
}));
vi.mock("../src/lib/supervisor",async original=>({
  ...await original<typeof import("../src/lib/supervisor")>(),
  supervise:reviewMocks.supervise,
}));

describe("native exact grouped RFQ dispatch after Governor's decision",()=>{
  it.each(["unchanged","dnc","disabled","address","exclusion","source","evidence","bytes","manifest","governor-hold"] as const)(
    "records only the exact current authorized native draft: %s",async mode=>{
      assertIsolatedTestEnvironment();
      vi.clearAllMocks();
      reviewMocks.enabled.mockReturnValue(false);
      reviewMocks.supervise.mockResolvedValue(undefined);
      resetRecordedTransportMessages();
      configureRecordingTransport(null);
      const org=(await rawDb.organization.create({data:{slug:"native-dispatch-safety-"+randomUUID(),name:"Native dispatch safety fixture",country:"AE",timezone:"Asia/Dubai",defaultCurrency:"AED"}})).id;
      try{
        await runWithTenant({organizationId:org,source:"test"},async()=>{
          const f=await nativeFrozenRfqFixture(org);
          const original=await db.sourcingMessage.findUniqueOrThrow({where:{id:f.messageId}});
          const originalLedger=await f.ledger();
          expect(original.status).toBe("QUEUED");
          expect(originalLedger).toMatchObject({status:"PENDING",attempts:0,providerMessageId:null});
          expect(await db.$transaction(tx=>isActiveV2Case(tx,org,f.enquiryId))).toBe(true);
          expect(await db.user.findFirst({where:{organizationId:org,id:f.ownerId,role:"OWNER",isActive:true}})).toBeTruthy();
          // Explicitly allow normal automatic nonbinding mail for this isolated
          // fixture; preserve the frozen policy version and all other settings.
          await db.sourcingPolicy.update({where:{organizationId:org},data:{followUpEnabled:true}});
          vi.stubEnv("ARGUS_RESPONSES_ENABLED","1");vi.stubEnv("ARGUS_AGENT_FIRST_ENABLED","1");
          reviewMocks.enabled.mockReturnValue(true);
          reviewMocks.review.mockImplementation(async ({body,evidence})=>{
            expect(body).toBe(original.body);
            expect(evidence).not.toBeNull();
            return mode==="governor-hold"?{ok:false,reason:"Fixture evidence held by Governor",retryable:true}:{ok:true};
          });
          let reviewed=false;
          // Mutate *after* the actual successful Governor verdict has been
          // durably persisted, before preclaim recipient/source/body checks.
          // The original mock batch tests mutated inside the model response;
          // this boundary is later and specifically exercises the new guard.
          reviewMocks.supervise.mockImplementation(async ({checkType,status})=>{
            if(checkType!=="governor.outbound_dispatch"||status!=="PASS")return;
            expect(reviewed).toBe(false);reviewed=true;
            const pass=await db.sourcingMessage.findUniqueOrThrow({where:{id:f.messageId}});
            expect(JSON.parse(pass.decisionJson).outboundGovernor.result).toMatchObject({ok:true});
            if(mode==="dnc")await db.supplier.update({where:{id:f.vendorId},data:{doNotContact:true}});
            if(mode==="disabled")await db.supplier.update({where:{id:f.vendorId},data:{status:"BLOCKED"}});
            if(mode==="address")await db.supplier.update({where:{id:f.vendorId},data:{email:"changed@valve-fixture.invalid"}});
            if(mode==="exclusion")await db.excludedContact.create({data:{organizationId:org,identifier:f.recipient,category:"OTHER"}});
            if(mode==="source"){
              const originalMessage=await db.message.findFirstOrThrow({where:{organizationId:org,enquiryId:f.enquiryId,direction:"INBOUND"}});
              const body=(originalMessage.body??"")+"\nChanged buyer requirement.";
              await db.message.update({where:{id:originalMessage.id},data:{body,bodyHash:createHash("sha256").update(body).digest("hex")}});
            }
            if(mode==="evidence"){
              const e=await db.sourcingCandidateEvidence.findFirstOrThrow({where:{organizationId:org,enquiryId:f.enquiryId,supplierId:f.vendorId,qualified:true}});
              await db.sourcingCandidateEvidence.update({where:{id:e.id},data:{evidenceJson:JSON.stringify({...JSON.parse(e.evidenceJson),changedAfterReview:true})}});
            }
            if(mode==="bytes"){
              const body=original.body+"\nChanged quantity and terms.";
              await db.sourcingMessage.update({where:{id:f.messageId},data:{body}});
              await db.outboundMessage.update({where:{id:f.outboundId},data:{body}});
            }
            if(mode==="manifest")await db.sourcingMessage.update({where:{id:f.messageId},data:{attachmentsJson:JSON.stringify([{filename:"unapproved.xlsx"}])}});
          });
          const result=await dispatchPendingForEnquiry(f.enquiryId,{exactRfqMessageIds:[f.messageId]});
          expect(reviewMocks.review).toHaveBeenCalledOnce();
          expect(reviewed).toBe(mode!=="governor-hold");
          if(mode==="unchanged"){
            expect(result).toMatchObject({attempted:1,sent:1});
            const recorded=getRecordedTransportMessages();
            expect(recorded).toHaveLength(1);
            expect(recorded[0]).toMatchObject({to:f.recipient,from:f.procurement,mailboxRole:"PROCUREMENT",subject:original.subject,kind:"RFQ_INITIAL",attachments:[]});
            expect(Buffer.from(recorded[0].text)).toEqual(Buffer.from(original.body));
            expect(getRecordingProviderReceipts("PROCUREMENT")).toHaveLength(1);
            expect(await f.ledger()).toMatchObject({status:"SENT",attempts:1,providerMessageId:expect.any(String)});
            expect(await dispatchPendingForEnquiry(f.enquiryId,{exactRfqMessageIds:[f.messageId]})).toMatchObject({attempted:0,sent:0});
            expect(getRecordedTransportMessages()).toHaveLength(1);
          }else{
            expect(result).toMatchObject({attempted:0,sent:0});
            expect(getRecordedTransportMessages()).toHaveLength(0);
            expect(getRecordingProviderReceipts("PROCUREMENT")).toHaveLength(0);
            expect(await f.ledger()).toMatchObject({status:"PENDING",attempts:0,providerMessageId:null,claimToken:null,sentAt:null});
            expect(await db.sourcingMessage.findUniqueOrThrow({where:{id:f.messageId}})).toMatchObject({providerMessageId:null,sentAt:null});
          }
        });
      }finally{
        vi.unstubAllEnvs();
        reviewMocks.enabled.mockReturnValue(false);
        reviewMocks.supervise.mockResolvedValue(undefined);
        resetRecordedTransportMessages();
      }
    },90000);
});
