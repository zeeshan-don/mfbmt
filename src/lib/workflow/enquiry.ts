import { db } from "../db";
import { writeAudit } from "../audit";
import { sha256 } from "../crypto";
import { parseJson, stringifyJson } from "../json";
import { classifyMessage } from "../ai/classify";
import { extractEnquiry, EXTRACTION_PROMPT_VERSION, type SourceDocument } from "../ai/extract";
import { itemDedupeKey } from "../ai/segmentation";
import { processDocumentPackage } from "../intake/documentPackage";
import type { ProcessDocumentPackageResult } from "../intake/documentPackage";
import { buildManifestFromSources, understandDocumentPacket, buildShadowComparison } from "../intake/documentUnderstanding";
import { filterSupportedInferences, inferMissingAttributes } from "../ai/attributeInference";
import {
  assertAllowedUpload,
  saveAttachmentForOrganization,
  storageReadiness,
} from "../storage";
import { requireTenantId } from "../tenant";
import { getCurrentOrganization } from "../organization";
import { applyInventoryCheck } from "../inventory/check";
import { getOrgLimits } from "../limits";
import { enqueueJob } from "./jobs";
import { nextEnquiryRef } from "./sequences";
import { JOB_TYPES } from "../constants";
import { normalizeUnit } from "../catalog/normalize";
import type { ExtractionResult } from "../validation/extraction";
import {
  canonicalPhone,
  findExclusion,
  identify,
  isPrivateCategory,
  isUnknownSender,
  parseEmailAddress,
  parseEmailDisplayName,
} from "../intake/identity";
import { downloadWhatsAppMediaWithRetry, type WhatsAppMediaRef } from "../intake/whatsapp";
import { parseInboundBody } from "../email/inboundBody";
import type { ExtractedTable } from "../intake/documents-core";
import { env } from "../env";

export type IngestInput = {
  channel: "WHATSAPP" | "EMAIL" | "MANUAL" | "DEMO";
  externalMessageId: string;
  from: string;
  fromName?: string | null;
  to?: string | null;
  toPhoneNumberId?: string | null;
  subject?: string | null;
  body: string;
  /** Original HTML body, when the mail provider supplied one. Tables are preserved. */
  bodyHtml?: string | null;
  /** Selected email headers (e.g. List-Unsubscribe, Auto-Submitted, Precedence). */
  headers?: Record<string, string> | null;
  receivedAt?: Date;
  conversationExternalId?: string | null;
  attachments?: Array<{ filename: string; buffer: Buffer }>;
  /** WhatsApp media that has not been downloaded yet. Resolved by the worker. */
  mediaRefs?: WhatsAppMediaRef[];
  whatsappPriceEligible?: boolean;
  whatsappReplyToId?: string;
};

export type IngestResult = {
  messageId: string;
  duplicate: boolean;
  ignored: boolean;
  warnings: string[];
};

/**
 * True when the sender is on the exclusion list. Callers use this BEFORE
 * downloading media or reading a request body so an excluded contact's content
 * is never fetched, let alone stored.
 */
export async function isSenderExcluded(input: {
  channel: string;
  from: string;
}): Promise<{ excluded: boolean; category: string | null; identifier: string | null }> {
  const identity = identify({ channel: input.channel, from: input.from });
  const match = await findExclusion(identity.candidates);
  return {
    excluded: Boolean(match && isPrivateCategory(match.category)),
    category: match?.category ?? null,
    identifier: match?.identifier ?? null,
  };
}

async function resolveContact(input: {
  channel: IngestInput["channel"];
  phone: string;
  email: string;
  fromName?: string | null;
  identityLabel?: string | null;
}) {
  const or = [
    ...(input.phone ? [{ phone: input.phone }] : []),
    ...(input.email ? [{ email: input.email }] : []),
  ];
  const existing = or.length > 0 ? await db.contact.findFirst({ where: { OR: or } }) : null;
  if (existing) {
    const patch: Record<string, string> = {};
    if (input.phone && !existing.phone) patch.phone = input.phone;
    if (input.email && !existing.email) patch.email = input.email;
    if (Object.keys(patch).length === 0) return existing;
    return db.contact.update({ where: { id: existing.id }, data: patch });
  }
  return db.contact.create({
    data: {
      name: input.identityLabel ?? input.fromName ?? null,
      phone: input.phone || null,
      email: input.email || null,
      kind: "UNKNOWN",
    },
  });
}

/**
 * Entry point for every inbound message.
 *
 * Order matters: identity is normalized, the exclusion list is consulted, and
 * only then is anything written. An excluded contact's body and attachments are
 * never persisted, never queued, and never sent to an AI provider.
 */
export async function ingestInboundMessage(input: IngestInput): Promise<IngestResult> {
  const existing = await db.message.findFirst({ where: { externalMessageId: input.externalMessageId } });
  if (existing) {
    return { messageId: existing.id, duplicate: true, ignored: existing.processingStatus === "IGNORED", warnings: [] };
  }

  const identity = identify({ channel: input.channel, from: input.from });
  const exclusion = await findExclusion(identity.candidates);
  const excluded = Boolean(exclusion && isPrivateCategory(exclusion.category));

  const fromName =
    input.fromName ??
    (input.channel === "EMAIL" ? parseEmailDisplayName(input.from) : null) ??
    null;

  const contact = await resolveContact({
    channel: input.channel,
    phone: identity.phone,
    email: identity.email,
    fromName,
    identityLabel: excluded ? (exclusion?.label ?? null) : null,
  });
  if (exclusion && contact.kind !== exclusion.category) {
    await db.contact.update({ where: { id: contact.id }, data: { kind: exclusion.category } });
  }

  const conversationKey =
    input.conversationExternalId ??
    identity.email ??
    (identity.phone || input.from).toLowerCase();

  // Concurrent messages from the same sender must share one conversation. A
  // read-then-create is not safe under a burst (two workers both see nothing),
  // so let the database resolve the unique key atomically.
  const conversationOrganizationId = await requireTenantId();
  const conversationWhere = {
    organizationId_channel_externalId: {
      organizationId: conversationOrganizationId,
      channel: input.channel,
      externalId: conversationKey,
    },
  };
  // The tenant guard adds an extra filter to `where`, which makes Prisma fall
  // back to a read-then-write upsert. If two senders race, the loser gets P2002;
  // the winner's row is already committed, so resolve it rather than failing.
  const conversation = await db.conversation
    .upsert({
      where: conversationWhere,
      update: {},
      create: {
        channel: input.channel,
        externalId: conversationKey,
        contactId: contact.id,
        subject: excluded ? null : (input.subject ?? null),
      },
    })
    .catch((error: unknown) => {
      if ((error as { code?: string } | null)?.code !== "P2002") throw error;
      return db.conversation.findUniqueOrThrow({ where: conversationWhere });
    });

  let bodyText = excluded ? "" : input.body.slice(0, 20_000);
  let bodyTablesJson: string | null = null;
  if (!excluded && input.bodyHtml) {
    // The plain-text part is often a flattened copy of the same table. Keep the
    // HTML tables separately so header-mapped quantities and part numbers reach
    // extraction instead of an ambiguous run of cells.
    const inbound = await parseInboundBody({ plain: bodyText, html: input.bodyHtml });
    if (!bodyText.trim() && inbound.text) bodyText = inbound.text.slice(0, 20_000);
    if (inbound.tables.length > 0) bodyTablesJson = stringifyJson(inbound.tables);
  }

  const message = await db.message.create({
    data: {
      conversationId: conversation.id,
      channel: input.channel,
      externalMessageId: input.externalMessageId,
      fromAddress: identity.email || identity.phone || input.from,
      fromName: excluded ? null : fromName,
      toAddress: excluded ? null : (input.to ?? null),
      toPhoneNumberId: input.toPhoneNumberId ?? null,
      subject: excluded ? null : (input.subject ?? null),
      body: excluded ? null : bodyText,
      bodyTablesJson: excluded ? null : bodyTablesJson,
      bodyRetained: !excluded,
      bodyHash: excluded ? null : sha256(bodyText),
      skipReason: excluded ? `Excluded contact (${exclusion?.category}). Content not stored.` : null,
      receivedAt: input.receivedAt ?? new Date(),
      processingStatus: excluded ? "IGNORED" : "QUEUED",
      rawMeta: stringifyJson({
        channel: input.channel,
        excludedCategory: excluded ? (exclusion?.category ?? null) : null,
        emailHeaders: excluded ? null : (input.headers ?? null),
        pendingMedia: excluded ? [] : (input.mediaRefs ?? []),
        whatsappPriceEligible: input.channel === "WHATSAPP" && !excluded && input.whatsappPriceEligible === true ? true : undefined,
        whatsappReplyToId: input.channel === "WHATSAPP" && !excluded ? input.whatsappReplyToId : undefined,
      }),
    },
  });

  if (excluded) {
    await writeAudit({
      action: "message.excluded_before_storage",
      entityType: "Message",
      entityId: message.id,
      actorLabel: "system",
      meta: { category: exclusion?.category ?? null, channel: input.channel, bodyStored: false, attachmentsStored: 0 },
    });
    return {
      messageId: message.id,
      duplicate: false,
      ignored: true,
      warnings: [],
    };
  }

  const warnings: string[] = [];
  // Fail closed: a misconfigured storage driver must never write a file to
  // ephemeral disk and pretend it is saved.
  const organizationId = await requireTenantId();
  const readiness = storageReadiness();
  const hasIncomingFiles = (input.attachments?.length ?? 0) > 0 || (input.mediaRefs?.length ?? 0) > 0;
  if (hasIncomingFiles && !readiness.ok) {
    warnings.push(`Files could not be stored: ${readiness.detail}`);
    await writeAudit({
      action: "storage.unavailable",
      entityType: "Message",
      entityId: message.id,
      actorLabel: "system",
      meta: { detail: readiness.detail, files: (input.attachments?.length ?? 0) + (input.mediaRefs?.length ?? 0) },
    });
  }
  for (const file of input.attachments ?? []) {
    if (!readiness.ok) break;
    const check = assertAllowedUpload(file.buffer, file.filename, { allowUnsupported: true });
    if (!check.ok) {
      warnings.push(`${file.filename}: ${check.error}`);
      continue;
    }
    const stored = await saveAttachmentForOrganization(file.buffer, check.filename, organizationId);
    try {
      await db.attachment.create({
        data: {
          messageId: message.id,
          filename: check.filename,
          storedName: stored.storedName,
          mimeType: check.mime,
          detectedMime: check.mime,
          sizeBytes: stored.sizeBytes,
          sha256: stored.sha256,
          storagePath: stored.storagePath,
        },
      });
    } catch {
      warnings.push(`${file.filename} was already received with this message.`);
    }
  }

  await enqueueJob({
    type: JOB_TYPES.INGEST_MESSAGE,
    payload: { messageId: message.id },
    idempotencyKey: `ingest:${input.externalMessageId}`,
  });

  return { messageId: message.id, duplicate: false, ignored: false, warnings };
}

/**
 * Downloads WhatsApp media that was recorded during durable intake. A transient
 * failure throws so the job retries; a permanent one is recorded and flagged for
 * review instead of silently dropping the attachment.
 */
async function resolvePendingMedia(message: {
  id: string;
  rawMeta: string | null;
}): Promise<{ downloaded: number; failures: string[] }> {
  const meta = parseJson<{ pendingMedia?: WhatsAppMediaRef[] }>(message.rawMeta, {});
  const pending = meta.pendingMedia ?? [];
  if (pending.length === 0) return { downloaded: 0, failures: [] };

  const readiness = storageReadiness();
  if (!readiness.ok) {
    return { downloaded: 0, failures: [readiness.detail] };
  }
  const organizationId = await requireTenantId();

  const failures: string[] = [];
  let downloaded = 0;
  const remaining: WhatsAppMediaRef[] = [];

  for (const ref of pending) {
    const result = await downloadWhatsAppMediaWithRetry(ref.id);
    if (!result.ok) {
      if (!result.permanent) {
        // Keep the reference so the retried job can try again.
        remaining.push(ref);
        throw new Error(`Attachment download failed: ${result.error}`);
      }
      failures.push(`${ref.filename ?? ref.id}: ${result.error}`);
      continue;
    }
    const filename =
      ref.filename ??
      `whatsapp-${ref.id}.${ref.mimeType.includes("pdf") ? "pdf" : (ref.mimeType.split("/")[1] ?? "bin").split(";")[0]}`;
    const check = assertAllowedUpload(result.buffer, filename, { allowUnsupported: true });
    if (!check.ok) {
      failures.push(`${filename}: ${check.error}`);
      continue;
    }
    const stored = await saveAttachmentForOrganization(result.buffer, check.filename, organizationId);
    try {
      await db.attachment.create({
        data: {
          messageId: message.id,
          filename: check.filename,
          storedName: stored.storedName,
          mimeType: check.mime,
          detectedMime: check.mime,
          sizeBytes: stored.sizeBytes,
          sha256: stored.sha256,
          storagePath: stored.storagePath,
        },
      });
      downloaded += 1;
    } catch {
      failures.push(`${filename}: already received.`);
    }
  }

  await db.message.update({
    where: { id: message.id },
    data: { rawMeta: stringifyJson({ ...meta, pendingMedia: remaining, mediaFailures: failures }) },
  });
  return { downloaded, failures };
}

/** Classifies a stored message and creates an enquiry only for genuine RFQs. */
export async function processInboundMessage(messageId: string): Promise<{ outcome: string; enquiryId?: string }> {
  const message = await db.message.findUnique({
    where: { id: messageId },
    include: { conversation: { include: { contact: true } }, attachments: true, enquiry: true },
  });
  if (!message) throw new Error("Message not found");
  if (message.processingStatus === "IGNORED") return { outcome: "ignored" };
  if (message.processingStatus === "PROCESSED" && message.enquiryId) {
    return { outcome: "processed", enquiryId: message.enquiryId };
  }
  if (message.enquiryId) return { outcome: "enquiry_exists", enquiryId: message.enquiryId };

  const contact = message.conversation.contact;
  const identifiers = [
    canonicalPhone(message.fromAddress),
    canonicalPhone(contact?.phone),
    parseEmailAddress(contact?.email) || parseEmailAddress(message.fromAddress),
  ].filter(Boolean);

  // The exclusion list can change between receipt and processing.
  const exclusion = await findExclusion(identifiers);
  if (exclusion && isPrivateCategory(exclusion.category)) {
    await db.attachment.deleteMany({ where: { messageId: message.id } });
    await db.message.update({
      where: { id: message.id },
      data: {
        processingStatus: "IGNORED",
        body: null,
        bodyRetained: false,
        bodyHash: null,
        subject: null,
        fromName: null,
        skipReason: `Excluded contact (${exclusion.category}).`,
      },
    });
    await writeAudit({
      action: "message.excluded_before_ai",
      entityType: "Message",
      entityId: message.id,
      actorLabel: "system",
      meta: { category: exclusion.category },
    });
    return { outcome: "ignored_personal" };
  }

  const replyMeta = parseJson<{ whatsappPriceEligible?: boolean; whatsappReplyToId?: string; emailHeaders?: Record<string, string> | null }>(message.rawMeta, {});
  if (message.channel === "WHATSAPP" && replyMeta.whatsappPriceEligible && replyMeta.whatsappReplyToId &&
      message.body && /^(?:yes(?:\s*[,!]?\s*please)?|please (?:send|prepare) (?:a |the )?(?:formal )?quot(?:ation|e))[.!]?$/i.test(message.body.trim())) {
    const { recordFormalQuotationRequest } = await import("../pricing/customerPriceReply");
    if (await recordFormalQuotationRequest(message, replyMeta.whatsappReplyToId)) {
      await db.message.update({ where: { id: message.id }, data: { processingStatus: "PROCESSED", classification: "FOLLOW_UP" } });
      return { outcome: "formal_quotation_requested" };
    }
  }
  const media = await resolvePendingMedia(message);
  if (media.failures.length > 0) {
    await writeAudit({
      action: "message.attachment_failed",
      entityType: "Message",
      entityId: message.id,
      actorLabel: "system",
      meta: { failures: media.failures },
    });
  }

  const attachmentCount = await db.attachment.count({ where: { messageId: message.id } });

  const unknownSender = await isUnknownSender({
    phone: canonicalPhone(contact?.phone ?? message.fromAddress),
    email: parseEmailAddress(contact?.email) || parseEmailAddress(message.fromAddress),
    contactKind: contact?.kind,
  });
  const allowAi = !unknownSender || env.AI_FOR_UNKNOWN_SENDERS === "true";

  const classification = await classifyMessage({
    text: message.body ?? "",
    subject: message.subject,
    channel: message.channel,
    hasAttachments: attachmentCount > 0,
    senderKind: contact?.kind,
    excludedCategory: null,
    organizationId: message.organizationId,
    from: message.fromAddress,
    headers: replyMeta.emailHeaders ?? null,
    allowAi,
  });

  await db.message.update({
    where: { id: message.id },
    data: {
      classification: classification.result.classification,
      classificationSource: classification.source,
      classificationConfidence: classification.result.confidence,
      classificationReason: classification.result.reason,
    },
  });

  const cls = classification.result.classification;
  const uncertain = classification.result.confidence < 0.65 || cls === "UNCLEAR";
  const attachmentTrouble = media.failures.length > 0;

  const baseForReview = async (reason: string) =>
    db.enquiry.create({
      data: {
        publicRef: await nextEnquiryRef(),
        channel: message.channel,
        contactId: contact?.id ?? null,
        conversationId: message.conversationId,
        customerName: contact?.name ?? message.fromName ?? null,
        customerPhone: contact?.phone ?? (message.channel === "WHATSAPP" ? canonicalPhone(message.fromAddress) : null),
        customerEmail:
          contact?.email ?? (message.channel === "EMAIL" ? parseEmailAddress(message.fromAddress) : null),
        rawText: message.body ?? "",
        classification: cls,
        classificationConfidence: classification.result.confidence,
        status: "NEEDS_REVIEW",
        requiresReview: true,
        reviewReason: reason,
      },
    });

  if (cls === "RFQ" || (cls === "UNCLEAR" && attachmentCount > 0)) {
    const enquiry = await db.enquiry.create({
      data: {
        publicRef: await nextEnquiryRef(),
        channel: message.channel,
        contactId: contact?.id ?? null,
        conversationId: message.conversationId,
        customerName: contact?.name ?? message.fromName ?? null,
        customerPhone: contact?.phone ?? (message.channel === "WHATSAPP" ? canonicalPhone(message.fromAddress) : null),
        customerEmail:
          contact?.email ?? (message.channel === "EMAIL" ? parseEmailAddress(message.fromAddress) : null),
        rawText: message.body ?? "",
        classification: cls,
        classificationConfidence: classification.result.confidence,
        status: cls === "UNCLEAR" ? "NEEDS_REVIEW" : "EXTRACTING",
        requiresReview: cls === "UNCLEAR" || uncertain || attachmentTrouble || unknownSender,
        reviewReason:
          attachmentTrouble
            ? "An attachment could not be downloaded from WhatsApp. Ask the customer to re-send it or upload it manually."
            : unknownSender
              ? "First message from an unknown sender: classified locally, not sent to an AI service. Confirm it is a quotation request."
              : cls === "UNCLEAR"
                ? `The system could not confirm this is a quotation request. ${classification.result.reason}`
                : classification.aiError
                  ? "Read without AI assistance; please check the extracted products."
                  : null,
      },
    });

    await db.message.update({
      where: { id: message.id },
      data: {
        enquiryId: enquiry.id,
        processingStatus: cls === "UNCLEAR" ? "NEEDS_REVIEW" : "PROCESSING",
      },
    });
    await db.attachment.updateMany({
      where: { messageId: message.id },
      data: { enquiryId: enquiry.id },
    });

    if ((cls === "RFQ" || (cls === "UNCLEAR" && attachmentCount > 0)) && !attachmentTrouble) {
      await enqueueJob({
        type: JOB_TYPES.EXTRACT_ENQUIRY,
        payload: { enquiryId: enquiry.id },
        idempotencyKey: `extract:${enquiry.id}`,
      });
    }
    return { outcome: "enquiry_created", enquiryId: enquiry.id };
  }

  if (cls === "AVAILABILITY" || (cls === "UNCLEAR" && attachmentCount > 0)) {
    const enquiry = await baseForReview(
      cls === "AVAILABILITY"
        ? "This asks about availability rather than asking for a quotation. Confirm if you want to prepare a quotation."
        : "The system could not tell whether this is a quotation request.",
    );
    await db.message.update({
      where: { id: message.id },
      data: { enquiryId: enquiry.id, processingStatus: "NEEDS_REVIEW" },
    });
    await db.attachment.updateMany({
      where: { messageId: message.id },
      data: { enquiryId: enquiry.id },
    });
    const { notifyOwner } = await import("../audit");
    await notifyOwner({
      type: "ENQUIRY_REVIEW",
      title: "A message needs your review",
      body: "It may be a product question rather than a quotation request.",
      link: `/enquiries/${enquiry.id}`,
    });
    return { outcome: "needs_review", enquiryId: enquiry.id };
  }

  await db.message.update({
    where: { id: message.id },
    data: { processingStatus: "PROCESSED" },
  });
  return { outcome: "not_rfq" };
}

/** Reads attachments, extracts line items, checks stock and queues sourcing. */
export async function extractEnquiryById(
  enquiryId: string,
  options: { forceDocumentProcessing?: boolean } = {},
): Promise<{ items: number; requiresReview: boolean }> {
  const enquiry = await db.enquiry.findUnique({
    where: { id: enquiryId },
    include: { attachments: true, items: true },
  });
  if (!enquiry) throw new Error("Enquiry not found");

  await db.enquiry.update({ where: { id: enquiry.id }, data: { status: "EXTRACTING" } });

  const sourceMessage = await db.message.findUnique({ where: { enquiryId: enquiry.id } });
  const previouslyRead = new Set(
    enquiry.attachments.filter((attachment) => Boolean(attachment.textExtract)).map((attachment) => attachment.id),
  );
  const documents: SourceDocument[] = [];
  const newlyExtractedDocs: SourceDocument[] = [];

  let packageResult: ProcessDocumentPackageResult | null = null;
  if (enquiry.attachments.length > 0) {
    try {
      packageResult = await processDocumentPackage({
        key: `enquiry:${enquiry.id}`,
        enquiryId: enquiry.id,
        messageId: sourceMessage?.id ?? null,
        force: options.forceDocumentProcessing,
        // The stored analysis keeps text and tables but never page images. Every
        // extraction re-reads the private original so vision input exists again.
        rehydrateImages: true,
        attachments: enquiry.attachments.map((attachment) => ({
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          storagePath: attachment.storagePath,
          sha256: attachment.sha256,
          sizeBytes: attachment.sizeBytes,
        })),
      });
      for (const entry of packageResult.documents) {
        const analysis = entry.analysis;
        // Always include documents that carry usable text or tables, even when
        // the original image could not be reloaded and the analysis was
        // recovered from a previously persisted result. The vision pass did
        // not succeed, so the enquiry will be marked for human review below.
        const hasUsableText = analysis.text && analysis.text.trim().length > 0;
        const hasTables = (analysis.tables?.length ?? 0) > 0;
        const hasImages = (analysis.images?.length ?? 0) > 0;
        if (!hasUsableText && !hasTables && !hasImages) continue;
        const sourceDoc: SourceDocument = {
          filename: entry.filename,
          kind:
            analysis.format === "PDF"
              ? "pdf"
              : ["JPEG", "PNG", "WEBP", "HEIC", "TIFF", "BMP", "GIF"].includes(analysis.format)
                ? "image"
                : ["XLSX", "CSV", "TSV"].includes(analysis.format)
                  ? "excel"
                  : "text",
          text: analysis.text,
          pageCount: analysis.pageCount,
          pages: analysis.pages,
          unreadable: analysis.unreadable,
          images: analysis.images,
          imagePages: analysis.imagePages,
          tables: analysis.tables,
          // Record whether this document's text was recovered from a saved
          // analysis because the original image could not be reloaded.
          recoveredFromSaved: Boolean(analysis.unreadable) && Boolean(hasUsableText) && !hasImages,
        };
        documents.push(sourceDoc);
        if (!previouslyRead.has(entry.attachmentId)) newlyExtractedDocs.push(sourceDoc);
      }
    } catch (error) {
      // The message and original files must survive a package-level failure.
      // Existing extraction rows remain usable, and the owner can retry.
      console.error("[enquiry] document package processing failed", {
        enquiryId: enquiry.id,
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
      await writeAudit({
        action: "documents.package_failed",
        entityType: "Enquiry",
        entityId: enquiry.id,
        actorLabel: "system",
        meta: { attachments: enquiry.attachments.length },
      }).catch(() => undefined);
    }
  }

  // A rich email body carries its own tables. They are extracted once from the
  // stored HTML and kept with the same provenance as an attachment table.
  const bodyTables = parseJson<ExtractedTable[]>(sourceMessage?.bodyTablesJson ?? "[]", []);
  const bodyDocument: SourceDocument | null =
    bodyTables.length > 0
      ? { filename: "Email body", kind: "text", text: "", tables: bodyTables }
      : null;

  // Failed, partial and password-protected files all need a human look. A
  // successful OCR read is still a caveat, but it does not erase the lines.
  const unreadableFiles = await db.attachment.count({
    where: {
      enquiryId: enquiry.id,
      OR: [
        { extractionStatus: "FAILED" },
        { processingStatus: { in: ["FAILED", "PARTIAL", "NEEDS_REVIEW", "PASSWORD_PROTECTED"] } },
      ],
    },
  });

  if (enquiry.items.length > 0 && newlyExtractedDocs.length === 0 && !options.forceDocumentProcessing) {
    // Inventory checks were deferred to CHECK_INVENTORY_BATCH. Only re-queue
    // the batch if there are items that have not been checked yet.
    const uncheckedIds = enquiry.items.filter((item) => item.inventoryStatus === "UNCHECKED").map((item) => item.id);
    if (uncheckedIds.length > 0) {
      await enqueueJob({
        type: JOB_TYPES.CHECK_INVENTORY_BATCH,
        payload: { enquiryId: enquiry.id, itemIds: uncheckedIds },
        idempotencyKey: `inventory-batch:${enquiry.id}`,
      });
    }
    const refreshed = await db.enquiryItem.findMany({ where: { enquiryId: enquiry.id } });
    // Missing attributes are shown on the individual line, so they no longer
    // flag the whole request; only an unreadable file or an empty result does.
    const unresolvedSource = refreshed.some((item) =>
      parseJson<string[]>(item.missingFields, []).some((field) => field === "Product type" || field === "Finish (confirm)"),
    );
    // Even when items already exist, if any document was recovered from a saved
    // analysis because the original image could not be reloaded, the enquiry
    // must still be flagged for human review.
    const hasRecoveredDocuments = documents.some((doc) => doc.recoveredFromSaved === true);
    const needsReview = unreadableFiles > 0 || refreshed.length === 0 || unresolvedSource || hasRecoveredDocuments;
    await db.enquiry.update({
      where: { id: enquiry.id },
      data: {
        status: needsReview ? "NEEDS_REVIEW" : "READY",
        requiresReview: needsReview,
        reviewReason: needsReview
          ? (enquiry.reviewReason ??
            (hasRecoveredDocuments
              ? "The page images could not be reloaded from storage, so the extracted text was recovered from a previously saved analysis. The original file needs to be read again and the products verified before sourcing."
              : unreadableFiles > 0
              ? "Some pages or files need a quick check. Please compare the products with the original document."
              : unresolvedSource
              ? "Some product types or finishes need confirmation against the original document."
              : "No product lines could be found in this request. Please add them or check the original document."))
          : null,
      },
    });
    return { items: refreshed.length, requiresReview: needsReview };
  }

  const organization = await getCurrentOrganization();
  const industrialSpecs = organization?.procurementProfile === "INDUSTRIAL";
  const limits = await getOrgLimits();
  // The body is never dropped when an attachment exists: it may carry urgency,
  // a requested delivery window, certifications, shipping instructions or even
  // genuine product lines that are absent from the attachment.
  const extractionText = enquiry.rawText;
  const extractionDocuments = [
    ...(enquiry.items.length > 0 && !options.forceDocumentProcessing ? newlyExtractedDocs : documents),
    ...(bodyDocument ? [bodyDocument] : []),
  ];
  let extraction = await extractEnquiry(
    {
      text: extractionText,
      subject: sourceMessage?.subject ?? null,
      documents: extractionDocuments,
    },
    {
      industrial: industrialSpecs,
      enquiryId: enquiry.id,
      // An explicit re-process must bypass the extraction cache so the images
      // and the current prompt are actually used again.
      force: options.forceDocumentProcessing,
    },
  );

  // Optional second AI pass for low-confidence extractions. Only runs when the
  // owner has enabled it; the pass is kept only if it reduces missing fields.
  if (limits.lowConfidenceSecondPass && extraction.source === "ai" && !(env.VERCEL_ENV === "preview" && extraction.vision?.attempted)) {
    const missingCount = (result: typeof extraction) =>
      (result.items ?? []).reduce((sum, item) => sum + (item.missingFields?.length ?? 0), 0);
    const hasGaps = missingCount(extraction) > 0;
    if (hasGaps) {
      try {
        const second = await extractEnquiry(
          {
            text: enquiry.rawText,
            subject: sourceMessage?.subject ?? null,
            documents: bodyDocument ? [...documents, bodyDocument] : documents,
          },
          { industrial: industrialSpecs, secondPass: true, enquiryId: enquiry.id },
        );
        if (second.source === "ai" && missingCount(second) < missingCount(extraction)) {
          extraction = second;
        }
      } catch {
        // The first pass result is retained.
      }
    }
  }
  // Shadow-mode packet understanding: runs in parallel with the existing
  // extraction and never authorizes production records. It runs after
  // extraction so the comparison can cite the lines that were just produced.
  if (packageResult && extraction.source === "ai" && documents.length > 0) {
    try {
      const manifest = buildManifestFromSources({
        enquiryId: enquiry.id,
        email: {
          id: sourceMessage?.id,
          sender: sourceMessage?.fromAddress ?? undefined,
          subject: sourceMessage?.subject ?? undefined,
          body: enquiry.rawText ?? undefined,
        },
        attachments: enquiry.attachments.map((attachment) => {
          const doc = documents.find((entry) => entry.filename === attachment.filename);
          return {
            id: attachment.id,
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            sha256: attachment.sha256,
            sizeBytes: attachment.sizeBytes,
            format: doc?.kind?.toUpperCase(),
            pageCount: doc?.pageCount ?? null,
            tables: doc?.tables,
            text: doc?.text,
          };
        }),
      });
      const planResult = await understandDocumentPacket(manifest, {
        jobType: "document.understanding.shadow",
        enquiryId: enquiry.id,
      });
      if (planResult.ok) {
        const comparison = buildShadowComparison({
          existingExtractionItemCount: extraction.items.length,
          plan: planResult.data,
          allDocumentIds: manifest.attachments.map((attachment) => attachment.id),
        });
        const pkg = await db.documentPackage.findUnique({ where: { id: packageResult.packageId }, select: { summaryJson: true } });
        const summary = parseJson<Record<string, unknown>>(pkg?.summaryJson ?? "{}", {});
        await db.documentPackage.update({
          where: { id: packageResult.packageId },
          data: { summaryJson: stringifyJson({ ...summary, understandingPlan: planResult.data, shadowComparison: comparison }) },
        });
      }
    } catch (error) {
      console.error("[enquiry] shadow document understanding failed", {
        enquiryId: enquiry.id,
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
    }
  }

  // Shadow-mode attribute inference: the LLM may propose values for genuinely
  // missing industrial attributes, but the proposals are stored for comparison
  // only. They never mutate the extracted line or authorize sourcing.
  if (packageResult && extraction.source === "ai" && extraction.items.length > 0) {
    try {
      const candidates = extraction.items
        .map((item, index) => ({
          index,
          description: item.description,
          category: item.industrialSpec?.category ?? item.category ?? null,
          missingFields: item.missingFields ?? [],
          knownAttributes: item.industrialSpec?.attributes ?? {},
          sourceText: item.sourceEvidence?.originalDescription ?? item.sourceRef ?? null,
        }))
        .filter((candidate) => candidate.missingFields.length > 0);
      if (candidates.length > 0) {
        const inference = await inferMissingAttributes(candidates, {
          jobType: "attributes.inference.shadow",
          enquiryId: enquiry.id,
        });
        if (inference.ok) {
          const proposals = candidates.flatMap((candidate) =>
            filterSupportedInferences(candidate, inference.data).map((attribute) => ({
              index: candidate.index,
              description: candidate.description,
              ...attribute,
            })),
          );
          const pkg = await db.documentPackage.findUnique({
            where: { id: packageResult.packageId },
            select: { summaryJson: true },
          });
          const summary = parseJson<Record<string, unknown>>(pkg?.summaryJson ?? "{}", {});
          await db.documentPackage.update({
            where: { id: packageResult.packageId },
            data: {
              summaryJson: stringifyJson({
                ...summary,
                attributeInferenceShadow: {
                  candidates: candidates.length,
                  accepted: proposals.length,
                  proposals,
                  shadowOnly: true,
                },
              }),
            },
          });
        }
      }
    } catch (error) {
      console.error("[enquiry] shadow attribute inference failed", {
        enquiryId: enquiry.id,
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
    }
  }

  if (enquiry.attachments.length > 0) {
    // Record which semantic prompt produced the product lines, so a later model
    // or prompt upgrade can identify attachments that need a controlled re-run.
    await db.attachment.updateMany({
      where: { enquiryId: enquiry.id },
      data: { promptVersion: `${EXTRACTION_PROMPT_VERSION}:${extraction.vision?.model ?? env.AI_MODEL}` },
    });
  }

  // A later attachment may repeat the original request. Keep the existing
  // lines and add only genuinely new requests.
  const existingKeys = new Set(
    enquiry.items.map((item) =>
      `${itemDedupeKey({
        description: item.description,
        quantity: item.quantity,
        unit: item.unit,
        size: item.size,
        material: item.material,
        grade: item.grade,
        pressureRating: item.pressureRating,
        schedule: item.schedule,
        standard: item.standard,
      })}|${item.sourceRef ?? ""}`,
    ),
  );
  let lineNo = await db.enquiryItem.count({ where: { enquiryId: enquiry.id } }).then((count) => count + 1);
  const existingSourceRefs = new Set(enquiry.items.map((row) => row.sourceRef).filter(Boolean));
  const createdIds: string[] = [];
  for (const item of extraction.items) {
    const key = `${itemDedupeKey(item)}|${item.sourceRef ?? ""}`;
    if (existingKeys.has(key)) continue;
    // On a forced re-extraction, skip only lines whose source reference was
    // already persisted, so a successful retry does not duplicate a row while
    // genuinely separate source rows are preserved.
    if (options.forceDocumentProcessing && item.sourceRef && existingSourceRefs.has(item.sourceRef)) continue;
    existingKeys.add(key);
    if (item.sourceRef) existingSourceRefs.add(item.sourceRef);
    const created = await db.enquiryItem.create({
      data: {
        enquiryId: enquiry.id,
        lineNo: lineNo++,
        description: item.description,
        rawText: item.sourceRef ?? null,
        category: item.category ?? null,
        brand: item.brand ?? null,
        size: item.size ?? null,
        material: item.material ?? null,
        grade: item.grade ?? null,
        pressureRating: item.pressureRating ?? null,
        schedule: item.schedule ?? null,
        standard: item.standard ?? null,
        unit: normalizeUnit(item.unit),
        quantity: item.quantity ?? 0,
        missingFields: stringifyJson(item.missingFields ?? []),
        confidence: stringifyJson(item.confidence ?? {}),
        sourceRef: item.sourceEvidence?.rowRef ?? item.sourceRef ?? null,
        clarificationQuestion: item.clarificationQuestion,
        reviewStatus:
          item.rowReview?.flags?.length ? "NEEDS_CLARIFICATION" : "PENDING",
        // Keep how this line was read with the line itself, so a later reviewer
        // can tell vision extraction from a text-only fallback.
        extractedJson: stringifyJson({
          ...item,
          extractionQuality: {
            source: extraction.source,
            vision: extraction.vision ?? null,
            // When the original image could not be reloaded and text was
            // recovered from a saved analysis, record that so the reviewer
            // knows this line was not verified by a fresh vision read.
            recoveredFromSaved: extractionDocuments.some(
              (doc) => doc.recoveredFromSaved === true && doc.text.includes(item.sourceRef ?? ""),
            ) || documents.some((doc) => doc.recoveredFromSaved === true),
          },
        }),
        industrialSpecJson: item.industrialSpec ? stringifyJson(item.industrialSpec) : null,
        fastenerSpecJson: item.fastenerSpec ? stringifyJson(item.fastenerSpec) : null,
        fastenerType: item.fastenerSpec?.type ?? null,
        diameter: item.fastenerSpec?.diameter ?? null,
        threadSeries: item.fastenerSpec?.threadSeries ?? null,
        pitchMm: item.fastenerSpec?.pitchMm ?? null,
        lengthMm: item.fastenerSpec?.lengthMm ?? null,
        propertyClass: item.fastenerSpec?.propertyClass ?? null,
        finish: item.fastenerSpec?.finish ?? null,
        specSource: "EXTRACTED",
        inventoryStatus: "UNCHECKED",
      },
    });
    createdIds.push(created.id);
  }
  await writeAudit({
    action: "enquiry.items_extracted",
    entityType: "Enquiry",
    entityId: enquiry.id,
    actorLabel: extraction.source === "ai" ? "ai" : "rule-parser",
    meta: {
      candidates: extraction.items.length,
      added: createdIds.length,
      duplicatesSkipped: extraction.items.length - createdIds.length,
      source: extraction.source,
      vision: extraction.vision ?? null,
    },
  });

  const items = await db.enquiryItem.findMany({ where: { enquiryId: enquiry.id } });
  // Incomplete attributes stay on their line (they already carry a clarification
  // question and are never sourced). Flagging the whole request for them made
  // every ordinary quotation look broken.
  const context = extraction.extraction.customerContext;
  const requestedDeliveryDate =
    extraction.extraction.deliveryDate && /^\d{4}-\d{2}-\d{2}/.test(extraction.extraction.deliveryDate)
      ? new Date(extraction.extraction.deliveryDate)
      : null;
  const responseDeadline =
    extraction.extraction.responseDeadline && /^\d{4}-\d{2}-\d{2}/.test(extraction.extraction.responseDeadline)
      ? new Date(extraction.extraction.responseDeadline)
      : null;
  const deadlineExpired =
    responseDeadline != null && responseDeadline.getTime() + 24 * 60 * 60 * 1000 < Date.now();
  // Images are the only record of a photographed or scanned RFQ. When those
  // images were not actually read by a vision model, the lines still exist but
  // they are not verified enough for an automatic supplier search.
  const imageCount = documents.reduce((sum, doc) => sum + (doc.images?.length ?? 0), 0);
  const visionVerified = extraction.source === "ai" && extraction.vision?.succeeded === true;
  const incompleteVision = Boolean(extraction.vision?.attempted && extraction.extraction.unreadableParts.length);
  const hasOcrRowsToReview = extraction.items.some((item) => item.rowReview?.flags.includes("ocr_needs_verification"));
  const previousCatalog = parseJson<Partial<ExtractionResult>>(enquiry.extractedJson, {}).catalogEntries ?? [];
  const catalogEntries = new Map(previousCatalog.map((entry) => [entry.sourceRef, entry]));
  for (const entry of extraction.extraction.catalogEntries ?? []) catalogEntries.set(entry.sourceRef, entry);
  // A document whose text was recovered from a saved analysis because the
  // original image could not be reloaded must not be treated as vision-
  // verified. The enquiry needs human review and automatic sourcing stays
  // blocked until someone confirms the original file can be read again.
  const recoveredFromSaved = documents.some((doc) => doc.recoveredFromSaved === true);
  const autoSourcingBlocked = incompleteVision || ((imageCount > 0 || recoveredFromSaved) && !visionVerified);
  const unresolvedSource = extraction.items.some((item) =>
    item.sourceEvidence?.productType?.ambiguous || item.sourceEvidence?.finish?.disagreement,
  );
  // A rate-limited or timed-out AI pass is transient: the enquiry should keep
  // going on the rule-based fallback and be retried automatically once the
  // provider recovers, instead of being parked for human review. Per-day quotas
  // are NOT retried (they will not reset within the retry window).
  const isTransientAiFailure =
    extraction.source === "rule" &&
    !!extraction.aiError &&
    !extraction.dailyQuota &&
    (extraction.aiFailureKind === "rate_limit" ||
      extraction.aiFailureKind === "timeout" ||
      extraction.aiFailureKind === "server_error" ||
      /rate|429|timeout|timed out|502|503|504|unavailable|quota|limit/i.test(extraction.aiError));

  let requiresReview =
    items.length === 0 ||
    unreadableFiles > 0 ||
    (extraction.source === "rule" && !isTransientAiFailure) ||
    autoSourcingBlocked;
  if (deadlineExpired) requiresReview = true;

  await db.enquiry.update({
    where: { id: enquiry.id },
    data: {
      status: requiresReview ? "NEEDS_REVIEW" : "READY",
      requiresReview,
      extractionConfidence: extraction.extraction.classificationConfidence,
      extractedJson: stringifyJson({ ...extraction.extraction, catalogEntries: [...catalogEntries.values()] }),
      deliveryLocation: context?.deliveryLocation ?? extraction.extraction.deliveryLocation ?? undefined,
      deliveryDate: requestedDeliveryDate ?? undefined,
      responseDeadline: responseDeadline ?? undefined,
      responseDeadlineEvidence:
        extraction.extraction.responseDeadlineEvidence?.quote ??
        extraction.extraction.responseDeadlineEvidence?.value ??
        null,
      urgency: context?.urgency ?? null,
      requestedDeliveryTimeframe: context?.requestedDeliveryTimeframe ?? null,
      customerInstructionsJson: stringifyJson(context?.instructions ?? []),
      reviewReason: requiresReview
        ? deadlineExpired
          ? `The customer's bid deadline (${responseDeadline?.toISOString().slice(0, 10)}) has passed. Confirm whether a late submission is still accepted before quoting.`
          : recoveredFromSaved
            ? "The page images could not be reloaded from storage, so the extracted text was recovered from a previously saved analysis. The original file needs to be read again and the products verified before sourcing."
            : hasOcrRowsToReview
            ? "Products were recovered with OCR. Compare the highlighted rows with the original before sourcing."
            : incompleteVision
            ? extraction.vision?.error ?? "Some pages could not be read completely. Check the page details before sourcing."
            : items.length === 0 && catalogEntries.size > 0
            ? "Catalog details are available below. To request a quote, specify the variants and quantities you need."
            : unreadableFiles > 0
            ? "Some attachments need a quick check. Please compare the products with the original document."
            : autoSourcingBlocked
              ? "The page images were not verified by the AI vision model, so these lines were not sourced automatically. Compare them with the original attachment, then review and source them."
              : unresolvedSource
                ? "Some product types or finishes need confirmation against the original document."
                : items.length === 0
                  ? "No product lines could be found. Please add them or check the original document."
                  : extraction.aiError
                    ? "Products were read without AI assistance. Please check them before sourcing."
                    : "Please check the extracted products."
        : null,
    },
  });

  // Defer inventory checks to a separate batch job so extraction is not
  // blocked by sequential per-item stock lookups. The batch job runs them in
  // parallel with a controlled concurrency ceiling.

  // When the AI was rate-limited or timed out, schedule an automatic retry so
  // the enquiry is re-read once the provider recovers, instead of staying on
  // the rule-based fallback. The retry runs forced re-extraction. Per-day quotas
  // are never retried. Attempts are capped and use exponential backoff.
  if (isTransientAiFailure) {
    try {
      const existingRetries = await db.backgroundJob.count({
        where: {
          type: JOB_TYPES.EXTRACT_ENQUIRY,
          status: { in: ["QUEUED", "PROCESSING", "FAILED"] },
          payloadJson: { contains: enquiry.id },
        },
      });
      if (existingRetries < 4) {
        const attempt = existingRetries + 1;
        const delayMs = Math.min(15 * 60 * 1000, 5 * 60 * 1000 * Math.pow(2, attempt - 1));
        const bucket = Math.floor(Date.now() / 300_000);
        await enqueueJob({
          type: JOB_TYPES.EXTRACT_ENQUIRY,
          payload: { enquiryId: enquiry.id, forceDocumentProcessing: true },
          idempotencyKey: `reextract:${enquiry.id}:${bucket}`,
          runAfter: new Date(Date.now() + delayMs),
          maxAttempts: 4,
        });
      } else {
        // Retries exhausted: surface a neutral alert so the owner can intervene.
        try {
          const { notifyOwner } = await import("../audit");
          await notifyOwner({
            type: "ENQUIRY_REVIEW",
            title: "An enquiry could not be read automatically",
            body: "Automatic retries were exhausted. Please review the request manually.",
            link: `/enquiries/${enquiry.id}`,
          });
        } catch {
          // best-effort
        }
      }
    } catch (error) {
      console.warn("[enquiry] could not enqueue AI retry:", error instanceof Error ? error.message : error);
    }
  }

  if (createdIds.length > 0) {
    await enqueueJob({
      type: JOB_TYPES.CHECK_INVENTORY_BATCH,
      payload: { enquiryId: enquiry.id, itemIds: createdIds },
      idempotencyKey: `inventory-batch:${enquiry.id}`,
    });
  }

  let sourcingSlots = limits.maxItemsPerEnquiry;
  let cappedItems = 0;
  for (const item of items) {
    const rowReview = parseJson<{ rowReview?: { flags?: string[]; reviewed?: boolean } }>(
      item.extractedJson,
      {},
    ).rowReview;
    // A review flag must actually stop unsafe automatic sourcing: a row the
    // vision pass was unsure about waits for the human, while unflagged rows
    // continue automatically.
    const rowNeedsReview = Boolean(rowReview?.flags?.length && !rowReview.reviewed);
    // Missing specs are not a blocker: the supplier can quote provisionally and
    // the RFQ carries clarification questions for whatever is unresolved. Only
    // a vision/review gate or a zero quantity stops automatic sourcing.
    if (!autoSourcingBlocked && !rowNeedsReview && item.quantityToSource > 0) {
      if (sourcingSlots <= 0) {
        cappedItems += 1;
        continue;
      }
      sourcingSlots -= 1;
      // Deep research is the normal automatic strategy: it searches every
      // configured provider, expands directory listings into individual
      // suppliers, investigates websites and catalogues, and qualifies product
      // matches before anything is presented as an offer. QUICK remains an
      // explicit lower-cost mode (and the fallback when web search is off,
      // where only the internal supplier directory can be searched).
      if (limits.sourcingMode === "QUICK" || !limits.webSearchEnabled) {
        await enqueueJob({
          type: JOB_TYPES.RUN_SOURCING,
          payload: { enquiryItemId: item.id },
          idempotencyKey: `sourcing:${item.id}`,
        });
      } else {
        await enqueueJob({
          type: JOB_TYPES.RUN_DEEP_RESEARCH,
          payload: { enquiryItemId: item.id },
          idempotencyKey: `deep-research:${item.id}`,
          maxAttempts: 2,
        });
      }
    }
  }
  // Sourcing-cap overflow is informational; it is already visible on the enquiry
  // page, so we do not raise an alert for it.
  if (cappedItems > 0) {
    console.info(`[enquiry] ${cappedItems} item(s) kept for review (not auto-sourced) on enquiry ${enquiry.id}`);
  }

  // Only alert when the enquiry actually needs a human decision. Auto-sourced
  // enquiries are visible in the enquiries list and need no alert.
  if (items.length > 0 && requiresReview) {
    const { notifyOwner } = await import("../audit");
    await notifyOwner({
      type: "ENQUIRY_REVIEW",
      title: "A new enquiry needs your review",
      body: `${items.length} product${items.length === 1 ? "" : "s"} read from the request.`,
      link: `/enquiries/${enquiry.id}`,
    });
  }

  if ((sourceMessage?.channel === "WHATSAPP" || sourceMessage?.channel === "EMAIL") && enquiry.attachments.length === 0) {
    const { prepareCustomerPriceReply } = await import("../pricing/customerPriceReply");
    await prepareCustomerPriceReply(enquiry.id).catch(async () => {
      await writeAudit({ action: "whatsapp.price_reply_draft_failed", entityType: "Enquiry", entityId: enquiry.id, actorLabel: "system" });
    });
  }
  return { items: items.length, requiresReview };
}

/** Manual re-run of the inventory comparison for every line. Kept sequential so
 * the caller (a manual admin action) sees clear progress. For automatic flows,
 * use CHECK_INVENTORY_BATCH instead.
 */
export async function checkEnquiryInventory(enquiryId: string) {
  const items = await db.enquiryItem.findMany({ where: { enquiryId } });
  for (const item of items) {
    await applyInventoryCheck(item.id);
  }
  return items.length;
}

/** Kept for callers that used the old helper name. */
export const normalizeIdentifier = (value: string | null | undefined): string =>
  value && value.includes("@") ? (parseEmailAddress(value) || value.trim().toLowerCase()) : canonicalPhone(value);
