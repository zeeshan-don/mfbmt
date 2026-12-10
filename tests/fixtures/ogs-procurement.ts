import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";

export const ogsBody = [
  "Please find attached. Please submit your offer.",
  "Project: Air Cooler Upgrade",
  "Customer: Fixture Buyer",
  "Delivery location: Abu Dhabi",
  "Required by: 2027-02-15",
  "Bid submission deadline: 20 January 2027",
  "Provide MTC 3.2 certificates.",
].join("\n");
export const ogsSubject = "Manual Valves - Air Cooler Upgrade";
export const gateDescription = ' GATE VALVE  A351 CF8M CLASS 800#\nTHREADED, HANDWHEEL, TRIM: 316L ';
export const waferDescription = "DUAL CHECK WAFER VALVE SS316L CLASS 150";

export async function ogsWorkbook() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Manual Valves");
  sheet.getCell("A1").value = "Material Take-Off";
  sheet.mergeCells("A1:H1");
  const headers = ["Sr No", "NPS", "Description", "3-T-0402", "3-T-0452", "MISSING DRAWING", "MTC Certification", "Final QTY", "Valve Tag"];
  sheet.addRow(headers);
  sheet.addRow([1, 4, gateDescription, 1, 2, 3, "MTC 3.2", { formula: "SUM(D3:F3)" }, "GV-101"]);
  sheet.addRow([2, '4"', waferDescription, 1, 2, 3, "MTC 3.2", { formula: "D4+E4+F4", result: 6 }, "CV-102"]);
  sheet.addRow([3, 2, "BALL VALVE SS316L CLASS 150", 2, "see drawing", 0, "MTC 3.2", { formula: "SUM(D5:F5)" }]);
  sheet.addRow([4, 2, "GATE VALVE 316L CLASS 800#", null, null, null, null, "316L"]);
  sheet.addRow([]);
  sheet.addRow(headers);
  sheet.addRow(["", "", "Subtotal", 100, 100, 100, "", 300]);
  for (let line = 5; line <= 18; line += 1) {
    sheet.addRow([line, 2, "BALL VALVE SS316L CLASS 150", 1, 0, 0, "MTC 3.2", 1]);
  }
  const second = workbook.addWorksheet("Small bore");
  second.getCell("A1").value = "Schedule of additional valves";
  second.mergeCells("A1:E1");
  second.addRow(["Item No", "Item Description", "Required Qty (PCS)", "DN", "Certificate"]);
  second.addRow([19, "GATE VALVE SS316L CLASS 150 THREADED HANDWHEEL TRIM: 316L", 1.5, 50, "MTC 3.2"]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function alternateWorkbook() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Order");
  sheet.getRow(5).values = ["Product Name", "NPS", "Quantity", "UOM", "Item No", "Drawing Ref"];
  sheet.getRow(6).values = ["Valve", 3, 5, "NOS", 22, "DWG-100"];
  sheet.getRow(7).values = ["Valve", null, 2.5, "PCS", 23, "DWG-100"];
  sheet.mergeCells("B6:B7");
  sheet.getRow(7).hidden = true;
  sheet.getColumn("D").hidden = true;
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export function technicalPdf(pages = [
  "Piping and Pipeline Valves\nTechnical specification\nTable of contents\nTypes of Valves\nValve Data Sheets\nValve Design\nProducts shall meet the applicable standards.",
  "Valve Tag: GV-101\nApplicable Standard: API 600\nBody Material: A351 CF8M\nTesting: API 598",
  "Sample datasheet\nValve Tag: GV-101\nStandard: MADE-UP 900\nSize: 10 inches",
  "Valve Tag: CV-102\nBody Material: A216 WCB\nEnd Connection: Wafer",
  "Valve Tag: UNRELATED-99\nStandard: API 602",
]) {
  return new Promise<Buffer>((resolve, reject) => {
    const pdf = new PDFDocument({ size: "A4" });
    const chunks: Buffer[] = [];
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
    pages.forEach((page, index) => {
      if (index) pdf.addPage();
      pdf.text(page);
    });
    pdf.end();
  });
}
