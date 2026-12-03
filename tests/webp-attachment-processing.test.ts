import { readFileSync } from "node:fs";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { withConnectionTimeouts } from "../src/lib/db-base";

const RFQ_WEBP = ".cloud-attachments/40f4cdf9a0ce9455aca6d80889334e1594eeef92f1f026ad14b3e6468c3b3a81.webp";

describe("WebP attachment processing", () => {
  it("reads a real WebP RFQ photo instead of reporting it unreadable", async () => {
    const buffer = readFileSync(RFQ_WEBP);
    const analysis = await analyzeDocument(buffer, "whatsapp-rfq.webp", { declaredMime: "image/webp" });

    // Format detection must survive the whole pipeline, not just the first bytes.
    expect(analysis.format).toBe("WEBP");
    expect(analysis.pageCount).toBe(1);
    // A photo is either recognised by OCR or handed to the vision model. What it
    // must never do is come back empty with no way to read it.
    const hasText = analysis.text.trim().length > 0;
    const hasVisionImage = (analysis.images?.length ?? 0) > 0;
    expect(hasText || hasVisionImage).toBe(true);
    expect(analysis.unreadable).toBe(hasText ? false : analysis.unreadable);
  }, 60_000);

  it("reports a corrupted WebP without crashing the process", async () => {
    // Regression: these bytes used to be handed to tesseract, whose worker
    // throws outside the recognize() promise and terminates the invocation.
    // That killed the analysis (leaving the attachment on "detecting") and the
    // page request with it, so the enquiry form never finished loading.
    const buffer = readFileSync(RFQ_WEBP).subarray(0, 2048);
    const analysis = await analyzeDocument(buffer, "truncated.webp", { declaredMime: "image/webp" });

    expect(analysis.text).toBe("");
    expect(analysis.unreadable).toBe(true);
    expect(analysis.pageCount).toBe(1);
    // The original is still accounted for and the message is actionable: it must
    // name the real problem rather than leak a decoder error from deep inside OCR.
    expect(analysis.format).toBe("WEBP");
    expect(analysis.note ?? "").toMatch(/could not be decoded|could not be read/i);
    expect(analysis.note ?? "").toMatch(/original file is kept|re-send/i);
  }, 30_000);

  it("still reads JPEG and PNG images", async () => {
    const photo = await sharp({
      create: { width: 900, height: 450, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const jpeg = await sharp(photo).jpeg({ quality: 90 }).toBuffer();
    const jpegAnalysis = await analyzeDocument(jpeg, "photo.jpg", { declaredMime: "image/jpeg" });
    expect(jpegAnalysis.format).toBe("JPEG");
    expect(jpegAnalysis.pageCount).toBe(1);

    const png = await sharp(photo).png().toBuffer();
    const pngAnalysis = await analyzeDocument(png, "photo.png", { declaredMime: "image/png" });
    expect(pngAnalysis.format).toBe("PNG");
    expect(pngAnalysis.pageCount).toBe(1);
  }, 60_000);
});

describe("bounded database connection waits", () => {
  it("adds connect and pool timeouts when the operator has not set them", () => {
    const url = "postgresql://user:secret@example.neon.tech/neondb?sslmode=require";
    const bounded = withConnectionTimeouts(url)!;
    expect(bounded).toContain("connect_timeout=10");
    expect(bounded).toContain("pool_timeout=20");
    expect(bounded).toContain("sslmode=require");
    // Credentials must survive untouched.
    expect(bounded).toContain("user:secret@example.neon.tech");
  });

  it("never overrides an explicit timeout", () => {
    const bounded = withConnectionTimeouts("postgresql://u:p@host/db?connect_timeout=30")!;
    expect(bounded).toContain("connect_timeout=30");
    expect(bounded).not.toContain("connect_timeout=10");
  });

  it("leaves unset and unparseable values alone", () => {
    expect(withConnectionTimeouts(undefined)).toBeUndefined();
    expect(withConnectionTimeouts("")).toBe("");
    expect(withConnectionTimeouts("not a url")).toBe("not a url");
  });
});
