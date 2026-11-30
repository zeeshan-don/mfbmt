import { afterAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rawDb } from "../src/lib/db-base";
import { runWithTenant } from "../src/lib/tenant";
import {
  extractEnquiryById,
  ingestInboundMessage,
  processInboundMessage,
} from "../src/lib/workflow/enquiry";

/**
 * Golden regression from the real MOL Pakistan RFQ #AIA/30777/26.
 *
 * Unlike the extraction-only golden test, this drives the production services:
 * a durable inbound message is stored, classified, an enquiry is created, and
 * the attached Outlook `.msg` is read into enquiry-item rows in PostgreSQL.
 * A dedicated INDUSTRIAL tenant keeps the assertion independent of how the
 * shared demo tenant is configured.
 */

const RUN = randomUUID().slice(0, 8);
const externalMessageId = `golden-msg-${RUN}@mol.example`;
const from = `buyer-${RUN}@mol.example`;
const organizationId = `org_golden_msg_${RUN}`;

afterAll(async () => {
  await rawDb.organization.deleteMany({ where: { id: organizationId } }).catch(() => undefined);
  await rawDb.$disconnect();
});

describe("golden MOL Pakistan RFQ through the database ingestion path", () => {
  it("stores the .msg, creates the enquiry and persists both requested spares", async () => {
    await rawDb.organization.create({
      data: {
        id: organizationId,
        slug: `golden-msg-${RUN}`,
        name: `Golden MSG ${RUN}`,
        country: "AE",
        timezone: "Asia/Dubai",
        defaultCurrency: "AED",
        procurementProfile: "INDUSTRIAL",
        status: "ACTIVE",
      },
    });

    const buffer = readFileSync(
      path.join(process.cwd(), "tests", "fixtures", "rfq-aia-30777-26.msg"),
    );

    const result = await runWithTenant({ organizationId, source: "test" }, async () => {
      const ingested = await ingestInboundMessage({
        channel: "EMAIL",
        externalMessageId,
        from,
        fromName: "MOL Pakistan Buyer",
        subject: 'RFQ #AIA/30777/26 "STO PR FTM OF NOVEMBER 2025 - GAS CHROMATOGRAPHS ITEMS"',
        body: "Dear Sir, please find our RFQ in the attached message.",
        attachments: [{ filename: "RFQ-AIA-30777-26.msg", buffer }],
      });
      expect(ingested.duplicate).toBe(false);
      expect(ingested.ignored).toBe(false);
      expect(ingested.warnings).toEqual([]);

      const processed = await processInboundMessage(ingested.messageId);
      expect(processed.enquiryId).toBeTruthy();
      const enquiryId = processed.enquiryId!;
      const extracted = await extractEnquiryById(enquiryId);

      return { ingested, enquiryId, extracted };
    });

    const enquiry = await rawDb.enquiry.findUniqueOrThrow({ where: { id: result.enquiryId } });
    expect(enquiry.classification).toBe("RFQ");

    const message = await rawDb.message.findUniqueOrThrow({ where: { id: result.ingested.messageId } });
    expect(message.enquiryId).toBe(result.enquiryId);
    // Receipt → classification → extraction queue. The extraction itself was
    // run above through the same service the worker calls.
    expect(message.processingStatus).toBe("PROCESSING");
    expect(
      await rawDb.backgroundJob.count({
        where: { type: "EXTRACT_ENQUIRY", payloadJson: { contains: result.enquiryId } },
      }),
    ).toBe(1);
    expect(await rawDb.attachment.count({ where: { messageId: message.id } })).toBe(1);

    expect(result.extracted.items).toBe(2);
    const items = await rawDb.enquiryItem.findMany({
      where: { enquiryId: result.enquiryId },
      orderBy: { lineNo: "asc" },
    });
    expect(items).toHaveLength(2);

    const specs = items.map((item) => {
      const parsed = JSON.parse(item.industrialSpecJson ?? "{}") as {
        attributes?: Record<string, string>;
      };
      return parsed.attributes ?? {};
    });
    expect(specs.map((attributes) => attributes.partNumber)).toEqual(
      expect.arrayContaining(["2-3-0700-755", "3-2350-122"]),
    );
    for (const attributes of specs) {
      expect(attributes.manufacturer).toMatch(/DANIEL MEASUREMENT AND CONTROLS/i);
      expect(attributes.compatibleEquipment).toMatch(/GAS CHROMATOGRAPH/i);
    }

    // Sequence numbers in the first table column are not quantities.
    expect(items.map((item) => item.quantity)).toEqual([1, 1]);
    expect(items.map((item) => item.unit).sort()).toEqual(["kit", "pcs"]);
    expect(new Set(items.map((item) => item.description)).size).toBe(2);
  });
});
