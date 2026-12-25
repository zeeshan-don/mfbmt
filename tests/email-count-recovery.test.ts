import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { extractEnquiry, finalizeItems } from "../src/lib/ai/extract";
import { db } from "../src/lib/db";
import { normalizeEmailCount } from "../src/lib/intake/emailCountEvidence";
import { correspondenceExtraction } from "../src/lib/intake/procurementPacket";
import { parseExtractedItemRow } from "../src/lib/validation/extraction";
import { extractEnquiryById, ingestInboundMessage } from "../src/lib/workflow/enquiry";

vi.mock("../src/lib/ai/extract", async (load) => ({
  ...await load<typeof import("../src/lib/ai/extract")>(),
  extractEnquiry: vi.fn(),
}));
vi.mock("../src/lib/unattended/policy", async (load) => ({
  ...await load<typeof import("../src/lib/unattended/policy")>(),
  hasUnattendedPolicy: async () => true,
}));

const description = "M12 × 50 mm fully threaded hex bolts, DIN 933, property class 8.8, zinc plated";
const quote = "100 " + description;
const body = "Could you quote " + quote + ", for delivery to Dubai?";
function setupModel(withProof: boolean) {
  vi.mocked(extractEnquiry).mockImplementation(async (input) => {
    const parsed = parseExtractedItemRow({
      description, quantity: 100, unit: null, sourceRef: "Email body",
      evidence: withProof ? [{ field: "countUnit", value: "pcs", quote, sourceRef: "Email body" }] : [],
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const items = finalizeItems([normalizeEmailCount(parsed.item, input.text)], { strictUnits: true });
    return { ...correspondenceExtraction({ id: "test", body: input.text }, items), source: "ai" };
  });
}
async function makeSkipped() {
  const marker = randomUUID();
  const { messageId } = await ingestInboundMessage({
    channel: "EMAIL", externalMessageId: marker, from: "count-buyer@example.test",
    subject: "Request for quotation: bolts", body,
  });
  const enquiry = await db.enquiry.create({ data: { publicRef: "COUNT-" + marker, channel: "EMAIL", rawText: body } });
  await db.message.update({ where: { id: messageId }, data: { enquiryId: enquiry.id } });
  setupModel(false);
  await extractEnquiryById(enquiry.id);
  const line = await db.enquiryItem.findFirstOrThrow({ where: { enquiryId: enquiry.id } });
  expect(line).toMatchObject({ unit: null, reviewStatus: "NEEDS_CLARIFICATION", missingFields: '["Unit"]' });
  await db.sourcingDiscoveryLine.create({
    data: { enquiryId: enquiry.id, enquiryItemId: line.id, status: "SKIPPED", resultJson: JSON.stringify({ reason: "Line requires clarification before outreach: Unit." }) },
  });
  const where = { idempotencyKey: { startsWith: "sourcing-enquiry:" + enquiry.id + ":" } };
  await db.backgroundJob.updateMany({ where, data: { status: "COMPLETED" } });
  return { enquiry, line, where };
}

describe("recovering a unit-blocked original email", () => {
  it("repairs the same line, records evidence and queues exactly one new job on repeated reads", async () => {
    const { enquiry, line, where } = await makeSkipped();
    setupModel(true);
    await extractEnquiryById(enquiry.id, { forceDocumentProcessing: true });
    await extractEnquiryById(enquiry.id, { forceDocumentProcessing: true });
    const rows = await db.enquiryItem.findMany({ where: { enquiryId: enquiry.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: line.id, unit: "pcs", quantity: 100, description, missingFields: "[]" });
    expect(JSON.parse(rows[0]!.extractedJson ?? "{}").emailCountUnitCorrection).toMatchObject({ quote });
    const jobs = await db.backgroundJob.findMany({ where });
    expect(jobs).toHaveLength(2);
    expect(jobs.filter(({ idempotencyKey }) => idempotencyKey.endsWith(":verified-count-unit:v1"))).toHaveLength(1);
    expect(await db.supplierThread.count({ where: { enquiryId: enquiry.id } })).toBe(0);
  });

  it("never rewrites an owner-edited line or creates a second copy", async () => {
    const { enquiry, line, where } = await makeSkipped();
    await db.enquiryItem.update({ where: { id: line.id }, data: { specSource: "MANUAL" } });
    setupModel(true);
    await extractEnquiryById(enquiry.id, { forceDocumentProcessing: true });
    const rows = await db.enquiryItem.findMany({ where: { enquiryId: enquiry.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: line.id, unit: null, specSource: "MANUAL" });
    expect(await db.backgroundJob.count({ where })).toBe(1);
  });
});
