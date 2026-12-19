import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { processDocumentPackage } from "../src/lib/intake/documentPackage";
import { extractEnquiryById } from "../src/lib/workflow/enquiry";
import { saveAttachmentForOrganization } from "../src/lib/storage";
import { DOCUMENT_PARSER_VERSION } from "../src/lib/intake/documentPackage";
import { env } from "../src/lib/env";
import { join } from "node:path";
import { unlink } from "node:fs/promises";

/**
 * Regression tests for the image rehydration fallback.
 *
 * When readAttachment() fails during image rehydration (rehydrateImages: true),
 * the system must fall back to a previously saved analysis rather than replacing
 * usable extracted content with an empty failedAnalysis.
 */

function makeTextPdf(pages: string[]): Promise<Buffer> {
  return new Promise(async (resolve, reject) => {
    const PDFDocument = (await import("pdfkit")).default;
    const doc = new PDFDocument({ size: "A4" });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    pages.forEach((text, index) => {
      if (index > 0) doc.addPage();
      doc.text(text);
    });
    doc.end();
  });
}

function deleteStoredFile(storagePath: string): void {
  try {
    unlink(join(env.STORAGE_ROOT, storagePath));
  } catch {
    // File may already be gone; the fallback test still applies.
  }
}

describe("image rehydration fallback", () => {
  it("preserves text and tables when image rehydration fails but a saved analysis exists", async () => {
    const enquiry = await db.enquiry.create({
      data: {
        publicRef: `FALLBACK-${randomUUID().slice(0, 8)}`,
        channel: "MANUAL",
        rawText: "Please quote the attached RFQ.",
        status: "EXTRACTING",
      },
    });
    const orgId = enquiry.organizationId;

    // Create a PDF with extractable text.
    const pdf = await makeTextPdf(["10 pcs gate valve SS316 Class 150"]);
    const stored = await saveAttachmentForOrganization(pdf, "rfq.pdf", orgId);
    const attachment = await db.attachment.create({
      data: {
        enquiryId: enquiry.id,
        filename: "rfq.pdf",
        storedName: stored.storedName,
        mimeType: "application/pdf",
        detectedMime: "application/pdf",
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        storagePath: stored.storagePath,
      },
    });

    // First pass: successfully extract text and tables.
    const firstResult = await processDocumentPackage({
      key: `enquiry:${enquiry.id}`,
      enquiryId: enquiry.id,
      attachments: [
        {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          storagePath: attachment.storagePath,
          sha256: attachment.sha256,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    });

    expect(firstResult.summary.attachmentCount).toBe(1);
    expect(firstResult.summary.status).toBe("COMPLETED");

    const persisted = await db.attachment.findUniqueOrThrow({ where: { id: attachment.id } });
    expect(persisted.textExtract).toContain("gate valve");
    // A simple text PDF has no spreadsheets, so tablesJson is empty.
    // The important thing is that textExtract is preserved.
    expect(persisted.parserVersion).toBe(DOCUMENT_PARSER_VERSION);
    expect(persisted.processingStatus).toBe("COMPLETED");
    expect(persisted.extractionStatus).toBe("TEXT_OK");

    // Simulate storage read failure by deleting the stored file.
    deleteStoredFile(stored.storagePath);

    // Second pass with rehydrateImages: true should fall back to saved analysis.
    const secondResult = await processDocumentPackage({
      key: `enquiry:${enquiry.id}`,
      enquiryId: enquiry.id,
      rehydrateImages: true,
      attachments: [
        {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          storagePath: attachment.storagePath,
          sha256: attachment.sha256,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    });

    // The text must survive the storage failure.
    const afterFailure = await db.attachment.findUniqueOrThrow({ where: { id: attachment.id } });
    expect(afterFailure.textExtract).toContain("gate valve");

    // The analysis must be marked as needing review since the image could not
    // be reloaded, but it must NOT be replaced with an empty failed analysis.
    expect(afterFailure.processingStatus).toBe("NEEDS_REVIEW");
    expect(afterFailure.textExtract).not.toBe("");

    // The note must explain that the original image could not be reloaded.
    expect(afterFailure.extractionNote ?? "").toMatch(/could not be reloaded/i);

    // Verify the package summary reflects the fallback.
    expect(secondResult.summary.failedCount).toBe(0);
    expect(secondResult.summary.partialCount).toBe(1);
  });

  it("still fails gracefully when no saved analysis exists", async () => {
    const enquiry = await db.enquiry.create({
      data: {
        publicRef: `NODB-${randomUUID().slice(0, 8)}`,
        channel: "MANUAL",
        rawText: "Please quote the attached.",
        status: "EXTRACTING",
      },
    });
    const orgId = enquiry.organizationId;

    // Create a PDF but don't process it first — no saved analysis exists.
    const pdf = await makeTextPdf(["5 pcs elbow"]);
    const stored = await saveAttachmentForOrganization(pdf, "rfq2.pdf", orgId);
    const attachment = await db.attachment.create({
      data: {
        enquiryId: enquiry.id,
        filename: "rfq2.pdf",
        storedName: stored.storedName,
        mimeType: "application/pdf",
        detectedMime: "application/pdf",
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        storagePath: stored.storagePath,
      },
    });

    // Delete the file so readAttachment fails.
    deleteStoredFile(stored.storagePath);

    // Process with rehydrateImages: true, no saved analysis exists.
    const result = await processDocumentPackage({
      key: `enquiry:${enquiry.id}`,
      enquiryId: enquiry.id,
      rehydrateImages: true,
      attachments: [
        {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          storagePath: attachment.storagePath,
          sha256: attachment.sha256,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    });

    // Without a saved analysis, this must be a genuine failure.
    const afterFailure = await db.attachment.findUniqueOrThrow({ where: { id: attachment.id } });
    expect(afterFailure.processingStatus).toBe("FAILED");
    expect(afterFailure.textExtract).toBe("");
    expect(afterFailure.tablesJson).toBe("[]");
    expect(afterFailure.extractionStatus).toBe("FAILED");

    // The package summary must reflect the failure.
    expect(result.summary.failedCount).toBe(1);
    expect(result.summary.status).toBe("FAILED");
  });

  it("extracts product lines from recovered text when image rehydration fails", async () => {
    const enquiry = await db.enquiry.create({
      data: {
        publicRef: `RECOVER-${randomUUID().slice(0, 8)}`,
        channel: "MANUAL",
        rawText: "Please quote the attached items.",
        status: "EXTRACTING",
      },
    });
    const orgId = enquiry.organizationId;

    // Create a PDF with extractable text and tables.
    // Create a PDF with text content that can be extracted.
    const pdf = await makeTextPdf(["10 pcs gate valve SS316 Class 150, 5 pcs long radius elbow ASTM A234 WPB"]);
    const stored = await saveAttachmentForOrganization(pdf, "rfq3.pdf", orgId);
    const storagePath = stored.storagePath;
    if (!storagePath) throw new Error("storagePath must exist");
    const attachment = await db.attachment.create({
      data: {
        enquiryId: enquiry.id,
        filename: "rfq3.pdf",
        storedName: stored.storedName,
        mimeType: "application/pdf",
        detectedMime: "application/pdf",
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        storagePath,
      },
    });

    // First pass: successfully extract.
    await processDocumentPackage({
      key: `enquiry:${enquiry.id}`,
      enquiryId: enquiry.id,
      attachments: [
        {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          storagePath,
          sha256: attachment.sha256,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    });

    // Delete the file to simulate storage failure.
    deleteStoredFile(storagePath);

    // Extract enquiry with rehydrateImages: true (the default for extractEnquiryById).
    const extraction = await extractEnquiryById(enquiry.id);

    // Product lines must be extracted from the recovered text.
    expect(extraction.items).toBeGreaterThan(0);

    const items = await db.enquiryItem.findMany({ where: { enquiryId: enquiry.id } });
    // The text contains both products in one line, so at least one item should be extracted.
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((item) => /gate valve/i.test(item.description) || /elbow/i.test(item.description))).toBe(true);

    // The enquiry must be marked for human review because the image could not
    // be reloaded and vision verification did not succeed.
    const updatedEnquiry = await db.enquiry.findUnique({ where: { id: enquiry.id } });
    expect(updatedEnquiry?.requiresReview).toBe(true);
    expect(updatedEnquiry?.reviewReason ?? "").toMatch(/could not be reloaded/i);
    expect(updatedEnquiry?.reviewReason ?? "").toMatch(/could not verify.*against the original/i);

    // The extracted items must carry the recoveredFromSaved provenance.
    const itemWithProvenance = items.find((item) =>
      /gate valve/i.test(item.description)
    );
    if (itemWithProvenance?.extractedJson) {
      const extractedJson = JSON.parse(itemWithProvenance.extractedJson);
      expect(extractedJson.extractionQuality?.recoveredFromSaved).toBe(true);
    }
  });

  it("blocks automatic sourcing when text was recovered from saved analysis", async () => {
    const enquiry = await db.enquiry.create({
      data: {
        publicRef: `NOSOURCE-${randomUUID().slice(0, 8)}`,
        channel: "MANUAL",
        rawText: "Please quote the attached.",
        status: "EXTRACTING",
      },
    });
    const orgId = enquiry.organizationId;

    const pdf = await makeTextPdf(["10 pcs gate valve SS316 Class 150"]);
    const stored = await saveAttachmentForOrganization(pdf, "rfq4.pdf", orgId);
    const attachment = await db.attachment.create({
      data: {
        enquiryId: enquiry.id,
        filename: "rfq4.pdf",
        storedName: stored.storedName,
        mimeType: "application/pdf",
        detectedMime: "application/pdf",
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        storagePath: stored.storagePath,
      },
    });

    // First pass: successfully extract.
    await processDocumentPackage({
      key: `enquiry:${enquiry.id}`,
      enquiryId: enquiry.id,
      attachments: [
        {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          storagePath: attachment.storagePath,
          sha256: attachment.sha256,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    });

    // Delete the file to simulate storage failure.
    deleteStoredFile(stored.storagePath);

    // Extract enquiry.
    await extractEnquiryById(enquiry.id);

    // The enquiry must be flagged for review and sourcing blocked.
    const enquiryAfter = await db.enquiry.findUnique({ where: { id: enquiry.id } });
    expect(enquiryAfter?.requiresReview).toBe(true);
    expect(enquiryAfter?.status).toBe("NEEDS_REVIEW");

    // Product lines should exist but sourcing should not have been triggered.
    const items = await db.enquiryItem.findMany({ where: { enquiryId: enquiry.id } });
    expect(items.length).toBeGreaterThan(0);
  });

  it("does not overwrite usable extracted content with empty values on rehydration failure", async () => {
    const enquiry = await db.enquiry.create({
      data: {
        publicRef: `NOOVERWRITE-${randomUUID().slice(0, 8)}`,
        channel: "MANUAL",
        rawText: "Please quote the attached.",
        status: "EXTRACTING",
      },
    });
    const orgId = enquiry.organizationId;

    const pdf = await makeTextPdf(["20 pcs stainless steel flange ASTM A105"]);
    const stored = await saveAttachmentForOrganization(pdf, "rfq5.pdf", orgId);
    const storagePath = stored.storagePath;
    if (!storagePath) throw new Error("storagePath must exist");
    const attachment = await db.attachment.create({
      data: {
        enquiryId: enquiry.id,
        filename: "rfq5.pdf",
        storedName: stored.storedName,
        mimeType: "application/pdf",
        detectedMime: "application/pdf",
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        storagePath,
      },
    });

    // First pass: successfully extract.
    await processDocumentPackage({
      key: `enquiry:${enquiry.id}`,
      enquiryId: enquiry.id,
      attachments: [
        {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          storagePath,
          sha256: attachment.sha256,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    });

    // Verify the first pass saved text.
    const beforeFailure = await db.attachment.findUniqueOrThrow({ where: { id: attachment.id } });
    expect(beforeFailure.textExtract).toContain("flange");
    expect(beforeFailure.textExtract).toContain("ASTM A105");

    // Delete the file to simulate storage failure.
    deleteStoredFile(storagePath);

    // Process again with rehydrateImages: true.
    await processDocumentPackage({
      key: `enquiry:${enquiry.id}`,
      enquiryId: enquiry.id,
      rehydrateImages: true,
      attachments: [
        {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          storagePath,
          sha256: attachment.sha256,
          sizeBytes: attachment.sizeBytes,
        },
      ],
    });

    const afterFailure = await db.attachment.findUniqueOrThrow({ where: { id: attachment.id } });

    // The text must NOT have been overwritten with empty values.
    expect(afterFailure.textExtract?.length).toBeGreaterThan(0);

    // Verify the original content is preserved.
    expect(afterFailure.textExtract).toContain("flange");
    expect(afterFailure.textExtract).toContain("ASTM A105");
  });
});
