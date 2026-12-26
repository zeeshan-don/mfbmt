import {parkHistoricalExtraction} from "./fixtures/parked-historical-extraction";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";

import { randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { db } from "../src/lib/db";
import { ingestInboundMessage, processInboundMessage } from "../src/lib/workflow/enquiry";

// Regression for ENQ-2026-0017: an UNKNOWN sender, empty body, subject-only request and an
// Excel RFQ whose serial numbers are formulas, with more than four columns and empty
// UNIT PRICE / TOTAL / REMARKS columns. It must not be held by the former
// CUSTOMER-only reading restriction.
async function rfqWorkbook(rows: number) {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet("SS Material");
  sheet.addRow(["S/N", "DESCRIPTION", "QTY", "UNIT", "UNIT PRICE", "TOTAL", "REMARKS"]);
  const products = [
    ["SS 316L Seamless Pipe 2 inch SCH 40", 24, "M"],
    ["SS 304 Elbow 90 Degree 1 inch", 50, "PCS"],
    ["SS 316 Flange Weld Neck 3 inch 150#", 12, "PCS"],
  ] as const;
  for (let i = 0; i < rows; i++) {
    const [description, qty, unit] = products[i % products.length];
    const n = i + 2;
    sheet.addRow([{ formula: "ROW()-1", result: i + 1 }, description + " item " + (i + 1), qty, unit, null, { formula: "C" + n + "*E" + n, result: 0 }, null]);
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

describe("unknown sender email with an Excel RFQ attachment is read", () => {
  it("protects new unprovisioned mail and parks an already-classified historical Excel RFQ", async () => {
    if (!(await db.sourcingPolicy.count())) {
      await db.sourcingPolicy.create({ data: { organizationId: "org_mfbmt", outreachEnabled: false, commercialWorkflow: "OWNER_APPROVAL" } });
    }
    const from = "unknown-" + randomUUID() + "@example.invalid";
    expect(await db.contact.count({ where: { email: from } })).toBe(0);
    const { messageId } = await ingestInboundMessage({
      channel: "EMAIL", externalMessageId: randomUUID(), from, subject: "Please attach the following items", body: "",
      attachments: [{ filename: "SS MATERIAL.xlsx", buffer: await rfqWorkbook(6) }],
    });
    const processed = await processInboundMessage(messageId);
    expect(processed).toMatchObject({outcome:"agent_policy_held"});
    const enquiryId = await seedPreCutoverClassifiedEnquiryForRegression("org_mfbmt",messageId);
    const contact = await db.contact.findFirst({ where: { email: from }, select: { kind: true } });
    expect(contact?.kind ?? "UNKNOWN").toBe("UNKNOWN");

    const job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"extract:"+enquiryId}}), original=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId},include:{attachments:true,items:true}});
    expect(original.attachments).toHaveLength(1);
    await parkHistoricalExtraction("org_mfbmt",job.id,"retired-unknown-excel");
    const enquiry=await db.enquiry.findUniqueOrThrow({where:{id:enquiryId},include:{attachments:true,items:true}});
    expect(enquiry).toEqual(original);
    expect(enquiry.items).toHaveLength(0);
    expect(await db.outboundMessage.count({ where: { relatedId: enquiryId } })).toBe(0);
  });
});



describe("agent-first intake reads unknown-sender email attachments", () => {
  it("admits an UNKNOWN sender's empty-body email with an Excel RFQ and exposes it as a readable case source", async () => {
    const { caseRequestSource } = await import("../src/lib/procurement/responsesAgent");
    const previous = process.env.ARGUS_AGENT_FIRST_ENABLED;
    process.env.ARGUS_AGENT_FIRST_ENABLED = "1";
    try {
      if (!(await db.sourcingPolicy.count())) {
        await db.sourcingPolicy.create({ data: { organizationId: "org_mfbmt", outreachEnabled: false, commercialWorkflow: "OWNER_APPROVAL" } });
      }
      const sales = "sales-agentfirst-" + randomUUID().slice(0, 8) + "@example.invalid";
      const conn = await db.mailboxConnection.create({ data: { provider: "GMAIL", role: "SALES", status: "CONNECTED", address: sales } });
      await db.appSetting.upsert({
        where: { organizationId_key: { organizationId: "org_mfbmt", key: "procurement.agent.v1" } },
        create: { organizationId: "org_mfbmt", key: "procurement.agent.v1", value: JSON.stringify({ enabled: true, processor: "OPENAI_RESPONSES", allowFirstContactTriage: true, allowSalesText: true, allowSalesDocuments: true, allowSalesImages: true, mailbox: sales, agentFirst: { enabled: true, maxUsd: 1, maxCalls: 8 } }) },
        update: { value: JSON.stringify({ enabled: true, processor: "OPENAI_RESPONSES", allowFirstContactTriage: true, allowSalesText: true, allowSalesDocuments: true, allowSalesImages: true, mailbox: sales, agentFirst: { enabled: true, maxUsd: 1, maxCalls: 8 } }) },
      });
      const from = "unknown-agent-" + randomUUID() + "@example.invalid";
      const { messageId } = await ingestInboundMessage({
        channel: "EMAIL", externalMessageId: randomUUID(), from, to: sales, subject: "Please attach the following items", body: "",
        nativeSalesOrigin: { provider: "GMAIL", address: sales, connectionId: conn.id },
        attachments: [{ filename: "SS MATERIAL.xlsx", buffer: await rfqWorkbook(6) }],
      });
      const processed = await processInboundMessage(messageId);
      expect(processed.outcome).toBe("neutral_case_created");
      const enquiryId = processed.enquiryId!;
      const source = await db.$transaction((tx) => caseRequestSource(tx, "org_mfbmt", { enquiryId, jobId: "", workerId: "", attempt: 0 }));
      expect(source.code).toBe("CURRENT_REQUEST");
      expect(source.data?.attachments).toHaveLength(1);
      expect((await db.contact.findFirst({ where: { email: from }, select: { kind: true } }))?.kind ?? "UNKNOWN").toBe("UNKNOWN");
      expect(await db.outboundMessage.count({ where: { relatedId: enquiryId } })).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.ARGUS_AGENT_FIRST_ENABLED; else process.env.ARGUS_AGENT_FIRST_ENABLED = previous;
    }
  });
});

