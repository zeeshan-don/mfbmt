import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { processDocumentPackage } from "../src/lib/intake/documentPackage";
import { processJob } from "../src/lib/workflow/process";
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

async function deleteStoredFile(storagePath: string): Promise<void> {
  await unlink(join(env.STORAGE_ROOT, storagePath));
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
    await deleteStoredFile(stored.storagePath);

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
    await deleteStoredFile(stored.storagePath);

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

  it("retains recovered text but never creates new historical products when image rehydration fails", async () => {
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
    await deleteStoredFile(storagePath);

    const reread=await processDocumentPackage({key:"enquiry:"+enquiry.id,enquiryId:enquiry.id,rehydrateImages:true,attachments:[{id:attachment.id,filename:attachment.filename,mimeType:attachment.mimeType,storagePath,sha256:attachment.sha256,sizeBytes:attachment.sizeBytes}]});
    expect(reread.summary.partialCount).toBe(1);
    expect(reread.documents[0].analysis.text).toMatch(/gate valve/i);
    expect(reread.documents[0].analysis.text).toMatch(/elbow/i);
    const job=await db.backgroundJob.create({data:{type:"EXTRACT_ENQUIRY",payloadJson:JSON.stringify({enquiryId:enquiry.id}),idempotencyKey:"historical-reread:"+enquiry.id}});
    expect(await processJob(job.id,"retired-image-reread")).toMatchObject({parked:true});
    expect(await db.enquiryItem.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.supplierThread.count({where:{enquiryId:enquiry.id}})).toBe(0);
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
    await deleteStoredFile(stored.storagePath);

    const reread=await processDocumentPackage({key:"enquiry:"+enquiry.id,enquiryId:enquiry.id,rehydrateImages:true,attachments:[{id:attachment.id,filename:attachment.filename,mimeType:attachment.mimeType,storagePath:attachment.storagePath,sha256:attachment.sha256,sizeBytes:attachment.sizeBytes}]});
    expect(reread.summary.partialCount).toBe(1);
    expect(reread.documents[0].analysis.text).toContain("gate valve");
    const job=await db.backgroundJob.create({data:{type:"EXTRACT_ENQUIRY",payloadJson:JSON.stringify({enquiryId:enquiry.id}),idempotencyKey:"historical-nosource:"+enquiry.id}});
    expect(await processJob(job.id,"retired-image-reread")).toMatchObject({parked:true});
    expect(await db.enquiryItem.count({where:{enquiryId:enquiry.id}})).toBe(0);
    expect(await db.backgroundJob.count({where:{type:"SOURCING_ENQUIRY",payloadJson:{contains:enquiry.id}}})).toBe(0);
    expect(await db.outboundMessage.count()).toBe(0);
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
    await deleteStoredFile(storagePath);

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
