// Pure historical RFQ rendering and evidence verification only. No queue, provider, scheduler or database.
import {rfqRequirementLines,type RfqRequirement} from "./rfqRequirements";
import type {GasketRfqSnapshot} from "./gasketRfqPresentation";
import {loadExcelJs} from "../exceljs";
import JSZip from "jszip";


type BatchLineDraft = {
  lineNo: number;
  lineRef: string;
  canonicalKey: string;
  description: string;
  specs: string;
  specsJson: Record<string, unknown>;
  gasketRfq?: GasketRfqSnapshot;
  quantity: number;
  unit: string;
  tiers: number[];
  allocations: Array<{ demandId: string; enquiryId: string; enquiryItemId: string; quantity: number; unit: string }>;
};


const supplierLineSpecification = (line: BatchLineDraft) => line.gasketRfq?.specification ?? line.specs;


export function buildRfqEmail(input: {
  roundKey: string;
  supplierName: string;
  correlationToken: string;
  lines: BatchLineDraft[];
  hasXlsx: boolean; publicDeliveryCity?: string|null;
  buyerRequirements?: readonly RfqRequirement[];
}): { subject: string; body: string; html: string } {
  const subject = `RFQ ${input.roundKey} — ${input.lines.length} line${input.lines.length === 1 ? "" : "s"} — [ARGUS-RFQ:${input.correlationToken}]`;
  const header = "Line | Reference | Product & specification | Qty | Unit | Quantity tiers requested";
  const requirementLines = rfqRequirementLines(input.buyerRequirements);
  const quoteBasis = input.buyerRequirements?.includes("exw") ? null : input.publicDeliveryCity ? `Delivery destination: ${input.publicDeliveryCity}. Please quote the delivered unit price and state express delivery lead time and cost separately.` : "Please quote supply-only and give the collection point. Leave delivery charges open until the destination is confirmed.";
  const offerFields = "For each line, please state the unit price and currency, available quantity, standard lead time, MOQ, pack size, offer validity, brand, any specification deviations, available certificates and warranty. If you cannot supply a line, please mark it declined.";
  const rows = input.lines.map(
    (line) =>
      `${line.lineNo} | ${line.lineRef} | ${line.description}${supplierLineSpecification(line) ? ` (${supplierLineSpecification(line)})` : ""} | ${line.quantity} | ${line.unit} | ${line.tiers.join(" / ")}`,
  );
  const body = [
    `Dear ${input.supplierName},`,
    "",
    `Please quote your best unit prices for the ${input.lines.length} line(s) below (RFQ ${input.roundKey}).`,
    ...(quoteBasis ? [quoteBasis] : []),
    ...requirementLines,
    "Aggregated quantities are indicative and non-binding. Final order quantities may be lower; please state unit prices for each quantity tier requested and your minimum order quantity.",
    "",
    header,
    ...rows,
    "",
    offerFields,
    input.hasXlsx
      ? "A spreadsheet with editable quotation columns is attached. You may reply with the completed spreadsheet or in the email body."
      : "You may reply in the email body or with a spreadsheet.",
    "",
    `Please reply to this email and keep [ARGUS-RFQ:${input.correlationToken}] in the subject and the line numbers/references unchanged.`,
    "",
    "Regards,",
    "Procurement",
  ].join("\n");
  const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<p>Dear ${escape(input.supplierName)},</p>
<p>Please quote your best unit prices for the ${input.lines.length} line(s) below (RFQ ${escape(input.roundKey)}). Aggregated quantities are indicative and non-binding. Final order quantities may be lower; please state unit prices for each quantity tier requested and your minimum order quantity.</p>
${quoteBasis ? `<p>${escape(quoteBasis)}</p>` : ""}
${requirementLines.map(line => `<p>${escape(line)}</p>`).join("\n")}
<table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Line</th><th>Reference</th><th>Product &amp; specification</th><th>Qty</th><th>Unit</th><th>Quantity tiers requested</th></tr></thead><tbody>
${input.lines.map((line) => `<tr><td>${line.lineNo}</td><td>${escape(line.lineRef)}</td><td>${escape(line.description)}${supplierLineSpecification(line) ? ` (${escape(supplierLineSpecification(line))})` : ""}</td><td>${line.quantity}</td><td>${escape(line.unit)}</td><td>${line.tiers.join(" / ")}</td></tr>`).join("\n")}
</tbody></table>
<p>${escape(offerFields)}</p>
<p>${input.hasXlsx ? "A spreadsheet with editable quotation columns is attached. You may reply with the completed spreadsheet or in the email body." : "You may reply in the email body or with a spreadsheet."}</p>
<p>Please reply to this email and keep [ARGUS-RFQ:${escape(input.correlationToken)}] in the subject and the line numbers/references unchanged.</p>
<p>Regards,<br/>Procurement</p>`;
  return { subject, body, html };
}


/** Deterministic XLSX: fixed workbook timestamps and fixed zip entry dates. */
export async function buildDeterministicRfqXlsx(input: {
  roundKey: string;
  lines: BatchLineDraft[];
}): Promise<Buffer> {
  const ExcelJS = await loadExcelJs();
  const workbook = new ExcelJS.Workbook();
  const fixedDate = new Date("2026-01-01T00:00:00.000Z");
  workbook.created = fixedDate;
  workbook.modified = fixedDate;
  workbook.creator = "Argus Procurement";
  workbook.lastModifiedBy = "Argus Procurement";
  const sheet = workbook.addWorksheet("RFQ");
  sheet.columns = [
    { header: "Line", key: "lineNo", width: 7 },
    { header: "Reference", key: "lineRef", width: 16 },
    { header: "Description", key: "description", width: 46 },
    { header: "Specification", key: "specs", width: 46 },
    { header: "Quantity", key: "quantity", width: 12 },
    { header: "Unit", key: "unit", width: 8 },
    { header: "Quantity tiers requested", key: "tiers", width: 20 },
    { header: "Unit Price", key: "unitPrice", width: 14 },
    { header: "Currency", key: "currency", width: 10 },
    { header: "Available Qty", key: "availableQty", width: 13 },
    { header: "MOQ", key: "moq", width: 10 },
    { header: "Pack Size", key: "packSize", width: 10 },
    { header: "Lead Time (days)", key: "leadTimeDays", width: 15 },
    { header: "Express Lead Time (days)", key: "expressLeadTimeDays", width: 18 },
    { header: "Express Cost per Shipment", key: "expressCost", width: 18 },
    { header: "Freight / Delivery Charge", key: "freight", width: 18 },
    { header: "Delivery Date", key: "deliveryDate", width: 14 },
    { header: "Offer Validity Date", key: "validityDate", width: 16 },
    { header: "Brand Offered", key: "brandOffered", width: 16 },
    { header: "Specification Compliance", key: "specCompliance", width: 18 },
    { header: "Certificates", key: "certificates", width: 18 },
    { header: "Warranty", key: "warranty", width: 14 },
    { header: "Declined / Unavailable", key: "declined", width: 16 },
    { header: "Notes", key: "notes", width: 30 },
  ];
  sheet.getRow(1).font = { bold: true };
  for (const line of input.lines) {
    sheet.addRow({
      lineNo: line.lineNo,
      lineRef: line.lineRef,
      description: line.description,
      specs: supplierLineSpecification(line),
      quantity: line.quantity,
      unit: line.unit,
      tiers: line.tiers.join(" / "),
      unitPrice: "",
      currency: "",
      availableQty: "",
      moq: "",
      packSize: "",
      leadTimeDays: "",
      expressLeadTimeDays: "",
      expressCost: "",
      freight: "",
      deliveryDate: "",
      validityDate: "",
      brandOffered: "",
      specCompliance: "",
      certificates: "",
      warranty: "",
      declined: "",
      notes: "",
    });
  }
  const instructions = workbook.addWorksheet("Instructions");
  instructions.getCell("A1").value = "Argus consolidated RFQ";
  instructions.getCell("A2").value = `RFQ reference: ${input.roundKey}`;
  instructions.getCell("A3").value = "Aggregated quantities are indicative and non-binding. Final order quantities may be lower.";
  instructions.getCell("A4").value = "Complete the editable quotation columns on the RFQ sheet. Keep Line and Reference unchanged. Mark Declined / Unavailable for lines you cannot supply. Keep the [ARGUS-RFQ:...] token in your reply subject.";
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  // Rewrite the zip with fixed entry timestamps so identical inputs produce
  // byte-identical attachments.
  const source = await JSZip.loadAsync(buffer);
  const target = new JSZip();
  const names = Object.keys(source.files).sort();
  for (const name of names) {
    const entry = source.files[name];
    if (entry.dir) {
      target.folder(name);
    } else {
      const content = await entry.async("nodebuffer");
      target.file(name, content, { date: fixedDate, binary: true });
    }
  }
  return target.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 }, platform: "UNIX" });
}
