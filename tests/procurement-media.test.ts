import PDFDocument from "pdfkit";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { env } from "../src/lib/env";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";

const textImage = Buffer.from('<svg width="900" height="250"><text x="35" y="135" font-family="Arial" font-size="48" fill="black">GATE VALVE 12 PCS</text></svg>');

async function pdf(write: (document: PDFKit.PDFDocument) => void) {
  const document = new PDFDocument({ compress: false });
  const result = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    document.on("data", (data: Buffer) => chunks.push(data));
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);
  });
  write(document);
  document.end();
  return result;
}

describe("native procurement PDF", () => {
  it("keeps a ruled table and its page local to the digital page of a mixed PDF", async () => {
    const raster = await sharp(textImage).png().toBuffer();
    const bytes = await pdf((doc) => {
      doc.text("13 VALVE DESIGN", 75, 70);
      doc.text("Table 1 Valve Design", 75, 110);
      for (const x of [75, 205, 335, 465]) doc.moveTo(x, 135).lineTo(x, 205).stroke();
      for (const y of [135, 170, 205]) doc.moveTo(75, y).lineTo(465, y).stroke();
      for (const [column, header, cell] of [[0, "Valve Type", "Gate"], [1, "Design Code", "API 600"],
        [2, "Construction", "Bolted bonnet"]] as const) {
        doc.text(header, 85 + column * 130, 145, { lineBreak: false });
        doc.text(cell, 85 + column * 130, 180, { lineBreak: false });
      }
      doc.text("Note: Verify design against the original specification.", 75, 220);
      doc.addPage().image(raster, 40, 40, { width: 500 });
    });
    const parsed = await analyzeDocument(bytes, "mixed.pdf");
    expect(parsed.pageCount).toBe(2);
    expect(parsed.pages?.map((page) => page.page)).toEqual([1, 2]);
    expect(parsed.pages?.[1].text.trim()).toBe("");
    expect(parsed.processingStatus).toBe("NEEDS_REVIEW");
    expect(parsed.tables?.[0]).toMatchObject({
      page: 1, header: ["Valve Type", "Design Code", "Construction"],
      rows: [{ cells: ["Gate", "API 600", "Bolted bonnet"] }],
      pdf: { tableNumber: "1", section: "13 VALVE DESIGN",
        notes: ["Note: Verify design against the original specification."] },
    });
  });

  it("reads a scanned PDF page with native rendering and Tesseract", async () => {
    const previous = env.OCR_PROVIDER;
    env.OCR_PROVIDER = "tesseract";
    try {
      const raster = await sharp(textImage).flatten({ background: "#fff" }).png().toBuffer();
      const input = await pdf((doc) => doc.image(raster, 40, 40, { width: 500 }));
      const parsed = await analyzeDocument(input, "scan.pdf");
      expect(parsed.pageCount).toBe(1);
      expect(parsed.pages?.[0]).toMatchObject({ page: 1, ocr: true, text: expect.stringContaining("GATE VALVE 12 PCS") });
      expect(parsed.ocrUsed).toBe(true);
    } finally {
      env.OCR_PROVIDER = previous;
    }
  });

  it("reports a corrupt PDF with safe failure text", async () => {
    const parsed = await analyzeDocument(Buffer.from("%PDF-1.7\nBroken object\n%%EOF"), "corrupt.pdf");
    expect(parsed.processingStatus).toBe("FAILED");
    expect(parsed.text).toBe("");
    expect(parsed.note).toMatch(/could not be opened/);
    expect(parsed.note).not.toContain("Broken object");
  });
});

describe("native procurement image OCR", () => {
  it.each(["png", "jpeg"] as const)("reads controlled %s text and retains confidence", async (format) => {
    const previous = env.OCR_PROVIDER;
    env.OCR_PROVIDER = "tesseract";
    try {
      const image = await sharp(textImage).flatten(format === "jpeg" ? { background: "#fff" } : false).toFormat(format).toBuffer();
      const parsed = await analyzeDocument(image, `procurement.${format}`);
      expect(parsed.text).toContain("GATE VALVE 12 PCS");
      expect(parsed.ocrUsed).toBe(true);
      expect(parsed.metadata).toMatchObject({ width: 900, height: 250, ocrConfidence: expect.any(Number) });
      expect(parsed.images).toBeUndefined();
    } finally {
      env.OCR_PROVIDER = previous;
    }
  });

  it("preserves uncertainty when no text or vision is available", async () => {
    const previous = env.OCR_PROVIDER;
    env.OCR_PROVIDER = "tesseract";
    try {
      const blank = await sharp({ create: { width: 180, height: 80, channels: 3, background: "#fff" } }).png().toBuffer();
      const parsed = await analyzeDocument(blank, "blank.png");
      expect(parsed.text).toBe("");
      expect(parsed.images).toBeUndefined();
      expect(parsed.unreadable).toBe(true);
      expect(parsed.status).toBe("NEEDS_REVIEW");
    } finally {
      env.OCR_PROVIDER = previous;
    }
  });
});
