import { createHash } from "node:crypto";
import { db } from "../db";
import { stringifyJson, parseJson } from "../json";
import { readAttachment } from "../storage";
import { requireTenantId } from "../tenant";
import { writeAudit } from "../audit";
import {
  DOCUMENT_FORMATS,
  type DocumentFormatId,
  type FormatDetection,
} from "./formats";
import {
  analyzeDocument,
  friendlyDocumentError,
  summarizeDocumentPackage,
  type AnalyzedDocument,
  type DocumentPackageSummary,
  type DocumentQuality,
  type DocumentProcessingStage,
  type DocumentProcessingStatus,
} from "./documentIntelligence";
import type { ExtractedTable } from "./documents-core";

export type { DocumentPackageSummary } from "./documentIntelligence";

/**
 * Persists the unified document-processing result and the package-level review
 * summary. A single unreadable attachment never prevents the other attachments
 * from being processed or the original files from being retained.
 */

export const DOCUMENT_PARSER_VERSION = "2026-12-10.procurement-evidence.3";

/**
 * Formats whose vision input is a page render or the photo itself. These images
 * are intentionally transient: they are never written to the database, so a
 * stored analysis cannot carry them into a later extraction.
 */
const VISION_TRANSIENT_FORMATS: DocumentFormatId[] = [
  "PDF",
  "JPEG",
  "PNG",
  "WEBP",
  "HEIC",
  "TIFF",
  "BMP",
  "GIF",
];

export function visionImagesAreTransient(format: DocumentFormatId): boolean {
  return VISION_TRANSIENT_FORMATS.includes(format);
}

export type PackageAttachment = {
  id: string;
  filename: string;
  mimeType: string;
  storagePath: string;
  sha256: string;
  sizeBytes?: number;
};

export type ProcessDocumentPackageInput = {
  key: string;
  enquiryId?: string | null;
  messageId?: string | null;
  supplierReplyId?: string | null;
  attachments?: PackageAttachment[];
  /** Explicit owner request: re-read files even when a prior result exists. */
  force?: boolean;
  /**
   * Rebuild transient vision images from the private stored attachment instead
   * of reusing a text/tables-only cached analysis. Never persists base64.
   */
  rehydrateImages?: boolean;
};

export type ProcessedPackageDocument = {
  attachmentId: string;
  filename: string;
  analysis: AnalyzedDocument;
  originalBytesVerified?: boolean;
};

export type ProcessDocumentPackageResult = {
  packageId: string;
  summary: DocumentPackageSummary;
  documents: ProcessedPackageDocument[];
};

function detectionFromStored(
  format: DocumentFormatId,
  metadata: Record<string, unknown>,
): FormatDetection {
  const info = DOCUMENT_FORMATS[format] ?? DOCUMENT_FORMATS.UNKNOWN;
  return {
    format: info.id,
    info,
    mime: info.mime,
    extension: typeof metadata.extension === "string" ? metadata.extension : "",
    extensionMismatch: metadata.extensionMismatch === true,
    declaredMimeMismatch: metadata.declaredMimeMismatch === true,
    encrypted: metadata.encrypted === true,
    note: typeof metadata.detectionNote === "string" ? metadata.detectionNote : null,
  };
}

function storedAnalysis(attachment: {
  id: string;
  filename: string;
  detectedFormat: string | null;
  detectedMime: string | null;
  textExtract: string | null;
  pageCount: number | null;
  extractionStatus: string;
  extractionNote: string | null;
  processingStatus: string;
  processingStage: string | null;
  qualityJson: string | null;
  tablesJson: string | null;
  metadataJson: string | null;
}, options: { requireImages?: boolean } = {}): AnalyzedDocument | null {
  if (!attachment.textExtract && !attachment.tablesJson && !attachment.qualityJson) return null;
  const format = (attachment.detectedFormat ?? "UNKNOWN") as DocumentFormatId;
  // A cached row restores text and tables only. When the caller needs vision,
  // the original file must be re-read so page renders/photos exist again.
  if (options.requireImages && visionImagesAreTransient(format)) return null;
  const { pageEvidence, ...metadata } = parseJson<Record<string, unknown>>(attachment.metadataJson ?? "{}", {});
  const pages = Array.isArray(pageEvidence) ? pageEvidence as AnalyzedDocument["pages"] : undefined;
  const detection = detectionFromStored(format, metadata);
  const quality = parseJson<DocumentQuality>(attachment.qualityJson ?? "null", {
    status: "FAILED",
    score: 0,
    textDensity: null,
    issues: [],
    pages: [],
    tables: 0,
    tableRows: 0,
  });
  const tables = parseJson<ExtractedTable[]>(attachment.tablesJson ?? "[]", []);
  const status = attachment.extractionStatus as AnalyzedDocument["status"];
  return {
    text: attachment.textExtract ?? "",
    pageCount: attachment.pageCount,
    pages,
    status,
    ocrUsed: pages?.some((page) => page.ocr) || status === "OCR_USED",
    note: attachment.extractionNote,
    unreadable: status === "FAILED" || attachment.processingStatus === "NEEDS_REVIEW",
    format,
    detectedMime: attachment.detectedMime ?? detection.mime,
    encrypted: attachment.processingStatus === "PASSWORD_PROTECTED",
    tables,
    metadata: metadata as AnalyzedDocument["metadata"],
    quality,
    detection,
    processingStatus: attachment.processingStatus as DocumentProcessingStatus,
    processingStage: (attachment.processingStage ?? "VALIDATED") as DocumentProcessingStage,
  };
}

function failedAnalysis(message: string): AnalyzedDocument {
  const info = DOCUMENT_FORMATS.UNKNOWN;
  return {
    text: "",
    pageCount: null,
    status: "FAILED",
    metadata: { failureCode: "FILE_READ_ERROR" },
    note: message,
    unreadable: true,
    format: "UNKNOWN",
    detectedMime: info.mime,
    quality: {
      status: "FAILED",
      score: 0,
      textDensity: null,
      issues: [{ code: "PARSER_CAVEAT", severity: "ERROR", message }],
      pages: [],
      tables: 0,
      tableRows: 0,
    },
    detection: {
      format: "UNKNOWN",
      info,
      mime: info.mime,
      extension: "",
      extensionMismatch: false,
      declaredMimeMismatch: false,
      encrypted: false,
      note: message,
    },
    processingStatus: "FAILED",
    processingStage: "VALIDATED",
  };
}

async function ensurePackage(input: ProcessDocumentPackageInput): Promise<{ id: string }> {
  const organizationId = await requireTenantId();
  const existing = await db.documentPackage.findFirst({ where: { key: input.key } });
  if (existing) {
    return db.documentPackage.update({
      where: { id: existing.id },
      data: {
        enquiryId: input.enquiryId ?? existing.enquiryId,
        messageId: input.messageId ?? existing.messageId,
        supplierReplyId: input.supplierReplyId ?? existing.supplierReplyId,
      },
      select: { id: true },
    });
  }
  try {
    return await db.documentPackage.create({
      data: {
        organizationId,
        key: input.key,
        enquiryId: input.enquiryId ?? null,
        messageId: input.messageId ?? null,
        supplierReplyId: input.supplierReplyId ?? null,
        status: "PROCESSING",
      },
      select: { id: true },
    });
  } catch (error) {
    // A concurrent intake can create the same package key. Resolve the winner.
    if ((error as { code?: string } | null)?.code !== "P2002") throw error;
    return db.documentPackage.findFirstOrThrow({ where: { key: input.key }, select: { id: true } });
  }
}

async function attachmentsFor(input: ProcessDocumentPackageInput): Promise<PackageAttachment[]> {
  if (input.attachments) return input.attachments;
  const where = input.enquiryId
    ? { enquiryId: input.enquiryId }
    : input.supplierReplyId
      ? { supplierReplyId: input.supplierReplyId }
      : input.messageId
        ? { messageId: input.messageId }
        : null;
  if (!where) return [];
  const rows = await db.attachment.findMany({
    where,
    select: {
      id: true,
      filename: true,
      mimeType: true,
      storagePath: true,
      sha256: true,
      sizeBytes: true,
    },
    orderBy: { createdAt: "asc" },
  });
  return rows;
}

/**
 * Processes every attachment in one related document package.
 *
 * Content hashes identify duplicates within the package; duplicate files are
 * retained but read once. Each attachment is isolated in its own try/catch so a
 * corrupt PDF cannot hide a spreadsheet or image beside it.
 */
export async function processDocumentPackage(
  input: ProcessDocumentPackageInput,
): Promise<ProcessDocumentPackageResult> {
  const pkg = await ensurePackage(input);
  const attachments = await attachmentsFor(input);
  if (attachments.length > 0) {
    await db.attachment.updateMany({
      where: { id: { in: attachments.map((attachment) => attachment.id) } },
      data: { packageId: pkg.id },
    });
  }

  const documents: ProcessedPackageDocument[] = [];
  const duplicates: Array<{ attachmentId: string; filename: string; duplicateOf: string }> = [];
  const seenHashes = new Map<string, string>();

  for (const attachment of attachments) {
    const hash = attachment.sha256 || attachment.id;
    const duplicateOf = seenHashes.get(hash);
    if (duplicateOf) {
      duplicates.push({ attachmentId: attachment.id, filename: attachment.filename, duplicateOf });
      await db.attachment.update({
        where: { id: attachment.id },
        data: {
          packageId: pkg.id,
          processingStatus: "COMPLETED",
          processingStage: "VALIDATED",
          failureCode: null,
          failureMessage: null,
          metadataJson: stringifyJson({ duplicateOf, duplicate: true }),
        },
      });
      continue;
    }
    seenHashes.set(hash, attachment.id);

    const existing = await db.attachment.findUnique({
      where: { id: attachment.id },
      select: {
        id: true,
        filename: true,
        detectedFormat: true,
        detectedMime: true,
        textExtract: true,
        pageCount: true,
        extractionStatus: true,
        extractionNote: true,
        processingStatus: true,
        processingStage: true,
        qualityJson: true,
        tablesJson: true,
        metadataJson: true,
        parserVersion: true,
      },
    });
    // When force is false and the parser version matches, prefer a cached
    // analysis. During image rehydration a cached row restores text and tables
    // only; the original file must be re-read for vision input.
    const cached =
      existing && !input.force && existing.parserVersion === DOCUMENT_PARSER_VERSION
        ? storedAnalysis(existing, { requireImages: input.rehydrateImages })
        : null;

    let analysis: AnalyzedDocument;
    let originalBytesVerified = false;
    let parserVersion: string | null = DOCUMENT_PARSER_VERSION;
    if (cached) {
      analysis = cached;
    } else {
      try {
        const buffer = await readAttachment(attachment.storagePath);
        if (input.rehydrateImages && attachment.sizeBytes === buffer.length && /^[a-f0-9]{64}$/i.test(attachment.sha256)) {
          originalBytesVerified = createHash("sha256").update(buffer).digest("hex") === attachment.sha256.toLowerCase();
        }
        analysis = await analyzeDocument(buffer, attachment.filename, {
          declaredMime: attachment.mimeType,
        });
      } catch (error) {
        parserVersion = existing?.parserVersion ?? null;
        const safe = friendlyDocumentError(error);
        // When image rehydration fails, check whether a previously successful
        // analysis exists in the database. If persisted text or structured
        // tables are available, fall back to that analysis rather than
        // replacing usable extracted content with an empty failedAnalysis.
        // This preserves the original textExtract, tablesJson, page count, and
        // useful metadata, while clearly recording that the original image
        // could not be reloaded.
        const savedAnalysis = existing
          ? storedAnalysis(existing, { requireImages: false })
          : null;
        if (savedAnalysis && (savedAnalysis.text || (savedAnalysis.tables?.length ?? 0) > 0)) {
          analysis = savedAnalysis;
          analysis.note = [analysis.note, "The original file could not be reloaded from storage; previously extracted text and tables are reused."].filter(Boolean).join(" ");
          analysis.processingStatus = "NEEDS_REVIEW";
          analysis.processingStage = "VALIDATED";
          analysis.unreadable = true;
          analysis.images = undefined;
          console.error("[document-processing]", {
            traceId: pkg.id,
            attachmentId: attachment.id,
            stage: "storage-read",
            code: "FILE_READ_ERROR",
            fallbackToSaved: true,
          });
        } else {
          analysis = failedAnalysis(safe.message);
          console.error("[document-processing]", {
            traceId: pkg.id,
            attachmentId: attachment.id,
            stage: "storage-read",
            code: "FILE_READ_ERROR",
          });
        }
      }
    }

    documents.push({ attachmentId: attachment.id, filename: attachment.filename, analysis,
      ...(originalBytesVerified ? { originalBytesVerified } : {}),
    });

    const failureStatus = ["FAILED", "UNSUPPORTED", "PASSWORD_PROTECTED"].includes(
      analysis.processingStatus,
    );
    try {
      await db.attachment.update({
        where: { id: attachment.id },
        data: {
          packageId: pkg.id,
          detectedMime: analysis.detectedMime ?? attachment.mimeType,
          detectedFormat: analysis.format,
          textExtract: analysis.text.slice(0, 80_000),
          pageCount: analysis.pageCount,
          extractionStatus: analysis.status,
          extractionNote: analysis.note,
          processingStatus: analysis.processingStatus,
          processingStage: analysis.processingStage,
          qualityJson: stringifyJson(analysis.quality),
          tablesJson: stringifyJson(analysis.tables ?? []),
          metadataJson: stringifyJson({
            ...(analysis.metadata ?? {}),
            ...(analysis.pages?.length ? { pageEvidence: analysis.pages } : {}),
            extension: analysis.detection.extension,
            extensionMismatch: analysis.detection.extensionMismatch,
            declaredMimeMismatch: analysis.detection.declaredMimeMismatch,
            encrypted: analysis.detection.encrypted,
            detectionNote: analysis.detection.note,
          }),
          parserVersion,
          processedAt: new Date(),
          failureCode: failureStatus
            ? analysis.processingStatus === "UNSUPPORTED"
              ? "UNSUPPORTED_FORMAT"
              : analysis.processingStatus === "PASSWORD_PROTECTED"
                ? "PASSWORD_PROTECTED"
                : typeof analysis.metadata?.failureCode === "string" ? analysis.metadata.failureCode : "EXTRACTION_FAILED"
            : null,
          failureMessage: failureStatus
            ? analysis.note?.slice(0, 300) ?? "The file could not be read."
            : null,
        },
      });
    } catch {
      // The original attachment must never disappear because its derived state
      // could not be written. Keep going with the rest of the package.
      console.error("[document-processing] failed to persist attachment state", {
        attachmentId: attachment.id,
      });
    }
  }

  const summary = summarizeDocumentPackage(documents, duplicates);
  await db.documentPackage.update({
    where: { id: pkg.id },
    data: {
      status: summary.status,
      summaryJson: stringifyJson(summary),
    },
  });

  await writeAudit({
    action: "documents.processed",
    entityType: "DocumentPackage",
    entityId: pkg.id,
    actorLabel: "system",
    meta: {
      attachments: summary.attachmentCount,
      completed: documents.filter((document) => document.analysis.processingStatus === "COMPLETED").length,
      partial: summary.partialCount,
      failed: summary.failedCount,
      unsupported: summary.unsupportedCount,
      tables: summary.tablesExtracted,
      ocrPages: summary.ocrPages,
      visionPages: summary.visionPages,
    },
  }).catch(() => undefined);

  return { packageId: pkg.id, summary, documents };
}
