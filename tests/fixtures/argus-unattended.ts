import JSZip from "jszip";

export const FIXTURE_NOW = new Date("2026-12-14T09:00:00.000Z");

export const SPECS = [
  { size: "DN50", pressure: "PN16" },
  { size: "DN80", pressure: "PN16" },
  { size: "DN100", pressure: "PN25" },
  { size: "DN150", pressure: "PN16" },
  { size: "DN200", pressure: "PN25" },
];

export function fixtureLineDescription(lineNo: number): string {
  const spec = SPECS[(lineNo - 1) % SPECS.length];
  const code = `ARGF${String(lineNo).padStart(3, "0")}`;
  return `${code} Stainless Steel Gate Valve ${spec.size} ${spec.pressure} SS316 CF8M API 600 Flanged Handwheel Trim 316`;
}

export function fixtureSku(lineNo: number): string {
  return `ARGF-${String(lineNo).padStart(3, "0")}`;
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const escapeXml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function columnLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Builds a minimal valid XLSX workbook (inline strings) without loading
 * exceljs in the fixture process, so the same fixture runs under tsx and vitest.
 */
export async function makeArgusWorkbook(): Promise<Buffer> {
  const rows: Array<Array<string | number>> = [[
    "Line",
    "SKU",
    "Description",
    "Qty",
    "Unit",
    "Material",
    "Grade",
    "Size",
    "Pressure Class",
    "Standard",
    "Delivery Location",
    "Delivery Date",
  ]];
  for (let n = 1; n <= 50; n += 1) {
    const spec = SPECS[(n - 1) % SPECS.length];
    rows.push([
      n,
      fixtureSku(n),
      fixtureLineDescription(n),
      10,
      "pcs",
      "SS316",
      "CF8M",
      spec.size,
      spec.pressure,
      "API 600",
      "Jebel Ali",
      "2026-12-17",
    ]);
  }
  const sheetRows = rows
    .map((row, rowIndex) => {
      const cells = row
        .map((value, colIndex) => {
          const ref = `${columnLetter(colIndex)}${rowIndex + 1}`;
          if (typeof value === "number") return `<c r="${ref}"><v>${value}</v></c>`;
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(value)}</t></is></c>`;
        })
        .join("");
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join("");
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  zip.file(
    "xl/workbook.xml",
    `${XML_HEADER}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Customer RFQ" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `${XML_HEADER}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

export const FIXTURE_CUSTOMER = {
  name: "Gulf Projects Contracting LLC",
  email: "buyer@gulfprojects.example",
  phone: "+971500000111",
};

export const FIXTURE_DELIVERY = {
  location: "Jebel Ali, Dubai",
  date: new Date("2026-12-17T23:59:59.000Z"),
  fasterDate: new Date("2026-12-16T23:59:59.000Z"),
};

export const FIXTURE_SUPPLIERS = {
  A: { email: "sales@alpha-valves.example", name: "Alpha Valves Trading LLC" },
  B: { email: "quotes@bravo-flow.example", name: "Bravo Flow Supplies FZE" },
  C: { email: "tender@charlie-valves.example", name: "Charlie Industrial Valves LLC" },
};

export type FixtureLinePrice = { lineNo: number; price: number; material?: string; declined?: boolean };

export function lineBlock(input: {
  lineNo: number;
  description?: string;
  sku?: string;
  price?: number;
  material?: "SS316" | "SS304" | null;
  quantity?: number;
  availability?: number;
  leadText: string;
  validity?: string;
  declined?: boolean;
  currency?: string;
}): string {
  const description = input.description ?? fixtureLineDescription(input.lineNo);
  const material = input.material === undefined ? null : input.material;
  const desc = material ? description.replace(/SS316/g, material) : description;
  const currency = input.currency ?? "AED";
  if (input.declined) {
    return `Line ${input.lineNo} | SKU ${input.sku ?? fixtureSku(input.lineNo)} | ${desc} | declined — unable to supply`;
  }
  return [
    `Line ${input.lineNo}`,
    `SKU ${input.sku ?? fixtureSku(input.lineNo)}`,
    desc,
    `${input.quantity ?? 10} pcs`,
    `${currency} ${input.price?.toFixed(2)} per pc delivered`,
    `available ${input.availability ?? 100} pcs`,
    `lead time: ${input.leadText}`,
    `valid until ${input.validity ?? "2026-12-31"}`,
  ].join(" | ");
}

function replyHeader(lines: string[], totalCount?: number): string {
  const countLine = totalCount ? `\nAll ${totalCount} lines are addressed below.` : "";
  return [
    "Dear Procurement,",
    "",
    "Please find our quotation below. Currency: AED. All prices are delivered to Jebel Ali.",
    "Offer validity: 2026-12-31.",
    ...lines,
    ...(countLine ? [countLine] : []),
    "",
    "Regards,",
    "Sales Team",
  ].join("\n");
}

/** A: lines 1-22. 1-8 @200, 9 @170, 18 @110, rest @300. Standard delivery Wednesday. */
export function supplierAInitialBody(): string {
  const lines: string[] = [];
  for (let n = 1; n <= 22; n += 1) {
    const price = n <= 8 ? 200 : n === 9 ? 170 : n === 18 ? 110 : 300;
    lines.push(lineBlock({ lineNo: n, price, leadText: "2 days (Wednesday)" }));
  }
  return replyHeader(lines, 22);
}

/** B: lines 1-31. 10-17 @190, 19-25 @160, rest @300; line 18 wrong grade SS304 @95. Tuesday delivery. */
export function supplierBInitialBody(): string {
  const lines: string[] = [];
  for (let n = 1; n <= 31; n += 1) {
    const price = n >= 10 && n <= 17 ? 190 : n >= 19 && n <= 25 ? 160 : n === 18 ? 95 : 300;
    lines.push(
      lineBlock({
        lineNo: n,
        price,
        material: n === 18 ? "SS304" : null,
        leadText: "1 day (Tuesday)",
      }),
    );
  }
  return replyHeader(lines, 31);
}

/** C: lines 17-50. Declines 17-25, quotes 23 lines @152, omits 41 and 46 pending clarification. */
export function supplierCInitialBody(): string {
  const lines: string[] = [];
  for (let n = 17; n <= 25; n += 1) {
    lines.push(lineBlock({ lineNo: n, declined: true, leadText: "3 days" }));
  }
  for (let n = 26; n <= 50; n += 1) {
    if (n === 41 || n === 46) continue;
    lines.push(lineBlock({ lineNo: n, price: 152, leadText: "3 days" }));
  }
  return [
    "Dear Procurement,",
    "",
    "Currency: AED. All prices are delivered to Jebel Ali. Offer validity: 2026-12-31.",
    "Standard delivery: Thursday (3 days). Express delivery: Wednesday, +AED 900 per shipment.",
    "",
    ...lines,
    "",
    "Regards,",
    "Charlie Tender Desk",
  ].join("\n");
}

export function supplierCClarificationBody(): string {
  return [
    "Dear Procurement,",
    "",
    "Currency: AED. All prices are delivered to Jebel Ali. Offer validity: 2026-12-31.",
    "Standard delivery: Thursday (3 days). Express delivery: Wednesday, +AED 900 per shipment.",
    "",
    lineBlock({ lineNo: 41, price: 152, leadText: "3 days" }),
    lineBlock({ lineNo: 46, price: 152, leadText: "3 days" }),
    "",
    "Regards,",
    "Charlie Tender Desk",
  ].join("\n");
}

/** A revised: lines 1-8 @185; all other lines unchanged. */
export function supplierARevisedBody(): string {
  const lines: string[] = [];
  for (let n = 1; n <= 8; n += 1) {
    lines.push(lineBlock({ lineNo: n, price: 185, leadText: "2 days (Wednesday)" }));
  }
  return [
    "Dear Procurement,",
    "",
    "Revised offer: the lines below replace our previous prices. All other lines remain unchanged.",
    "Currency: AED, delivered to Jebel Ali, validity 2026-12-31.",
    ...lines,
    "",
    "Regards,",
    "Alpha Valves",
  ].join("\n");
}

/** B revised: lines 10-17 @170; all other lines unchanged. */
export function supplierBRevisedBody(): string {
  const lines: string[] = [];
  for (let n = 10; n <= 17; n += 1) {
    lines.push(lineBlock({ lineNo: n, price: 170, leadText: "1 day (Tuesday)" }));
  }
  return [
    "Dear Procurement,",
    "",
    "Revised offer: the lines below replace our previous prices. All other lines remain unchanged.",
    "Currency: AED, delivered to Jebel Ali, validity 2026-12-31.",
    ...lines,
    "",
    "Regards,",
    "Bravo Flow",
  ].join("\n");
}

/** C revised: lines 26-50 @144 (all 25 lines); express Wednesday +AED 900 per shipment stays. */
export function supplierCRevisedBody(): string {
  const lines: string[] = [];
  for (let n = 26; n <= 50; n += 1) {
    lines.push(lineBlock({ lineNo: n, price: 144, leadText: "3 days" }));
  }
  return [
    "Dear Procurement,",
    "",
    "Revised offer: the lines below replace our previous prices for lines 26-50.",
    "Currency: AED, delivered to Jebel Ali, validity 2026-12-31.",
    "Standard delivery: Thursday (3 days). Express delivery: Wednesday, +AED 900 per shipment.",
    ...lines,
    "",
    "Regards,",
    "Charlie Tender Desk",
  ].join("\n");
}

export function customerPoExtraction(quotation: {
  customerName: string;
  customerEmail: string | null;
  currency: string;
  total: number;
  subtotal: number;
  taxAmount: number;
  items: Array<{ description: string; quantity: number; unit: string; unitPrice: number | null }>;
}, overrides: { priceDeltaOnFirst?: number; quantityDeltaOnFirst?: number; omitLastLine?: boolean } = {}) {
  const items = overrides.omitLastLine ? quotation.items.slice(0, -1) : quotation.items;
  return {
    is_purchase_order: true,
    customer_name: quotation.customerName,
    po_number: "GPC-PO-2026-0417",
    po_date: "2026-12-14",
    currency: quotation.currency,
    payment_terms: null,
    delivery_terms: null,
    delivery_address: FIXTURE_DELIVERY.location,
    requested_delivery_date: "2026-12-17",
    tax_amount: quotation.taxAmount > 0 ? quotation.taxAmount : null,
    tax_rate_pct: null,
    conditions: null,
    confidence: 0.97,
    notes: "Acceptance of the issued quotation; standard Thursday delivery.",
    lines: items.map((item, index) => {
      const quantity = item.quantity + (index === 0 ? overrides.quantityDeltaOnFirst ?? 0 : 0);
      const unitPrice = (item.unitPrice ?? 0) + (index === 0 ? overrides.priceDeltaOnFirst ?? 0 : 0);
      return {
        description: item.description,
        specifications: null,
        quantity,
        unit: item.unit,
        unit_price: unitPrice,
        discount_pct: null,
        tax_rate_pct: null,
        line_total: Math.round(quantity * unitPrice * 100) / 100,
        quoted_item_ref: null,
        evidence: [{ source: "email body", locator: `line ${index + 1}`, quote: `${item.description} ${quantity} ${item.unit} @ ${unitPrice}` }],
      };
    }),
  };
}
