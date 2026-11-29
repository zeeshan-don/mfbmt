import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { extractEnquiry, type SourceDocument } from "../src/lib/ai/extract";
import { extractDocumentNative } from "../src/lib/intake/documents-core";
import { parseInboundBody } from "../src/lib/email/inboundBody";
import { detectDocumentFormat } from "../src/lib/intake/formats";

/**
 * Golden regression from the real MOL Pakistan RFQ #AIA/30777/26
 * "STO PR FTM OF NOVEMBER 2025 - GAS CHROMATOGRAPHS ITEMS".
 *
 * The checked-in `.msg` keeps the customer's requested items, quantities,
 * commercial terms and bid deadline; sender/signature details are placeholders.
 * Both ingestion paths are exercised: a direct Outlook `.msg` upload and the
 * HTML body Microsoft Graph returns for an ordinary email.
 */

const SUBJECT = 'RFQ #AIA/30777/26 "STO PR FTM OF NOVEMBER 2025 - GAS CHROMATOGRAPHS ITEMS"';

const GRAPH_HTML = `<html><body>
<p>Dear Sir,</p>
<p>MOL Pakistan Oil &amp; Gas Co. B.V. requires the following material under the terms below.</p>
<table>
<tr><th>NO.</th><th>Description</th><th>Unit</th><th>Qty</th><th>Unit Price</th><th>Delivery Period</th></tr>
<tr><td>1</td><td>BOARD, CPU, MODEL: 2350A CONTROLLER, DANIEL MEASUREMENT AND CONTROLS P/N: 2-3-0700-755 (OLD P/N: 3-2350-090); FOR GAS CHROMATOGRAPH.</td><td>EACH</td><td>01</td><td></td><td></td></tr>
<tr><td>2</td><td>ANALOG I/O BOARD KIT WITH CABLES, P/N: 3-2350-122, FOR GAS CHROMATOGRAPH 2350A CONTROLLER, MOL EQP: GC-12901/GC-14101A AND GC-14101B, MAKE: DANIEL MEASUREMENT AND CONTROLS</td><td>KIT</td><td>01</td><td></td><td></td></tr>
</table>
<p>Prices be quoted on Ex-Works basis. MOL's standard payment terms are NET 30 days.</p>
<p>Proposal should be submitted via email at buyer@example.com on or before November 24, 2026.</p>
</body></html>`;

const FLAT_PLAIN = `Dear Sir,

NO.

Description

Unit

Qty

1

BOARD, CPU, MODEL: 2350A CONTROLLER, DANIEL MEASUREMENT AND CONTROLS P/N: 2-3-0700-755 (OLD P/N: 3-2350-090); FOR GAS CHROMATOGRAPH.

EACH

01

2

ANALOG I/O BOARD KIT WITH CABLES, P/N: 3-2350-122, FOR GAS CHROMATOGRAPH 2350A CONTROLLER, MOL EQP: GC-12901/GC-14101A AND GC-14101B, MAKE: DANIEL MEASUREMENT AND CONTROLS

KIT

01

Prices be quoted on Ex-Works basis. MOL's standard payment terms are NET 30 days. Proposal should be submitted via email at buyer@example.com on or before November 24, 2026.`;

async function extract(document: SourceDocument, text: string) {
  return extractEnquiry(
    { text, subject: SUBJECT, documents: [document] },
    { allowAi: false, industrial: true },
  );
}

function assertions(result: Awaited<ReturnType<typeof extract>>) {
  expect(result.items).toHaveLength(2);

  const cpu = result.items.find((item) => item.otherSpecs?.partNumber === "2-3-0700-755");
  const io = result.items.find((item) => item.otherSpecs?.partNumber === "3-2350-122");

  expect(cpu).toBeDefined();
  expect(io).toBeDefined();
  expect(cpu!.description).toMatch(/BOARD, CPU/i);
  expect(io!.description).toMatch(/ANALOG I\/O BOARD KIT/i);

  // Both quantities are 01; the table's 1/2 sequence numbers are not quantities.
  expect(cpu!.quantity).toBe(1);
  expect(io!.quantity).toBe(1);
  expect(cpu!.unit).toBe("pcs");
  expect(io!.unit).toBe("kit");

  expect(cpu!.industrialSpec?.attributes.manufacturer).toMatch(/DANIEL MEASUREMENT AND CONTROLS/i);
  expect(cpu!.industrialSpec?.attributes.partNumber).toBe("2-3-0700-755");
  expect(cpu!.industrialSpec?.attributes.model).toBe("2350A");
  expect(cpu!.industrialSpec?.attributes.compatibleEquipment).toMatch(/GAS CHROMATOGRAPH/i);
  expect(cpu!.industrialSpec?.missingRequired).toEqual([]);
  expect(io!.industrialSpec?.missingRequired).toEqual([]);

  // No duplicate row, no invented price or availability.
  expect(new Set(result.items.map((item) => item.otherSpecs?.partNumber)).size).toBe(2);
  for (const item of result.items) {
    expect(item).not.toHaveProperty("unitPrice");
    expect(item).not.toHaveProperty("price");
    expect(item).not.toHaveProperty("availability");
  }

  // Bid deadline is stored separately from the requested delivery date.
  expect(result.extraction.responseDeadline).toBe("2026-11-24");
  expect(result.extraction.responseDeadlineEvidence?.quote).toMatch(/November 24, 2026/);
  expect(result.extraction.deliveryDate ?? null).toBeNull();

  const commercial = (result.extraction.customerContext?.commercialRequirements ?? []).join(" ");
  expect(commercial).toMatch(/Ex-Works/i);
  expect(commercial).toMatch(/NET 30/i);
}

describe("golden RFQ #AIA/30777/26 - gas chromatograph spares", () => {
  it("detects a real Outlook .msg container and reads its body and metadata", async () => {
    const buffer = readFileSync(path.join(process.cwd(), "tests", "fixtures", "rfq-aia-30777-26.msg"));
    const detection = detectDocumentFormat(buffer, "RFQ-AIA-30777-26.msg");
    expect(detection.format).toBe("MSG");
    expect(detection.info.supported).toBe(true);

    const doc = await extractDocumentNative(buffer, "RFQ-AIA-30777-26.msg");
    expect(doc.status).toBe("TEXT_OK");
    expect(doc.metadata?.subject).toBe(SUBJECT);
    expect(doc.metadata?.from).toContain("buyer@example.com");
    expect(doc.text).toContain("2-3-0700-755");
    expect(doc.text).toContain("3-2350-122");
    expect(doc.text).toContain("Ex-Works");
  });

  it("extracts exactly the two requested industrial spares from the direct .msg upload", async () => {
    const buffer = readFileSync(path.join(process.cwd(), "tests", "fixtures", "rfq-aia-30777-26.msg"));
    const doc = await extractDocumentNative(buffer, "RFQ-AIA-30777-26.msg");
    const result = await extract(
      {
        filename: "RFQ-AIA-30777-26.msg",
        kind: "text",
        text: doc.text,
        tables: doc.tables,
        unreadable: doc.unreadable,
      },
      doc.text,
    );
    assertions(result);
  });

  it("preserves the same structured table from a Microsoft Graph HTML body", async () => {
    const body = await parseInboundBody({ plain: FLAT_PLAIN, html: GRAPH_HTML });
    expect(body.tables).toHaveLength(1);
    expect(body.tables[0].header).toContain("Description");
    expect(body.tables[0].header).toContain("Qty");
    // The row number is in its own column, separate from the quantity column.
    expect(body.tables[0].rows[0].cells[0]).toBe("1");
    expect(body.tables[0].rows[0].cells[3]).toBe("01");

    const result = await extract(
      { filename: "Email body", kind: "text", text: "", tables: body.tables },
      body.text,
    );
    assertions(result);
  });

  it("does not read the plain-text table sequence numbers as quantities", async () => {
    const result = await extract({ filename: "Email body", kind: "text", text: FLAT_PLAIN }, FLAT_PLAIN);
    expect(result.items).toHaveLength(2);
    expect(result.items.map((item) => item.quantity)).toEqual([1, 1]);
    expect(result.items.map((item) => item.unit).sort()).toEqual(["kit", "pcs"]);
  });
});
