import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { withConnectionTimeouts } from "../src/lib/db-base";
import { env } from "../src/lib/env";

function rfqWebp() {
  // Generate an actual WebP using fixed test text; never rely on a local upload.
  const drawing = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="420">
    <rect width="1100" height="420" fill="white" />
    <g font-family="sans-serif" font-size="52" fill="black">
      <text x="42" y="92">REQUEST FOR QUOTATION</text>
      <text x="42" y="178">10 PCS GATE VALVE</text>
      <text x="42" y="263">20 PCS HEX NUT M16</text>
    </g>
  </svg>`);
  return sharp(drawing).webp({ lossless: true }).toBuffer();
}

describe("WebP attachment processing", () => {
  it("reads RFQ text encoded as WebP instead of reporting it unreadable", async () => {
    const buffer = await rfqWebp();
    const previous = env.OCR_PROVIDER;
    env.OCR_PROVIDER = "tesseract";
    const analysis = await analyzeDocument(buffer, "whatsapp-rfq.webp", { declaredMime: "image/webp" })
      .finally(() => { env.OCR_PROVIDER = previous; });

    // Format detection must survive the whole pipeline, not just the first bytes.
    expect(analysis.format).toBe("WEBP");
    expect(analysis.pageCount).toBe(1);
    expect(analysis.ocrUsed).toBe(true);
    expect(analysis.text).toMatch(/REQUEST\s+FOR\s+QUOTATION/i);
    expect(analysis.unreadable).toBe(false);
    expect(analysis.images).toBeUndefined();
  }, 60_000);

  it("reports a corrupted WebP without crashing the process", async () => {
    // Regression: these bytes used to be handed to tesseract, whose worker
    // throws outside the recognize() promise and terminates the invocation.
    // That killed the analysis (leaving the attachment on "detecting") and the
    // page request with it, so the enquiry form never finished loading.
    const original = await rfqWebp();
    expect(original.length).toBeGreaterThan(2048);
    const buffer = original.subarray(0, 2048);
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
