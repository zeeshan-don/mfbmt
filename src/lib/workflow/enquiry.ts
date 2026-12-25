import { recordBillableEnquiryUsage } from "../billing/enquiryMeter";
import { db } from "../db";
import { assertExactBodyReplay, EXACT_BODY_REPLAY_ACTION, exactBodySourceFingerprint, rejectExactBodyReplay, type ExactBodyReplayConfirmation } from "./exactBodyReplay";
import { writeAudit } from "../audit";
import { sha256 } from "../crypto";
import { parseJson, stringifyJson } from "../json";
import { classifyMessage } from "../ai/classify";
import { extractEnquiry, finalizeItems, EXTRACTION_PROMPT_VERSION, type SourceDocument, type ItemDraft } from "../ai/extract";
import { itemDedupeKey } from "../ai/segmentation";
import { provePassiveRequisitionBody } from "../intake/passiveRequisitionBody";
import {applyAuthoredPacketScope,authoredPacketScope} from "../intake/authoredPacketScope";
import { processDocumentPackage } from "../intake/documentPackage";
import type { ProcessDocumentPackageResult } from "../intake/documentPackage";
import { classifyProcurementPacket, correspondenceExtraction, extractProcurementRows, hasExplicitMessageDemand, visualDemandIssue, type PacketItem } from "../intake/procurementPacket";
import { activeProcurementLines, procurementReadiness, procurementSummary } from "./procurementReadiness";
import { addExtractionHold, governExtraction } from "../intake/extractionGovernor";
import { verifyVisualDemand } from "../intake/visualDemandVerification";
import { agreeOnVisualDemand, completeVisualReadForDocuments, type ConfirmedImageLine } from "../intake/visualDemandAgreement";
import { visualCoverageIssue } from "../intake/visualSourceCoverage";
import { legacyOriginalExcerpt } from "../intake/legacySourceEvidence";
import { ambiguousInlineAmountInterpretations, ambiguousInlineOrderQuantities, ambiguousOrderQuantityReason } from "../intake/orderQuantityNotation";
import { emailCountProof } from "../intake/emailCountEvidence";
import { bodySupersessionIssue, retireProvisionalBodyReads } from "./verifiedBodySupersession";
import { preservesFirstPassRows } from "../intake/secondPassSafety";
import { verifyBodySchedule,verifyNativeBodySchedule } from "../intake/bodyScheduleProof";
import { readDemandTable } from "../intake/procurementTable";
import { orderedTableDeclaration,orderedPngRowsMatch,orderedTablePendingDetail,readOrderedPngTable } from "./orderedPngTable";
import { readIntactTableObservation } from "./retainedTableObservation";
import { attachmentIntegrityDetail, proveAttachmentIntegrityDiagnostic } from "./attachmentIntegrityDiagnostic";
import { passiveImageIntake, passiveCardReason, passiveCardExceptionReason, passiveImageReason } from "./passiveImageIntake";
import { firstOfficeTitle,inboundOfficeAttachmentHint,isAuthoredOfficeRequest,proveFirstContactOffice } from "./firstContactOffice";
import { proveWaImage,waImageTitle,waImageUnresolved,whatsappImageSha,type WaImageReceipt } from "./whatsappImageReceipt";
import { readFirstContactLocalProducts } from "./firstContactLocalProducts";
import { hasRecordedEmailAuthenticationFailure, inboundImageAttachmentHint, proveUnknownImageHold, unknownImageTitle } from "./unknownSenderImageHold";
import { proveAuthoredSingleCardDemand, provePassiveNamedCardException } from "./singleCardDemand";
import { observeAuthoredCardPacket, passivePartialCard } from "./authoredCardEvidence";
import { recordedOpaquePackagingUnit, passiveProductRouting, passiveProductReviewReason, passiveProductReadyReason } from "./passiveProductRouting";
import { closedSetTableId, conserveClosedSetDemand, closedSetCompatibilityHoldReason, closedSetQuantityHoldReason, reconcileClosedSetCount, isQuietClosedSetReview } from "../intake/closedSetDemand";
import { proveOrderedScrewAssemblyBody, orderedScrewAssemblyDraft } from "../intake/orderedScrewAssembly";
import { verifyRetainedWhatsAppProducts } from "./whatsappTextProof";
import { passiveWhatsAppFirstContactReason } from "./passiveProductRouting";
import { procurementUnit } from "../catalog/procurementUnits";
import { runSourcingForItem } from "../sourcing/engine";
import {
  assertAllowedUpload, readAttachment,
  saveAttachmentForOrganization,
  storageReadiness,
} from "../storage";
import { requireTenantId } from "../tenant";
import { getCurrentOrganization } from "../organization";
import { supplierSearchEligibility } from "./supplierSearchEligibility";
import { applyInventoryCheck } from "../inventory/check";
import { getOrgLimits } from "../limits";
import { enqueueJob } from "./jobs";
import { nextEnquiryRef } from "./sequences";
import { JOB_TYPES } from "../constants";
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
import { identifyStoredHtmlReplyScope, parseInboundBody, scopeRetainedCustomerEmail, type StoredHtmlReplyScope } from "../email/inboundBody";
import type { ExtractedTable } from "../intake/documents-core";
import { env } from "../env";

export type ParkedProcurementReceipt = {provider:"GMAIL"|"MICROSOFT365"|"ZOHO_MAIL";providerThreadId:string|null;internetMessageId:string|null;inReplyTo:string|null;references:string|null;nativeId:string|null;connectionId:string|null;mailboxRole:string|null;mailboxAddress:string|null;reason:string;relatedEnquiryId:string|null;packetDigest?:string;packetComplete?:boolean};
export type ParkedManualSource = {kind:"OWNER_MANUAL"|"UNVERIFIED_PUBLIC_SUPPLIER_FORM";actorId:string|null;quoteId:string|null;reason:string;contact?:{name:string;phone:string|null;email:string|null}};
export type IngestInput = {
  parkedManualSource?:ParkedManualSource;
  /** Non-authorizing tenant-local Zoho receipt identity; never a V2 origin. */
  zohoRetentionReceipt?: import("../email/zoho").ZohoRetentionReceipt;
  /** Verified Gmail provider transfer manifest, not caller-supplied mail content. */
  gmailSalesTransfer?: import("../email/gmailPartialTransfer").GmailSalesTransfer;
  /** Internal non-executable provenance from a matched historical or isolated reply. */
  parkedProcurementReceipt?:ParkedProcurementReceipt;
  /** Internal mailbox adapter provenance; never derived from an email header or tool argument. */
  nativeSalesOrigin?: {connectionId:string; address:string; provider:"GMAIL"|"MICROSOFT365"};
  /** Internal exact provider envelope observation. Not sender authority until the native case has verified signed MIME. */
  nativeBuyerObservation?: import("../procurement/nativeBuyerRecipient").NativeBuyerObservation;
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
  /** The mail provider could not supply every advertised attachment. */
  attachmentFetchIncomplete?: boolean;
  /** Distinct MIME parts matched one inline reference in the current email. */
  authoredInlineAttachmentAmbiguous?: boolean;
  /** WhatsApp media that has not been downloaded yet. Resolved by the worker. */
  mediaRefs?: WhatsAppMediaRef[];
  whatsappNativeImage?:boolean;
  whatsappProcurementReceipt?:{version:1;kind:"text"|"image";number:string;payloadSha:string;receivedAt:string};
  whatsappPriceEligible?: boolean;
  whatsappReplyToId?: string;
};

const contradictoryEmailSenderReason = "The recorded sender information disagrees. Confirm the original sender before sourcing.";
const ambiguousAuthoredInlineReason="More than one attachment claims the same image in the current email. Obtain a clean copy with the intended image before sourcing.";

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

/** A provider thread can include multiple participants. Only the current message's
 * recorded From binds an email enquiry to a tenant contact; Reply-To and the
 * conversation's original contact cannot substitute for it. */
function recordedEmailFrom(raw: string, headers?: Record<string, string> | null) {
  const address = parseEmailAddress(raw);
  const contradictory = Object.entries(headers ?? {}).some(([name, value]) =>
    /^from$/i.test(name.trim()) && (typeof value !== "string" || parseEmailAddress(value) !== address));
  return { address, contradictory };
}

async function exactInboundEmailContacts(email: string) {
  if (!email) return [];
  return db.contact.findMany({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, kind: true, email: true, phone: true, name: true },
  });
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
    if (input.gmailSalesTransfer && !input.attachmentFetchIncomplete && await (await import("../email/gmailPartialTransfer")).recoverGmailTransfer(existing.id,input)) {
      return {messageId:existing.id,duplicate:false,ignored:false,warnings:[]};
    }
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
  let simpleBodyTable = false;
  let htmlReplyScope:StoredHtmlReplyScope|undefined;
  let bodyTruncated = !excluded && input.channel==="EMAIL" && (input.body.length>20_000 || (input.bodyHtml?.length ?? 0)>2*1024*1024);
  if (!excluded && input.bodyHtml) {
    // The plain-text part is often a flattened copy of the same table. Keep the
    // HTML tables separately so header-mapped quantities and part numbers reach
    // extraction instead of an ambiguous run of cells.
    const inbound = await parseInboundBody({ plain: bodyText, html: input.bodyHtml });
    if (!bodyText.trim() && inbound.text) { bodyTruncated ||= inbound.text.length>20_000; bodyText = inbound.text.slice(0, 20_000); }
    if (inbound.tables.length > 0) bodyTablesJson = stringifyJson(inbound.tables);
    if(input.channel==="EMAIL") htmlReplyScope=await identifyStoredHtmlReplyScope(bodyText,input.bodyHtml);
    // Only a single, unmerged, unquoted table with every original HTML row
    // accounted for can be corroborated against the retained body cell-by-cell.
    if (!bodyTruncated && inbound.tables.length===1 && input.channel==="EMAIL") {
      const html=input.bodyHtml;
      const actualRows=html.match(/<tr\b/gi)?.length ?? 0;
      simpleBodyTable=(html.match(/<table\b/gi)?.length===1) &&
        !/<blockquote\b|gmail_quote|yahoo_quoted|divRplyFwdMsg|\b(?:rowspan|colspan|hidden)\s*[=>]|display\s*:\s*none/i.test(html) &&
        actualRows===inbound.tables[0].rows.length+1 && actualRows<500;
    }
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
      skipReason: excluded ? `Excluded contact (${exclusion?.category}). Content not stored.` : input.parkedProcurementReceipt?.reason??input.parkedManualSource?.reason??null,
      receivedAt: input.receivedAt ?? new Date(),
      processingStatus: excluded ? "IGNORED" : (input.parkedProcurementReceipt||input.parkedManualSource) ? "NEEDS_REVIEW" : "QUEUED",
      rawMeta: stringifyJson({
        channel: input.channel,
        whatsappProcurementReceipt:!excluded&&input.channel==="WHATSAPP"?input.whatsappProcurementReceipt:undefined,
        nativeSalesOrigin: !excluded && input.channel === "EMAIL" ? input.nativeSalesOrigin : undefined,
        nativeBuyerObservation: !excluded&&!bodyTruncated&&input.nativeBuyerObservation ? (await import("../procurement/nativeBuyerRecipient")).retainNativeBuyerObservation(input):undefined,
        gmailSalesTransfer: !excluded && input.channel==="EMAIL" && input.attachmentFetchIncomplete===true ? input.gmailSalesTransfer : undefined,
        zohoRetentionReceipt: !excluded && input.channel==="EMAIL" ? input.zohoRetentionReceipt : undefined,
        parkedProcurementReceipt:!excluded&&input.channel==="EMAIL"?input.parkedProcurementReceipt:undefined,
        parkedManualSource:!excluded&&input.channel==="MANUAL"?input.parkedManualSource:undefined,
        nativePendingCutoverV1: !input.parkedProcurementReceipt && !excluded && input.channel==="EMAIL" && input.nativeSalesOrigin?.connectionId && input.nativeSalesOrigin.address && ["GMAIL","MICROSOFT365"].includes(input.nativeSalesOrigin.provider) ? true : undefined,
        excludedCategory: excluded ? (exclusion?.category ?? null) : null,
        emailHeaders: excluded ? null : (input.headers ?? null),
        attachmentFetchIncomplete: !excluded && input.channel==="EMAIL" && input.attachmentFetchIncomplete===true ? true : undefined,
        authoredInlineAttachmentAmbiguous: !excluded && input.channel==="EMAIL" && input.authoredInlineAttachmentAmbiguous===true ? true : undefined,
        simpleBodyTable: !excluded && simpleBodyTable ? true : undefined,
        htmlReplyScope: !excluded ? htmlReplyScope : undefined,
        authoredRfqTermsVersion: !excluded && input.channel==="EMAIL" ? 1 : undefined,
        bodyTruncated: !excluded && input.channel==="EMAIL" && bodyTruncated ? true : undefined,
        pendingMedia: excluded ? [] : (input.mediaRefs ?? []),
        whatsappNativeImage:input.channel==="WHATSAPP"&&!excluded&&input.whatsappNativeImage===true ? true:undefined,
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
  let storageIncomplete = false;
  // Fail closed: a misconfigured storage driver must never write a file to
  // ephemeral disk and pretend it is saved.
  const organizationId = await requireTenantId();
  const readiness = storageReadiness();
  const hasIncomingFiles = (input.attachments?.length ?? 0) > 0 || (input.mediaRefs?.length ?? 0) > 0;
  if (hasIncomingFiles && !readiness.ok) {
    storageIncomplete=true;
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
      storageIncomplete=true;
      warnings.push(`${file.filename}: ${check.error}`);
      continue;
    }
    let stored: Awaited<ReturnType<typeof saveAttachmentForOrganization>>;
    try {
      stored=await saveAttachmentForOrganization(file.buffer, check.filename, organizationId);
    } catch {
      // The Message is already durable. Do not strand it by throwing before
      // its intake job is queued; treat missing bytes as an incomplete source.
      storageIncomplete=true;
      warnings.push("An attachment could not be stored.");
      continue;
    }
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
      const duplicate = await db.attachment.findFirst({where:{messageId:message.id,sha256:stored.sha256,filename:check.filename}, select:{id:true}});
      if (!duplicate) storageIncomplete=true;
      warnings.push(duplicate ? "This attachment was already received with this message." : "An attachment could not be recorded.");
    }
  }

  if ((input.channel==="EMAIL"||input.parkedManualSource) && storageIncomplete) await db.message.update({where:{id:message.id},data:{rawMeta:stringifyJson({...parseJson<Record<string,unknown>>(message.rawMeta,{}),attachmentFetchIncomplete:true})}});

  if(input.parkedProcurementReceipt||input.parkedManualSource)return { messageId:message.id, duplicate:false, ignored:false, warnings };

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
  const meta = parseJson<{ pendingMedia?: WhatsAppMediaRef[];whatsappNativeImage?:boolean;whatsappNativeImageReceipt?:WaImageReceipt }>(message.rawMeta, {});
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
  let nativeReceipt=meta.whatsappNativeImageReceipt;
  for (const ref of pending) {
    const native=meta.whatsappNativeImage===true&&pending.length===1&&(ref.mimeType==="image/png"||ref.mimeType==="image/jpeg")?ref.mimeType:null;
    const expected=native?whatsappImageSha(ref.sha256):null;
    // After a worker stops between writing the original and settling pending
    // media, reuse the same hash-bound file for this exact message, not another image.
    if(expected&&native){
      const old=await db.attachment.findFirst({where:{messageId:message.id,sha256:expected,mimeType:native}});
      if(old){
        const bytes=await readAttachment(old.storagePath).catch(()=>null);
        if(bytes&&bytes.length===old.sizeBytes&&sha256(bytes)===expected){
          nativeReceipt={version:1,mediaId:ref.id,filename:old.filename,attachmentId:old.id,sha256:expected,mimeType:native,sizeBytes:old.sizeBytes};
          downloaded+=1;continue;
        }
      }
    }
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
    if(expected&&sha256(result.buffer)!==expected){
      failures.push("WhatsApp did not supply the same image identified by its media checksum.");continue;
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
      const attachment=await db.attachment.create({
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
      if(expected&&native===check.mime&&native){
        nativeReceipt={version:1,mediaId:ref.id,filename:attachment.filename,attachmentId:attachment.id,sha256:expected,mimeType:native,sizeBytes:attachment.sizeBytes};
      }
      downloaded += 1;
    } catch {
      failures.push(`${filename}: already received.`);
    }
  }

  await db.message.update({
    where: { id: message.id },
    data: { rawMeta: stringifyJson({ ...meta, pendingMedia: remaining, mediaFailures: failures, whatsappNativeImageReceipt:nativeReceipt }) },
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

  const senderHeaders = parseJson<{ emailHeaders?: Record<string, string> | null }>(message.rawMeta, {}).emailHeaders;
  const emailFrom = message.channel === "EMAIL" ? recordedEmailFrom(message.fromAddress, senderHeaders) : null;
  const emailContacts = emailFrom ? await exactInboundEmailContacts(emailFrom.address) : [];
  const contact = emailFrom
    ? !emailFrom.contradictory && emailContacts.length === 1 ? emailContacts[0] : null
    : message.conversation.contact;
  // Keep existing privacy exclusions for the actual sender's verified contact
  // aliases, never for a different participant from the quoted thread.
  const identifiers = (emailFrom ? [emailFrom.address, ...emailContacts.map(row => canonicalPhone(row.phone))] : [
    canonicalPhone(message.fromAddress),
    canonicalPhone(contact?.phone),
    parseEmailAddress(contact?.email) || parseEmailAddress(message.fromAddress),
  ]).filter(Boolean);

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
        rawMeta: stringifyJson({ ...parseJson<Record<string,unknown>>(message.rawMeta,{}),detachedQuote:undefined }),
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

  if(parseJson<{parkedProcurementReceipt?:unknown}>(message.rawMeta,{}).parkedProcurementReceipt)return {outcome:"historical_procurement_reply_parked"};
  if(parseJson<{parkedManualSource?:unknown}>(message.rawMeta,{}).parkedManualSource)return {outcome:"manual_source_parked"};

  const replyMeta = parseJson<{attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;bodyTruncated?:boolean; whatsappPriceEligible?: boolean; whatsappReplyToId?: string; emailHeaders?: Record<string, string> | null }>(message.rawMeta, {});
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

  const unknownSender = Boolean(emailFrom?.contradictory) || await isUnknownSender({
    phone: emailFrom ? canonicalPhone(contact?.phone) : canonicalPhone(contact?.phone ?? message.fromAddress),
    email: emailFrom ? emailFrom.address : parseEmailAddress(contact?.email) || parseEmailAddress(message.fromAddress),
    contactKind: contact?.kind,
  });
  // Sender identity (UNKNOWN or CUSTOMER) does not restrict reading. Only an
  // unreliable sender record (contradictory, missing or failed authentication)
  // keeps an inbound image/office email away from AI classification.
  const unestablishedImageSender=!!(emailFrom && message.attachments.some(a=>inboundImageAttachmentHint(a)||inboundOfficeAttachmentHint(a)) &&
    (emailFrom.contradictory || !emailFrom.address || hasRecordedEmailAuthenticationFailure(senderHeaders)));
  const unestablishedWaImage=message.channel==="WHATSAPP"&&unknownSender&&
    parseJson<{whatsappNativeImage?:boolean}>(message.rawMeta,{}).whatsappNativeImage===true;
  // Once a tenant selects the procurement processor, do not transmit the same source to a legacy classifier.
  const procurementAgent = await (await import("../procurement/responsesAgent")).hasResponsesPolicy();
  const allowAi = !procurementAgent && !unestablishedWaImage && !unestablishedImageSender && !emailFrom?.contradictory;

  const authored=message.channel==="EMAIL" ? scopeRetainedCustomerEmail(message.body??"",message.subject,
    parseJson<{htmlReplyScope?:StoredHtmlReplyScope}>(message.rawMeta,{}).htmlReplyScope) : null;
  // Messages in the elected native channel are inspection cases, not RFQs. Keep this
  // before the legacy classifier and exit: neither source type nor demand is inferred here.
  if (message.channel === "EMAIL" || message.channel === "WHATSAPP") {
    const {admitNeutralCase}=await import("../procurement/caseTriage");
    const intake=await admitNeutralCase(message.id,contact?.id??null);
    if(intake?.outcome==="agent_source_held"&&message.channel==="EMAIL"){
      // Read a separately isolated local classification observation only; commercial
      // rejection survives and no alternate processor or trusted demand is created.
      await (await import("../email/unmatchedProcurementReading")).readHeldSalesMail(message.id);
    }
    if(intake)return intake;
  }
  const classification = await classifyMessage({
    text: authored?.body ?? message.body ?? "",
    subject: message.subject,
    sourceHasQuotedHistory: authored?.hasHistoricalBody,
    channel: message.channel,
    hasAttachments: attachmentCount > 0 || (message.channel==="EMAIL" && replyMeta.attachmentFetchIncomplete===true),
    senderKind: contact?.kind,
    excludedCategory: null,
    organizationId: message.organizationId,
    from: message.fromAddress,
    headers: replyMeta.emailHeaders ?? null,
    allowAi:allowAi && !authored?.ambiguousHtml,
  });

  // An acknowledgement with an inherited quote thread does not assign a
  // reattached workbook to new demand. Keep the message and bytes, not a new RFQ.
  const inheritedOfficeAcknowledgement=classification.result.classification==="UNCLEAR" && Boolean(authored?.hasHistoricalBody) &&
    /^(?:(?:dear|hi|hello)\s+(?:sir|team|all)[.,!]?\s*\n+\s*)?(?:thank you|thanks|received|noted)(?:\s+(?:for the update|with thanks))?[.! ]*$/i.test(authored?.body.trim()??"") &&
    Boolean(emailFrom?.address) && !emailFrom?.contradictory && !hasRecordedEmailAuthenticationFailure(senderHeaders) &&
    !replyMeta.attachmentFetchIncomplete && !replyMeta.bodyTruncated && !replyMeta.authoredInlineAttachmentAmbiguous &&
    message.attachments.some(inboundOfficeAttachmentHint);
  if(inheritedOfficeAcknowledgement){
    await db.message.update({where:{id:message.id},data:{classification:"FOLLOW_UP",classificationSource:"rule",
      classificationConfidence:.96,classificationReason:"An authored acknowledgement does not request new products from the quoted thread.",processingStatus:"PROCESSED"}});
    return {outcome:"classified"};
  }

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
  const attachmentTrouble = media.failures.length > 0 || (message.channel==="EMAIL" && replyMeta.attachmentFetchIncomplete===true);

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

  const unclearQuotedHtml=authored?.ambiguousHtml && (cls==="RFQ" || cls==="UNCLEAR");
  const ambiguousAuthoredInline=message.channel==="EMAIL" && replyMeta.authoredInlineAttachmentAmbiguous===true &&
    (cls==="RFQ" || cls==="UNCLEAR" || cls==="AVAILABILITY");
  if (classification.governorHold || unclearQuotedHtml || ambiguousAuthoredInline) {
    const enquiry = await baseForReview(ambiguousAuthoredInline ? ambiguousAuthoredInlineReason :
      (classification.governorHold ??
        "The plain and formatted versions disagree about which text belongs to the current request. Confirm the original current scope before sourcing."));
    await db.message.update({
      where: { id: message.id },
      data: { enquiryId: enquiry.id, processingStatus: "NEEDS_REVIEW" },
    });
    await db.attachment.updateMany({
      where: { messageId: message.id },
      data: { enquiryId: enquiry.id },
    });
    return { outcome: "needs_review", enquiryId: enquiry.id };
  }

  if (cls === "RFQ" || (cls === "UNCLEAR" && attachmentCount > 0)) {
    // A missing requested attachment blocks the extraction job below. Keep
    // both records aligned with that hold rather than advertising a job that
    // will never run. The source, classification and retained files stay put.
    const heldAtIntake = cls === "UNCLEAR" || attachmentTrouble;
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
        status: heldAtIntake ? "NEEDS_REVIEW" : "EXTRACTING",
        requiresReview: heldAtIntake || uncertain || unknownSender,
        reviewReason:
          attachmentTrouble
            ? message.channel==="EMAIL" ? "The email provider did not supply the complete attachment set. Recover the missing source before sourcing." : "An attachment could not be downloaded from WhatsApp. Ask the customer to re-send it or upload it manually."
            : emailFrom?.contradictory
              ? contradictoryEmailSenderReason
            : unknownSender
              ? "First message from an unknown sender: classified locally, not sent to an AI service. Confirm the sender before sourcing."
              : cls === "UNCLEAR"
                ? `The system could not confirm this is a quotation request. ${classification.result.reason}`
                : classification.aiError
                  ? "Read without AI assistance; please check the extracted products."
                  : null,
      },
    });
    if (cls === "RFQ") {
      await recordBillableEnquiryUsage({
        enquiryId: enquiry.id,
        publicRef: enquiry.publicRef,
        channel: message.channel,
        sourceMessageId: message.id,
        classification: cls,
        status: enquiry.status,
        demandKind: "DEMAND",
      }).catch(() => undefined);
    }

    await db.message.update({
      where: { id: message.id },
      data: {
        enquiryId: enquiry.id,
        processingStatus: heldAtIntake ? "NEEDS_REVIEW" : "PROCESSING",
      },
    });
    await db.attachment.updateMany({
      where: { messageId: message.id },
      data: { enquiryId: enquiry.id },
    });

    if (!attachmentTrouble) {
      await enqueueJob({
        type: JOB_TYPES.EXTRACT_ENQUIRY,
        payload: { enquiryId: enquiry.id },
        idempotencyKey: `extract:${enquiry.id}`,
      });
    }
    return { outcome: attachmentTrouble ? "needs_review" : "enquiry_created", enquiryId: enquiry.id };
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

  // Detached supplier mail remains correspondence. Only retain source-bound observations;
  // never create enquiry items, supplier offers, outreach, inventory or buyer pricing here.
  if (cls==="SUPPLIER" && message.direction==="INBOUND" && message.channel==="EMAIL" &&
      message.bodyRetained && authored && !authored.ambiguousHtml && !replyMeta.bodyTruncated &&
      !attachmentTrouble && !replyMeta.authoredInlineAttachmentAmbiguous && !emailFrom?.contradictory && message.organizationId===await requireTenantId()) {
    const {observeDetachedQuote}=await import("../intake/detachedQuote");
    const observation=await observeDetachedQuote({body:authored.body,hasHistory:authored.hasHistoricalBody,
      messageId:message.id,organizationId:message.organizationId,files:message.attachments,
      bodyTables:parseJson<ExtractedTable[]>(message.bodyTablesJson,[])});
    if(observation){
      const saved=await db.message.updateMany({where:{id:message.id,organizationId:message.organizationId,
        enquiryId:null,body:message.body,bodyRetained:true,rawMeta:message.rawMeta,classification:"SUPPLIER",
        processingStatus:{not:"IGNORED"}},data:{processingStatus:"PROCESSED",rawMeta:stringifyJson({
          ...parseJson<Record<string,unknown>>(message.rawMeta,{}),detachedQuote:observation})}});
      if(saved.count!==1)throw Error("Detached quotation input changed during extraction.");
      return {outcome:"not_rfq"};
    }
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
  options: {
    forceDocumentProcessing?: boolean;
    skipAutoSourcing?: boolean;
    onTerminalEmailExtraction?: (requiresReview: boolean) => Promise<void>;
    exactOwnerReplay?: ExactBodyReplayConfirmation;
  } = {},
): Promise<{ items: number; requiresReview: boolean }> {
  const confirmation = options.exactOwnerReplay;
  const exactReplay = confirmation ? await assertExactBodyReplay(enquiryId, confirmation) : null;
  const { hasUnattendedPolicy } = await import("../unattended/policy");
  const unattendedMode = await hasUnattendedPolicy().catch(() => false);
  const enquiry = await db.enquiry.findUnique({
    where: { id: enquiryId },
    include: { attachments: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] }, items: { where: activeProcurementLines } },
  });
  if (!enquiry) throw new Error("Enquiry not found");

  const updateEnquiryStatus = ["NEW", "EXTRACTING", "NEEDS_REVIEW", "READY"].includes(enquiry.status);
  const sourceMessage = await db.message.findUnique({ where: { enquiryId: enquiry.id } });
  const sourceMeta = parseJson<{attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean;simpleBodyTable?:boolean;htmlReplyScope?:StoredHtmlReplyScope;emailHeaders?:Record<string,string>|null;whatsappPriceEligible?:boolean;whatsappReplyToId?:string;pendingMedia?:unknown[]}>(sourceMessage?.rawMeta ?? "{}",{});
  const sourceEmailFrom = sourceMessage?.channel === "EMAIL" ? recordedEmailFrom(sourceMessage.fromAddress, sourceMeta.emailHeaders) : null;
  if (exactReplay && (enquiry.attachments.length || sourceMessage?.id !== exactReplay.scope.messageId ||
      exactBodySourceFingerprint(sourceMessage) !== exactReplay.sourceFingerprint ||
      sourceEmailFrom?.contradictory || sourceMeta.attachmentFetchIncomplete || sourceMeta.bodyTruncated ||
      parseJson<{authoredInlineAttachmentAmbiguous?:boolean}>(sourceMessage.rawMeta,{}).authoredInlineAttachmentAmbiguous)) rejectExactBodyReplay();
  // A stale or manually retried job cannot choose an original from the two CID
  // candidates or pass either one to the document extraction pipeline.
  if (sourceMessage?.channel==="EMAIL" &&
    parseJson<{authoredInlineAttachmentAmbiguous?:boolean}>(sourceMessage.rawMeta,{}).authoredInlineAttachmentAmbiguous===true) {
    if (updateEnquiryStatus) await db.enquiry.updateMany({
      where: { id: enquiry.id, status: { in: ["NEW", "EXTRACTING", "NEEDS_REVIEW", "READY"] } },
      data: { status:"NEEDS_REVIEW",requiresReview:true,reviewReason:ambiguousAuthoredInlineReason },
    });
    await options.onTerminalEmailExtraction?.(true);
    return { items:0,requiresReview:true };
  }
  // A historical enquiry can still be retried after the provider reported an
  // incomplete attachment transfer. Do not forward that partial packet to any
  // model (or infer completeness from the remaining files). Keep all originals
  // and prior rows intact, and make the original transport fault actionable.
  if (sourceMessage?.channel==="EMAIL" && sourceMeta.attachmentFetchIncomplete===true) {
    if (updateEnquiryStatus) await db.enquiry.updateMany({
      where: { id: enquiry.id, status: { in: ["NEW", "EXTRACTING", "NEEDS_REVIEW", "READY"] } },
      data: { status:"NEEDS_REVIEW",requiresReview:true,reviewReason:"An email attachment was not retrieved. Recover the missing source before sourcing." },
    });
    await options.onTerminalEmailExtraction?.(true);
    return { items:0,requiresReview:true };
  }
  if (updateEnquiryStatus && !exactReplay) await db.enquiry.updateMany({
    where: { id: enquiry.id, status: { in: ["NEW", "EXTRACTING", "NEEDS_REVIEW", "READY"] } },
    data: { status: "EXTRACTING" },
  });

  const documents: SourceDocument[] = [];

  let packageResult: ProcessDocumentPackageResult | null = null;
  if (enquiry.attachments.length > 0 && !sourceEmailFrom?.contradictory) {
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
        const hasImages = (analysis.images?.length ?? 0) > 0;
        const sourceDoc: SourceDocument = {
          id: entry.attachmentId,
          format: analysis.format,
          metadata: analysis.metadata,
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

  const sourceMatches=sourceMessage?.body===enquiry.rawText;
  const authored=sourceMessage?.channel==="EMAIL" ? scopeRetainedCustomerEmail(enquiry.rawText,sourceMessage.subject,
    sourceMatches?sourceMeta.htmlReplyScope:sourceMeta.htmlReplyScope&&{authoredLineCount:null,authoredHasTable:true}) : null;
  const email = { id: sourceMessage?.id ?? enquiry.id, body: authored?.body ?? enquiry.rawText, subject: authored?.subject ?? sourceMessage?.subject };
  const recoveredSource = documents.some((doc) => doc.recoveredFromSaved === true || !doc.text && doc.unreadable);
  const packet = classifyProcurementPacket(documents, email);
  if (sourceEmailFrom?.contradictory) packet.issues.push(contradictoryEmailSenderReason);
  const hasAttachments = enquiry.attachments.length > 0;
  const sourceIncomplete = sourceMessage?.channel==="EMAIL" && (sourceMeta.attachmentFetchIncomplete===true || sourceMeta.bodyTruncated===true || (sourceMessage.body?.length ?? 0)>=20_000);
  if (sourceIncomplete) packet.issues.push(sourceMeta.attachmentFetchIncomplete
    ? "The email provider or storage layer did not supply the complete attachment set."
    : "The retained email body may be truncated. The complete source is required.");
  const archivedBodyTables = parseJson<ExtractedTable[]>(sourceMessage?.bodyTablesJson ?? "[]", []);
  const sourceHistoryHold=Boolean(authored?.ambiguousHtml || (authored?.archivedTablesMayContainCurrentDemand && archivedBodyTables.length));
  const sourceHistoryReason="A table or text in the email could not be assigned to the current request rather than quoted history. Confirm the current scope before sourcing.";
  if(sourceHistoryHold) packet.issues.push(sourceHistoryReason);
  const storedBodyTables = authored?.disregardArchivedTables ? [] : archivedBodyTables;
  // Lock this boundary before model extraction, governance, stock or sourcing.
  // Original image analysis above is local. No image or its OCR text may cross
  // to a model merely because a text-classification opt-in is enabled.
  const inboundImageEmail=sourceMessage?.channel==="EMAIL" && sourceMessage.direction==="INBOUND" &&
    (enquiry.attachments.some(inboundImageAttachmentHint) || documents.some(d=>d.kind==="image"));
  const waImage=sourceMessage?.channel==="WHATSAPP"&&sourceMessage.direction==="INBOUND"&&
    (enquiry.attachments.some(inboundImageAttachmentHint)||documents.some(d=>d.kind==="image"));
  if(waImage&&sourceMessage){
    const phone=canonicalPhone(sourceMessage.fromAddress);
    const contacts=phone?await db.contact.findMany({where:{phone},select:{id:true,kind:true},take:2}):[];
    const trusted=contacts.length===1&&contacts[0].kind==="CUSTOMER"&&contacts[0].id===enquiry.contactId;
    if(!trusted){
      const [file]=enquiry.attachments,[reading]=packageResult?.documents??[];
      const eligible=updateEnquiryStatus&&unattendedMode&&sourceMatches&&!enquiry.items.length&&enquiry.classification==="RFQ"&&
        (enquiry.classificationConfidence??0)>=.65&&contacts.length===1&&contacts[0].kind==="UNKNOWN"&&contacts[0].id===enquiry.contactId&&
        enquiry.attachments.length===1&&packageResult?.documents.length===1&&reading&&file&&enquiry.contactId;
      const event=eligible?await db.webhookEvent.findFirst({where:{provider:"WHATSAPP",externalId:sourceMessage.externalMessageId,
        status:{in:["QUEUED","PROCESSED"]}},select:{payloadHash:true}}):null;
      const proof=eligible&&event&&(await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}))?.commercialWorkflow==="OWNER_APPROVAL"
        ?proveWaImage({enquiryId:enquiry.id,contactId:eligible,message:sourceMessage,file,reading,payloadSha:event.payloadHash}):null;
      const products=proof?await readFirstContactLocalProducts({anchor:proof.anchor,authored:email.body,files:[file],text:reading.analysis.text,readOriginal:readAttachment}):null;
      if(updateEnquiryStatus) await db.$transaction(async tx=>{
        const linked=await tx.message.updateMany({where:{id:sourceMessage.id,enquiryId:enquiry.id,bodyHash:sourceMessage.bodyHash,
           rawMeta:sourceMessage.rawMeta,processingStatus:{in:["PROCESSING","NEEDS_REVIEW"]}},data:{processingStatus:"NEEDS_REVIEW"}});
        if(linked.count!==1)return;
        const updated=await tx.enquiry.updateMany({where:{id:enquiry.id,contactId:enquiry.contactId,rawText:enquiry.rawText,
           status:{in:["NEW","EXTRACTING","NEEDS_REVIEW","READY"]}},data:{status:"NEEDS_REVIEW",requiresReview:true,
           reviewReason:products?waImageTitle:waImageUnresolved,extractedJson:stringifyJson({...parseJson<Record<string,unknown>>(enquiry.extractedJson,{}),
             argusWaImageProof:products?proof:null,firstContactProducts:products})}});
        if(updated.count!==1)throw new Error("The enquiry changed while its WhatsApp image was read.");
      });
      return {items:enquiry.items.length,requiresReview:true};
    }
  }
  let localFirstContactRows:NonNullable<Awaited<ReturnType<typeof readFirstContactLocalProducts>>>["demandRows"]|null=null;
  const inboundOfficeEmail=sourceMessage?.channel==="EMAIL" && sourceMessage.direction==="INBOUND" && enquiry.attachments.some(inboundOfficeAttachmentHint);
  let unidentifiedOfficeSender=false;
  if((inboundImageEmail || inboundOfficeEmail) && sourceMessage && sourceEmailFrom) {
    const authenticationFailure=hasRecordedEmailAuthenticationFailure(sourceMeta.emailHeaders);
    const linked=sourceEmailFrom.address && !sourceEmailFrom.contradictory && !authenticationFailure
      ? await exactInboundEmailContacts(sourceEmailFrom.address) : [];
    // Reading is not limited to established CUSTOMER contacts: a new or UNKNOWN
    // sender whose address reliably maps to this enquiry is read the same way.
    // Contradictory From headers, authentication failures, ambiguous or mismatched
    // contact links and non-buyer contact kinds keep the existing hold.
    const reliableLink=(linked.length===0&&enquiry.contactId===null)||
      (linked.length===1&&linked[0].id===enquiry.contactId&&["CUSTOMER","UNKNOWN"].includes(linked[0].kind));
    const trusted=!!sourceEmailFrom.address && !sourceEmailFrom.contradictory && !authenticationFailure && reliableLink;
    // A reliable UNKNOWN email sender now continues into normal reading. Keep the
    // local single-image table reader as a fallback so its rows are not lost when
    // AI vision is unavailable. Integrity holds above still return before this.
    if(trusted && inboundImageEmail && !inboundOfficeEmail && updateEnquiryStatus && unattendedMode && !enquiry.items.length &&
      enquiry.classification==="RFQ" && (enquiry.classificationConfidence??0)>=.65 &&
      ((enquiry.contactId===null && linked.length===0)||(linked.length===1 && linked[0].id===enquiry.contactId && linked[0].kind==="UNKNOWN")) &&
      !authenticationFailure && sourceEmailFrom.address && !sourceEmailFrom.contradictory && sourceMatches && !sourceIncomplete &&
      !sourceHistoryHold && !authored?.hasHistoricalBody && !archivedBodyTables.length && packageResult && packageResult.documents.length===1 &&
      (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow==="OWNER_APPROVAL"){
      const localAnchor=proveUnknownImageHold({enquiryId:enquiry.id,contactId:enquiry.contactId,source:sourceMessage,authoredBody:email.body,files:enquiry.attachments,readings:packageResult.documents});
      const localProducts=localAnchor ? await readFirstContactLocalProducts({anchor:localAnchor,authored:email.body,files:enquiry.attachments,
        text:packageResult.documents[0].analysis.text,readOriginal:readAttachment}) : null;
      localFirstContactRows=localProducts?.demandRows?.length ? localProducts.demandRows : null;
    }
    unidentifiedOfficeSender=inboundOfficeEmail&&!trusted;
    const officeMode = unidentifiedOfficeSender && unattendedMode &&
      (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow==="OWNER_APPROVAL";
    if(!trusted && (inboundImageEmail || officeMode)) {
      const officeLocal=officeMode && updateEnquiryStatus && unattendedMode && !enquiry.items.length &&
        !authenticationFailure && sourceEmailFrom.address && !sourceEmailFrom.contradictory &&
        ((enquiry.contactId===null && linked.length===0)||(linked.length===1 && linked[0].id===enquiry.contactId && linked[0].kind==="UNKNOWN")) &&
        enquiry.classification==="RFQ" && (enquiry.classificationConfidence??0)>=.65 && sourceMatches && !sourceIncomplete && !sourceHistoryHold &&
        !authored?.hasHistoricalBody && !archivedBodyTables.length && packageResult && isAuthoredOfficeRequest(email.body)
        ? await proveFirstContactOffice({enquiryId:enquiry.id,contactId:enquiry.contactId,source:sourceMessage,body:email.body,
           attachments:enquiry.attachments,readings:packageResult.documents}) : null;
      const imageHold=inboundImageEmail && !officeLocal &&updateEnquiryStatus && unattendedMode && !enquiry.items.length && enquiry.classification==="RFQ" &&
        (enquiry.classificationConfidence??0)>=.65 && ((enquiry.contactId===null && linked.length===0)||
          (linked.length===1 && linked[0].id===enquiry.contactId && linked[0].kind==="UNKNOWN")) &&
        !authenticationFailure && sourceEmailFrom.address && !sourceEmailFrom.contradictory && sourceMatches && !sourceIncomplete &&
        !sourceHistoryHold && !authored?.hasHistoricalBody && !archivedBodyTables.length && packageResult &&
        (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow==="OWNER_APPROVAL"
        ? proveUnknownImageHold({enquiryId:enquiry.id,contactId:enquiry.contactId,source:sourceMessage,authoredBody:email.body,files:enquiry.attachments,readings:packageResult.documents})
        : null;
      // An unestablished identity cannot authorize external vision or supplier mail, but does not prevent local reading.
      const firstContactProducts=imageHold && packageResult?.documents.length===1
        ? await readFirstContactLocalProducts({anchor:imageHold,authored:email.body,files:enquiry.attachments,
            text:packageResult.documents[0].analysis.text,readOriginal:readAttachment}) : null;
      const reason=officeLocal ? firstOfficeTitle : imageHold ? unknownImageTitle :
        sourceEmailFrom.contradictory ? contradictoryEmailSenderReason :
        authenticationFailure ? "The email reported an authentication failure. The original images were not sent to AI." :
        !sourceEmailFrom.address || linked.length>1 || Boolean(enquiry.contactId && linked.every(c=>c.id!==enquiry.contactId))
          ? "The linked contact does not reliably identify this image sender. No images were sent to AI." :
        sourceIncomplete ? (sourceMeta.attachmentFetchIncomplete
          ? "The provider did not supply the complete attachment set. No images were sent to AI."
          : "The retained email body may be truncated. No attachments were sent to AI.") :
        sourceHistoryHold || inboundOfficeEmail&&authored?.hasHistoricalBody ? sourceHistoryReason :
        !sourceMatches || !sourceMessage.bodyRetained ? "The retained email could not be verified against this enquiry. No attachments were sent to AI." :
        !packageResult || packageResult.documents.length!==enquiry.attachments.length ||
          packageResult.documents.some(r=>r.originalBytesVerified!==true || r.analysis.extensionMismatch || r.analysis.declaredMimeMismatch || ["FAILED","PASSWORD_PROTECTED","UNSUPPORTED"].includes(r.analysis.processingStatus))
          ? "The original image could not be fully retrieved or validated. No images were sent to AI." :
          inboundOfficeEmail ? "The current document schedule could not be verified locally. No files were sent to AI." :
          linked.length===0 || linked[0].kind==="UNKNOWN"
            ? "The sender is not a confirmed contact for this workspace. Argus kept the original images and did not send them to AI."
            : "The email address is not linked to a confirmed buyer in this workspace. Argus kept the original images and did not send them to AI.";
      const storedExtraction=parseJson<Record<string,unknown>|null>(enquiry.extractedJson,null)??{};
      const previousProcurement=storedExtraction.procurement;
      const previousPacket=previousProcurement && typeof previousProcurement==="object" && !Array.isArray(previousProcurement)
        ? previousProcurement as Record<string,unknown> : {};
      const previousIssues=Array.isArray(previousPacket.issues)?previousPacket.issues.filter((issue):issue is string=>typeof issue==="string"):[];
      // Keep the evidence contract and explicitly revoke any old ordered
      // raster proof. The issue prevents a later item edit clearing this hold.
      const procurement={...previousPacket,orderedRasterVerification:null,issues:[...new Set([...previousIssues,reason])]};
      if(updateEnquiryStatus) await db.enquiry.updateMany({
        where:{id:enquiry.id,contactId:enquiry.contactId,rawText:enquiry.rawText,status:{in:["NEW","EXTRACTING","NEEDS_REVIEW","READY"]}},
        data:{status:"NEEDS_REVIEW",requiresReview:true,reviewReason:reason,
          extractedJson:stringifyJson({...storedExtraction,procurement,argusUnknownImageHold:imageHold,firstContactProducts,firstContactOffice:officeLocal})},
      });
      await options.onTerminalEmailExtraction?.(true);
      return {items:enquiry.items.length,requiresReview:true};
    }
  }
  const declaredPacketScope=sourceMessage?.channel==="EMAIL" && enquiry.attachments.length ? authoredPacketScope(email.body) : {kind:"absent" as const};
  const nativePacketScope=applyAuthoredPacketScope(packet,{
    scope:declaredPacketScope,files:enquiry.attachments,documents,readings:packageResult?.documents,
    messageId:sourceMessage?.id??"",originalBody:sourceMessage?.body??"",
    verifiedCurrent:Boolean(sourceMessage?.direction==="INBOUND"&&sourceMessage.bodyRetained&&sourceEmailFrom?.address&&
      !sourceEmailFrom.contradictory&&!hasRecordedEmailAuthenticationFailure(sourceMeta.emailHeaders)&&
      sourceMatches&&!sourceIncomplete&&!sourceHistoryHold&&!authored?.hasHistoricalBody&&!archivedBodyTables.length&&
      enquiry.classification==="RFQ"&&(enquiry.classificationConfidence??0)>=.65),
  });
  // A vertical, flattened schedule is already machine-readable. Enumerate rows from
  // the retained original, not the model output. Never interleave its rows with a
  // competing attachment or silently ignore a malformed second row.
  const originalBodyProof = !nativePacketScope && sourceMessage?.channel === "EMAIL" && sourceMatches && !sourceHistoryHold
    ? storedBodyTables.length ? verifyNativeBodySchedule(email.body,storedBodyTables,sourceMeta.simpleBodyTable===true) : verifyBodySchedule(email.body)
    : {kind:"absent" as const};

  // It cannot choose between body, attachments, forwarded history or another
  // order. Only the exact retained current message may establish one set.
  const assemblyProof = originalBodyProof.kind==="absent" && sourceMessage?.direction==="INBOUND" &&
    sourceMessage.bodyRetained && sourceMatches && !sourceIncomplete && !sourceEmailFrom?.contradictory &&
    !sourceHistoryHold && !authored?.hasHistoricalBody && !hasAttachments && !archivedBodyTables.length &&
    !parseJson<{authoredInlineAttachmentAmbiguous?:boolean}>(sourceMessage.rawMeta,{})?.authoredInlineAttachmentAmbiguous
    ? proveOrderedScrewAssemblyBody(email.body) : null;
  const assemblySource = assemblyProof && sourceMessage ? {
    sourceDocumentId:sourceMessage.id,tableId:closedSetTableId,rowNumber:assemblyProof.rowNumber,
    description:assemblyProof.description,quantity:assemblyProof.quantity,unit:assemblyProof.unit,
  } : null;
  const namedCardCandidate = originalBodyProof.kind==="absent" && sourceMessage?.direction==="INBOUND" &&
    sourceMessage.bodyRetained && sourceMatches && !sourceIncomplete && sourceEmailFrom?.address && !sourceEmailFrom.contradictory &&
    !sourceHistoryHold && !authored?.hasHistoricalBody && !archivedBodyTables.length && packageResult &&
    !parseJson<{authoredInlineAttachmentAmbiguous?:boolean}>(sourceMessage.rawMeta,{})?.authoredInlineAttachmentAmbiguous &&
    documents.length===1 && packet.references.length===0 && packet.rows.length===0 &&
    packet.decisions.length===2 && packet.issues.length===1
    ? proveAuthoredSingleCardDemand({messageId:sourceMessage.id,body:email.body,attachments:enquiry.attachments,readings:packageResult.documents}) : null;
  const cardRole=namedCardCandidate && packet.decisions.find(rule=>rule.sourceDocumentId===namedCardCandidate.card.id &&
    rule.filename===namedCardCandidate.card.filename && rule.role==="UNKNOWN" && (
      rule.decision==="REVIEW" && packet.demandDocuments.length===0 && packet.visionReviewDocuments.length===0 &&
      rule.rationale==="No sufficiently clear procurement schedule or technical-reference structure was found." &&
      packet.issues[0]===rule.filename+": "+rule.rationale
      || rule.decision==="READ_DEMAND" && packet.demandDocuments.length===1 && packet.visionReviewDocuments.length===1 &&
      packet.demandDocuments[0]?.id===rule.sourceDocumentId && packet.visionReviewDocuments[0]?.id===rule.sourceDocumentId &&
      !visualCoverageIssue(documents[0]) && packet.issues[0]===visualDemandIssue(rule.filename)));
  const orderedCard=namedCardCandidate && cardRole ? namedCardCandidate : null;
  const flatBody:ReturnType<typeof verifyBodySchedule> = orderedCard ?
    {kind:"verified",spans:[orderedCard.span],table:orderedCard.table}
    : assemblyProof && assemblySource ? {
    kind:"verified",spans:[{from:assemblyProof.rowNumber,to:assemblyProof.rowNumber}],
    unresolvedContext:closedSetCompatibilityHoldReason,
    table:{id:closedSetTableId,source:"Email body",sheet:null,page:null,slide:null,confidence:"HIGH",units:[],
      header:["Description","Quantity","Unit"],rows:[{rowNumber:assemblyProof.rowNumber,
        cells:[assemblyProof.description,assemblyProof.quantityLiteral,assemblyProof.unitLiteral]}]},
  } : originalBodyProof;
  const mixedBodyAttachmentReason = "Both an email table and attachments are present; their demand must be reconciled.";
  const unknownBodyUnitReason = "The original body unit codes were retained; unfamiliar units require confirmation before sourcing.";
  let verifiedBody = false;
  let ambiguousBodyTableQuantity = false;
  let knownBodyCustomer = false;
  if (flatBody.kind === "hold") packet.issues.push(flatBody.reason);
  if (flatBody.kind === "verified" && sourceMessage && !sourceMeta.bodyTruncated && (sourceMessage.body?.length ?? 0)<20_000) {
    if (orderedCard && cardRole) {
      packet.issues=[];
      packet.demandDocuments=[];
      packet.visionReviewDocuments=[];
      Object.assign(cardRole,{role:"TECHNICAL_REFERENCE",decision:"ENRICH_ONLY",confidence:1,
        rationale:"The complete material card corroborates the explicitly named product. Quantity and unit come from this message only."});
    } else if (hasAttachments) packet.issues.push(mixedBodyAttachmentReason);
    if (flatBody.unresolvedContext) packet.issues.push(flatBody.unresolvedContext);
    {
      const parsed = readDemandTable(flatBody.table,true);
      if (assemblySource) parsed.rows=reconcileClosedSetCount(assemblyProof,parsed.rows);
      if (flatBody.authoredTrailingNote) {
        const {row:sourceRow,line}=flatBody.authoredTrailingNote;
        const original=email.body.split(/\r?\n/)[line-1]?.trim();
        const linked=parsed.rows.find(row=>row.rowNumber===sourceRow)?.otherFields?.["Additional description after table"];
        if (linked && linked.value===original) linked.address="email body line "+line;
        else packet.issues.push("The trailing technical note could not be tied to its original body line.");
      }
      ambiguousBodyTableQuantity = parsed.rows.some(row => row.issues.includes("quantity_notation_ambiguous"));
      if (ambiguousBodyTableQuantity) packet.issues.push(assemblySource?closedSetQuantityHoldReason:ambiguousOrderQuantityReason);
      if (!parsed.recognized || parsed.issues.length || parsed.rows.length !== flatBody.spans.length ||
          parsed.rows.some((row, i) => {
            const ambiguous = row.issues.includes("quantity_notation_ambiguous");
            return row.rowNumber !== flatBody.spans[i].from ||
              row.issues.some(issue => issue !== "unit_missing_or_invalid" &&
                !(ambiguous && ["quantity_notation_ambiguous", "quantity_missing_or_invalid"].includes(issue))) ||
              (!row.unit && !/^[a-z]{1,10}$/i.test(String(row.fields.unit?.value ?? "").trim())) ||
              (!row.quantity && !ambiguous);
          })) {
        packet.issues.push("The original email table could not be mapped completely.");
      } else {
        if (orderedCard && parsed.rows.length===1) for (const field of ["description","quantity","unit"]) {
          const cell=parsed.rows[0].fields[field];
          if(cell) cell.address="email body line "+(field==="description"?orderedCard.card.descriptionSourceLine:orderedCard.card.amountSourceLine);
        }
        for (const [i,row] of parsed.rows.entries()) packet.rows.push({
          ...row,sourceDocumentId:sourceMessage.id,filename:"Email body",
          ...(assemblySource?{tableId:flatBody.table.id}:{}),
          key:JSON.stringify([sourceMessage.id,"body-schedule",flatBody.spans[i].from,flatBody.spans[i].to]),
        });
        verifiedBody = !ambiguousBodyTableQuantity;
        if (parsed.rows.some(r=>!r.unit)) packet.issues.push(unknownBodyUnitReason);
        const customers = sourceEmailFrom?.address && !sourceEmailFrom.contradictory
          ? await exactInboundEmailContacts(sourceEmailFrom.address) : [];
        knownBodyCustomer = customers.length === 1 &&
          customers[0].kind === "CUSTOMER" && customers[0].id === enquiry.contactId;
        const role=packet.decisions.find(d=>d.sourceDocumentId===sourceMessage.id);
        if(role) Object.assign(role,{role:"PROCUREMENT_DEMAND",decision:"EXTRACT_ROWS",confidence:ambiguousBodyTableQuantity ? 0.8 : 1,
          rationale:ambiguousBodyTableQuantity ? "Original body rows were captured, but a written quantity needs clarification." :
            "Each requested body row, including its quantity and unit, maps to a unique span in the retained message."});
        if (!sourceEmailFrom?.contradictory && !knownBodyCustomer) {
          packet.issues.push("This email address is not a confirmed buyer for this workspace. Confirm the sender before sourcing.");
        }
        if (sourceMessage.direction !== "INBOUND" || enquiry.classification !== "RFQ" ||
          (enquiry.classificationConfidence ?? 0) < 0.65) {
          packet.issues.push("The message still needs confirmation as an inbound request for a quotation before sourcing.");
        }
        if (/could not be downloaded/i.test(enquiry.reviewReason ?? "")) {
          packet.issues.push("The previously reported source download failure still needs confirmation before sourcing.");
        }
      }
    }
  }
  // Only a complete, single original requested by a uniquely matched buyer can
  // join the ordinary structured pipeline. A readable sibling in a mixed
  // packet (including an unverified image) is never a full order schedule.
  const orderedCandidate = process.env.ARGUS_ORDERED_TABLE_OCR==="true" &&
    unattendedMode && !exactReplay && updateEnquiryStatus && sourceMessage?.channel==="EMAIL" &&
    sourceMessage.direction==="INBOUND" && sourceMessage.bodyRetained && sourceMatches && !sourceIncomplete &&
    !sourceHistoryHold && !authored?.hasHistoricalBody && !archivedBodyTables.length && flatBody.kind==="absent" &&
    !sourceEmailFrom?.contradictory && sourceEmailFrom?.address && enquiry.contactId && enquiry.classification==="RFQ" &&
    (enquiry.classificationConfidence??0)>=0.65 && enquiry.attachments.length===1 && packageResult?.documents.length===1 &&
    !packageResult.summary.duplicates.length && !packet.rows.length && !packet.demandDocuments.length &&
    !packet.references.length && packet.issues.length===1 && packet.decisions.length===2 &&
    packet.decisions[1].role==="UNKNOWN" && packet.decisions[1].decision==="REVIEW" &&
    packet.decisions[1].sourceDocumentId===enquiry.attachments[0].id &&
    packet.issues[0]===packet.decisions[1].filename+": "+packet.decisions[1].rationale &&
    orderedTableDeclaration(email.body);
  const orderedBuyers=orderedCandidate && sourceEmailFrom?.address
    ? await exactInboundEmailContacts(sourceEmailFrom.address) : [];
  const orderedTableProof = orderedCandidate && orderedBuyers.length===1 &&
    ["CUSTOMER","UNKNOWN"].includes(orderedBuyers[0].kind) && orderedBuyers[0].id===enquiry.contactId &&
    sourceMessage?.body && enquiry.contactId && packageResult &&
    (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow==="OWNER_APPROVAL"
    ? await readOrderedPngTable({enquiryId:enquiry.id,messageId:sourceMessage.id,body:sourceMessage.body,
      authored:email.body,contactId:enquiry.contactId,attachments:enquiry.attachments,readings:packageResult.documents,readOriginal:readAttachment})
    : null;
  const orderedTable=orderedTableProof && "proof" in orderedTableProof && (!enquiry.items.length || orderedPngRowsMatch(enquiry.items,orderedTableProof.proof)) ? orderedTableProof : null;
  if(orderedTable){
    packet.rows.push(...orderedTable.rows);
    packet.decisions[1]={...packet.decisions[1],role:"PROCUREMENT_DEMAND",decision:"EXTRACT_ROWS",confidence:0.96,
      rationale:"Current buyer named this sole original and stated its item count; both whole-table reads agreed on each numbered row."};
    packet.issues=[];
    // Reading an UNKNOWN sender's ordered table does not confirm the buyer.
    if(orderedBuyers[0]?.kind==="CUSTOMER") knownBodyCustomer=true;
    else if(!sourceEmailFrom?.contradictory) packet.issues.push("This email address is not a confirmed buyer for this workspace. Confirm the sender before sourcing.");
  }

  let bodyScheduleHeld = flatBody.kind!=="absent" && (!verifiedBody || packet.issues.length>0);
  let structured = extractProcurementRows(packet, {
    verifiedAuthoredBodyDocumentId: verifiedBody ? sourceMessage?.id : undefined,
  });

  const setMerge=conserveClosedSetDemand(assemblySource,structured.items,[]);
  if (assemblyProof && setMerge.kind==="CONSERVED" && !structured.verification.length) {
    const item=setMerge.rows[0];
    const draft=orderedScrewAssemblyDraft(assemblyProof,item.sourceRef??"Email body row "+assemblyProof.rowNumber);
    // Don't let the generic whole-description heuristics promote a companion
    // nut/washer size, material or thread into a verified screw attribute.
    structured.items=[{...item,...draft,sourceEvidence:draft.sourceEvidence,
      industrialSpec:draft.industrialSpec,fastenerSpec:draft.fastenerSpec}];
  } else if (assemblySource) {
    structured.items=[];
    packet.issues.push("The original screw set and its ordered count could not be assigned to one source row.");
    bodyScheduleHeld=true;
  }
  if (verifiedBody) for (const item of structured.items) {
    const row=item.procurementEvidence;
    if (row.sourceDocumentId!==sourceMessage?.id) continue;
    if (flatBody.kind==="verified" && flatBody.referenceAppendix && flatBody.unresolvedContext &&
        flatBody.technicalAppendix?.some(link=>link.row===row.rowNumber)) {
      addExtractionHold(item,"requisition_appendix_rfq_handoff_missing",flatBody.unresolvedContext);
    }
    const maker=String(row.otherFields?.Manufacturer?.value ?? "").trim();
    const part=String(row.fields.partNumber?.value ?? "").trim();
    const namedMaker=Boolean(maker) && !/\b(?:unknown|tbc|tba|various|generic|unspecified|equivalent|any|or)\b|[|/]/i.test(maker);
    if (namedMaker) { item.brand=maker; item.otherSpecs={...item.otherSpecs,manufacturer:maker}; }
    if (/^(?:tbc|tba|to be (?:confirmed|advised)|unknown)$/i.test(maker) && part &&
      item.rowReview?.flags.includes("category_uncertain")) {
      item.procurementIssues=item.procurementIssues.map(f=>f==="category_uncertain"?"manufacturer_pending":f);
      item.rowReview={...item.rowReview,flags:item.rowReview.flags.map(f=>f==="category_uncertain"?"manufacturer_pending":f),
        reasons:[...item.rowReview.reasons.filter(f=>f!=="category_uncertain"),"The request supplies a part number but explicitly leaves its manufacturer to be confirmed."]};
    }
    // This only resolves an "unknown catalogue category" hold. A named maker and
    // their verbatim part ID identify the item without guessing its category.
    // Downstream missing specs, conflicts, source and commercial gates stay intact.
    if (!maker || /\b(?:unknown|tbc|tba|various|generic|unspecified|equivalent|any|or)\b|[|/]/i.test(maker) ||
      !/^(?=.{3,100}$)(?=.*\d)[a-z0-9][a-z0-9._/-]+$/i.test(part) || /^(?:0+|n\/?a|none|unknown|tbc|tba)$/i.test(part) ||
      !item.rowReview?.flags.includes("category_uncertain")) continue;
    item.procurementIssues=item.procurementIssues.filter(code=>code!=="category_uncertain");
    const flags=item.rowReview.flags.filter(code=>code!=="category_uncertain");
    item.rowReview=flags.length?{...item.rowReview,flags,reasons:item.rowReview.reasons.filter(code=>code!=="category_uncertain")}:undefined;
  }
  if (hasAttachments && !packageResult) packet.issues.push("The document package could not be read.");
  let unreadableFiles = await db.attachment.count({
    where: { enquiryId: enquiry.id, ...(orderedTable ? {id:{not:orderedTable.proof.attachmentId}} : {}),
      // Generic OCR warnings keep the attachment partial. This sole card is an
      // exact corroboration of the authored order, not an unread demand file.
      ...(orderedCard && verifiedBody && structured.verification.length===0 ? {NOT:{
        id:orderedCard.card.id,sha256:orderedCard.card.sha256,extractionStatus:"OCR_USED",processingStatus:{in:["PARTIAL","COMPLETED"]},
      }} : {}), OR: [
      { extractionStatus: "FAILED" },
      { processingStatus: { in: ["FAILED", "PARTIAL", "NEEDS_REVIEW", "PASSWORD_PROTECTED", "UNSUPPORTED"] } },
    ] },
  });
  // Only actual message-only purchase requests and email line-item tables take
  // the existing conversational path. Attachment correspondence supplies context.
  const bodyTables = hasAttachments ? [] : storedBodyTables
    .filter((table) => readDemandTable(table, true).rows.length > 0);
  const directMessage = !assemblySource && !hasAttachments && !verifiedBody && !ambiguousBodyTableQuantity && (hasExplicitMessageDemand(email.body) || bodyTables.length > 0);
  const ambiguousEmailQuantity = directMessage && bodyTables.length===0 && sourceMessage?.channel==="EMAIL" &&
    ambiguousInlineOrderQuantities(email.body).length>0;
  if(ambiguousEmailQuantity) packet.issues.push(ambiguousOrderQuantityReason);
  // A known buyer can have a source-proven incomplete request even when both
  // OCR and multimodal readers are configured. Do not send an already-resolved
  // evidence exception to a model to guess. Incomplete transport and unknown
  // buyers keep the existing path and its operational diagnostics.
  const exactCardExceptionCandidate=originalBodyProof.kind==="absent" && unattendedMode && updateEnquiryStatus &&
    sourceMessage?.channel==="EMAIL" && sourceMessage.direction==="INBOUND" && sourceMessage.bodyRetained && sourceMatches &&
    sourceEmailFrom?.address && !sourceEmailFrom.contradictory && enquiry.contactId && packageResult &&
    enquiry.classification==="RFQ" && (enquiry.classificationConfidence??0)>=.65 && !sourceIncomplete && !sourceHistoryHold &&
    !authored?.hasHistoricalBody && !archivedBodyTables.length && !packet.rows.length && !packet.references.length &&
    !parseJson<{authoredInlineAttachmentAmbiguous?:boolean}>(sourceMessage.rawMeta,{}).authoredInlineAttachmentAmbiguous
    ? provePassiveNamedCardException({enquiryId:enquiry.id,messageId:sourceMessage.id,body:email.body,
      attachments:enquiry.attachments,readings:packageResult.documents,
      roles:packet.decisions.filter(d=>d.sourceDocumentId!==sourceMessage.id),issues:packet.issues},sourceMessage.body??"",enquiry.contactId) : null;
  const exactCardBuyer=exactCardExceptionCandidate && sourceEmailFrom?.address ? await exactInboundEmailContacts(sourceEmailFrom.address) : [];
  const exactCardException=exactCardBuyer.length===1 && exactCardBuyer[0].kind==="CUSTOMER" && exactCardBuyer[0].id===enquiry.contactId &&
    (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow==="OWNER_APPROVAL" ? exactCardExceptionCandidate : null;
  // Creating this enquiry does not make a first-time sender a trusted contact.
  const visualReviewDocuments = new Set(packet.visionReviewDocuments);
  const visualReviewOnly = visualReviewDocuments.size > 0;
  let mayReadVisualCandidates = !sourceEmailFrom?.contradictory &&
    (!visualReviewOnly || enquiry.channel === "MANUAL");
  if (!mayReadVisualCandidates && !sourceEmailFrom?.contradictory && sourceMessage?.direction === "INBOUND" && enquiry.contactId) {
    const contact = await db.contact.findUnique({
      where: { id: enquiry.contactId }, select: { kind: true, email: true },
    });
    mayReadVisualCandidates = ["CUSTOMER","UNKNOWN"].includes(contact?.kind ?? "") &&
      (!sourceEmailFrom || (Boolean(sourceEmailFrom.address) && parseEmailAddress(contact?.email) === sourceEmailFrom.address));
  }
  const allowedDemandDocuments = packet.demandDocuments.filter((doc) =>
    !visualReviewDocuments.has(doc) || mayReadVisualCandidates,
  );
  const extractionDocuments = [
    ...allowedDemandDocuments,
    ...(bodyTables.length > 0 ? [{ filename: "Email body", kind: "text" as const, text: "", tables: bodyTables }] : []),
  ];
  const organization = await getCurrentOrganization();
  const industrialSpecs = organization?.procurementProfile === "INDUSTRIAL";
  const limits = await getOrgLimits();
  const useLegacyReader = !unidentifiedOfficeSender && !exactCardException && !assemblySource && !exactReplay && !sourceEmailFrom?.contradictory && (allowedDemandDocuments.length > 0 || directMessage);
  let legacy = useLegacyReader
    ? await extractEnquiry({
        text: directMessage ? email.body : "", subject: null, documents: extractionDocuments,
        correspondenceOnly: !directMessage,
      }, { industrial: industrialSpecs, strictUnits: true, enquiryId: enquiry.id, force: options.forceDocumentProcessing, blindVisionRead:visualReviewOnly })
    : null;
  if (!visualReviewOnly && legacy?.source === "ai" && limits.lowConfidenceSecondPass && !(env.VERCEL_ENV === "preview" && legacy.vision?.attempted)) {
    const missing = (items: ItemDraft[]) => items.reduce((sum, item) => sum + item.missingFields.length, 0);
    if (missing(legacy.items)) {
      const candidate = await extractEnquiry({
        text: directMessage ? email.body : "", subject: null, documents: extractionDocuments,
        correspondenceOnly: !directMessage,
      }, { industrial: industrialSpecs, strictUnits: true, enquiryId: enquiry.id, secondPass: true }).catch(() => null);
      if (candidate?.source === "ai" && missing(candidate.items) < missing(legacy.items) &&
          preservesFirstPassRows(legacy.items, candidate.items)) legacy = candidate;
    }
  }
  const contextResult = correspondenceExtraction(email, structured.items);
  const sourceReference = (item: ItemDraft) => item.sourceEvidence?.rowRef ?? item.sourceRef ?? "";
  let acceptedLegacy = legacy?.items.filter((item) => {
    const reference = sourceReference(item);
    if (directMessage && /^Email body(?:$| row| table)/i.test(reference)) return true;
    const matches = allowedDemandDocuments.filter((doc) => reference === doc.filename || reference.startsWith(doc.filename + " "));
    if (!matches.some((doc) => visualReviewDocuments.has(doc))) return matches.length > 0;
    // Require a distinct image/page row from a completed vision read, not a text fallback.
    if (matches.length !== 1 || legacy.source !== "ai" || !legacy.vision?.succeeded ||
      !/^ (?:image|page \d+) row \d+$/i.test(reference.slice(matches[0].filename.length))) return false;
    // Checking the independent source comes next; no candidate is ready yet.
    return true;
  }) ?? [];
  if (assemblySource) acceptedLegacy=conserveClosedSetDemand(assemblySource,structured.items,acceptedLegacy).inferred;
  if (legacy && acceptedLegacy.length < legacy.items.length) packet.issues.push("Some demand candidates could not be traced to a permitted source.");
  if(ambiguousEmailQuantity) for(const candidate of acceptedLegacy)
    addExtractionHold(candidate,"governor_ambiguous_order_quantity",ambiguousOrderQuantityReason);
  const verificationDocuments = [...visualReviewDocuments];
  const visualCoverageProblem = verificationDocuments.map(visualCoverageIssue).find(Boolean);
  const reviewIssues = new Set(verificationDocuments.map(({filename}) => visualDemandIssue(filename)));
  let verifiedVisual: { method: "independent_ocr" | "independent_models"; rows: Array<{description:string;quantity:number;unit:string;sourceRef:string;originalText:string}> } | null = null;
  const fullVisualPacket = visualReviewOnly && mayReadVisualCandidates && legacy &&
    allowedDemandDocuments.length === verificationDocuments.length && structured.items.length === 0 &&
    acceptedLegacy.length > 0 && acceptedLegacy.length === legacy.items.length &&
    packet.issues.every(issue=>reviewIssues.has(issue)) && completeVisualReadForDocuments(legacy, verificationDocuments);
  if (fullVisualPacket && legacy) {
    const proof = legacy.vision?.sourceReads?.length && legacy.vision.sourceReads.every(r=>r.blind===true) && verifyVisualDemand(verificationDocuments, acceptedLegacy.map(item=>({
      description:item.description,quantity:item.quantity,unit:item.unit,sourceRef:sourceReference(item),
    })));
    if (proof && proof.verified) verifiedVisual = { method:"independent_ocr", rows:proof.rows };
    else if (proof && !proof.verified && ["unsupported_source","unreliable_ocr","unstructured_ocr"].includes(proof.reason)) {
      // Two models agreeing must not erase a contradictory original OCR row,
      // an unmatched source row, duplicate candidate or failed printed count.
      const model = env.AI_VISION_VERIFIER_MODEL.trim();
      const firstModel = legacy.vision?.model?.trim().toLowerCase();
      if (model && firstModel && model.toLowerCase() !== firstModel) {
        const reread = await extractEnquiry({
          text:"", subject:null, correspondenceOnly:true,
          // A blind re-read must not share the first model's wording or OCR text.
          documents:verificationDocuments.map(doc=>({...doc,text:"",pages:doc.pages?.map(page=>({...page,text:""})),tables:[]})),
        }, { industrial:industrialSpecs, strictUnits:true, force:true, enquiryId:enquiry.id, visionVerificationModel:model })
          .catch(() => null);
        const agreement: ConfirmedImageLine[] | null = reread ? agreeOnVisualDemand(legacy, reread, verificationDocuments) : null;
        if (agreement) verifiedVisual = {method:"independent_models",rows:agreement};
      }
    }
  }
  if (verifiedVisual) {
    acceptedLegacy = finalizeItems(verifiedVisual.rows.map(row=>({
      description:row.description, quantity:row.quantity, unit:row.unit, sourceRef:row.sourceRef,
      category:null,brand:null,size:null,material:null,grade:null,pressureRating:null,schedule:null,standard:null,
      missingFields:[],confidence:{},
      evidence:[{field:"description",value:row.description,sourceRef:row.sourceRef,quote:row.originalText.slice(0,300)}],
    })), {industrial:industrialSpecs,strictUnits:true});
    packet.issues = packet.issues.filter(issue=>!reviewIssues.has(issue));
    // Missing OCR is not unreadability once both original-pixel readers agree.
    // Retain holds for all other unreadable attachments except classified decoration.
    const readIds = [
      ...verificationDocuments.flatMap(doc=>doc.id ? [doc.id] : []),
      ...packet.decisions.filter(decision=>decision.role === "CORRESPONDENCE" && decision.decision === "SKIP")
        .map(decision=>decision.sourceDocumentId),
    ];
    unreadableFiles = await db.attachment.count({ where: {
      enquiryId, id:{notIn:readIds}, OR:[
        {extractionStatus:"FAILED"},
        {processingStatus:{in:["FAILED","PARTIAL","NEEDS_REVIEW","PASSWORD_PROTECTED","UNSUPPORTED"]}},
      ],
    } });
  } else if (visualReviewOnly) {
    for (const item of acceptedLegacy) if (verificationDocuments.some(doc=>sourceReference(item).startsWith(doc.filename + " "))) {
      addExtractionHold(item, "governor_visual_source_needs_review", "Compare this AI-read product line with the original image before sourcing.");
    }
  }
  const requiresVisualReview = visualReviewOnly && !verifiedVisual;
  const extraction = legacy ? {
    ...legacy,
    items: [...structured.items, ...acceptedLegacy],
    extraction: {
      ...legacy.extraction,
      ...contextResult.extraction,
      customerContext: contextResult.extraction.customerContext,
      items: [...structured.items, ...acceptedLegacy],
      catalogEntries: legacy.extraction.catalogEntries,
      unreadableParts: legacy.extraction.unreadableParts,
    },
  } : contextResult;
  // Independently review ambiguous specs before the first persist/queue. The
  // reviewer can hold a line but does not rewrite customer requirements.
  if (exactReplay) {
    // This indexed layout accounts for the exact product rows and keeps its
    // free-text notes held for sourcing. No broader unresolved scope is allowed.
    if (!verifiedBody || flatBody.kind !== "verified" || sourceIncomplete || sourceHistoryHold || authored?.hasHistoricalBody ||
        (flatBody.unresolvedContext && flatBody.table.id !== "email-body:indexed-wrapped:1") ||
        structured.verification.length || structured.items.length !== exactReplay.scope.expectedRows ||
        extraction.items.length !== structured.items.length) rejectExactBodyReplay();
    const keys = new Set(structured.items.map(item => item.sourceKey));
    if (keys.size !== exactReplay.scope.expectedRows || exactReplay.rowKeys.some(key => !keys.has(key)) ||
        structured.items.some(item => item.procurementEvidence.sourceDocumentId !== exactReplay.scope.messageId)) rejectExactBodyReplay();
  }
  if(localFirstContactRows?.length && !extraction.items.length && !packet.rows.length){
    packet.rows.push(...localFirstContactRows);
    const imageDecision=packet.decisions.find(d=>d.sourceDocumentId===enquiry.attachments[0]?.id);
    if(imageDecision) Object.assign(imageDecision,{role:"PROCUREMENT_DEMAND",decision:"EXTRACT_ROWS",confidence:0.9,
      rationale:"The single attached image table was read locally from the retained original."});
    packet.issues=packet.issues.filter(issue=>issue!==(enquiry.attachments[0]?.filename+": "+(imageDecision?.rationale??"")));
    if(!sourceEmailFrom?.contradictory && !packet.issues.includes("This email address is not a confirmed buyer for this workspace. Confirm the sender before sourcing."))
      packet.issues.push("This email address is not a confirmed buyer for this workspace. Confirm the sender before sourcing.");
    structured=extractProcurementRows(packet,{verifiedAuthoredBodyDocumentId:verifiedBody ? sourceMessage?.id : undefined});
    extraction.items=[...structured.items];
    extraction.extraction.items=[...structured.items];
  }
  const governor = await governExtraction({
    deterministicOnly: Boolean(exactReplay)||unidentifiedOfficeSender||Boolean(nativePacketScope),
    enquiryId: enquiry.id, items: unidentifiedOfficeSender || sourceEmailFrom?.contradictory || verifiedVisual ? [] : extraction.items,
    sourceDocuments: extractionDocuments, body: directMessage ? email.body : "",
  });
  const packetEvidence = { governor, ...(nativePacketScope?{authoredPacketScope:nativePacketScope}:{}), cardDemandVerification:orderedCard && verifiedBody && structured.verification.length===0 ? orderedCard.card : null, bodyVerification:verifiedBody && flatBody.kind==="verified" ? {method:"original_body_cells",scope:"source_body_rows_only",headersOriginal:flatBody.headersOriginal,completeBody:!flatBody.unresolvedContext,spans:flatBody.spans,...(flatBody.technicalAppendix?.length?{technicalAppendix:flatBody.technicalAppendix}:{}),...(flatBody.referenceAppendix?{requisitionAppendixReconciled:true,referenceAppendix:flatBody.referenceAppendix}:{})} : null, visualVerification: verifiedVisual?.method ?? null, orderedRasterVerification:orderedTable?.proof ?? null,
    roles: [...packet.decisions, ...(packageResult?.summary.duplicates ?? []).flatMap((duplicate) => {
      const original = packet.decisions.find((entry) => entry.sourceDocumentId === duplicate.duplicateOf);
      return original ? [{ ...original, sourceDocumentId: duplicate.attachmentId, filename: duplicate.filename,
        decision: "SKIP", rationale: `Duplicate of document ${duplicate.duplicateOf}.` }] : [];
    })], issues: packet.issues, verification: structured.verification,
    rejectedCandidates: [...structured.rejectedCandidates, ...(legacy?.items.filter((item) => !acceptedLegacy.includes(item)) ?? [])],
  };
  if (packageResult) {
    await db.documentPackage.update({
      where: { id: packageResult.packageId },
      data: { summaryJson: stringifyJson({ ...packageResult.summary, procurement: packetEvidence }) },
    });
  }
  if (enquiry.attachments.length > 0) {
    // Record which semantic prompt produced the product lines, so a later model
    // or prompt upgrade can identify attachments that need a controlled re-run.
    await db.attachment.updateMany({
      where: { enquiryId: enquiry.id },
      data: { promptVersion: `${EXTRACTION_PROMPT_VERSION}:${extraction.vision?.model ?? env.AI_MODEL}` },
    });
  }

  // The model reads the enquiry. Only row-scoped evidence (or a technical
  // clause explicitly matched to that row) can establish an item attribute.
  // Never fill blanks from concatenated emails, drawings, or spreadsheet rows.

  const inlineQuantityExcerpts = new Map<ItemDraft, string>();
  const excerptClaims = new Map<string, number>();
  if (ambiguousEmailQuantity) for (const item of extraction.items) {
    if ("sourceKey" in item) continue;
    const excerpt = legacyOriginalExcerpt(item, [], email.body);
    if (!excerpt) continue;
    inlineQuantityExcerpts.set(item, excerpt);
    excerptClaims.set(excerpt, (excerptClaims.get(excerpt) ?? 0) + 1);
  }

  const persisted = await db.$transaction(async (tx) => {
    if (confirmation) await assertExactBodyReplay(enquiry.id, confirmation, tx);
    // A write to the tenant-scoped parent locks this enquiry before reading or
    // assigning line numbers. Both normal retries and forced reads use this lock.
    const lockedEnquiry = await tx.enquiry.update({
      where: { id: enquiry.id }, data: { updatedAt: new Date() },
      select: { rawText: true, status: true, classification: true, contactId: true },
    });
    const currentAttachments = await tx.attachment.findMany({ where: { enquiryId: enquiry.id }, select: { id: true, sha256: true, contentVersion: true } });
    const attachmentVersions = new Map(enquiry.attachments.map((document) => [document.id, document]));
    if (currentAttachments.length !== attachmentVersions.size || currentAttachments.some((document) => {
      const previous = attachmentVersions.get(document.id);
      return document.sha256 !== previous?.sha256 || document.contentVersion !== previous?.contentVersion;
    })) throw new Error("Enquiry documents changed during extraction. Retry with the current packet.");
    const existing = await tx.enquiryItem.findMany({ where: { enquiryId: enquiry.id } });

    if (assemblySource && sourceMessage) {
      const currentMessage=await tx.message.findUnique({where:{enquiryId:enquiry.id}});
      if (currentMessage?.id!==sourceMessage.id || currentMessage.channel!=="EMAIL" || currentMessage.direction!=="INBOUND" ||
          currentMessage.body!==sourceMessage.body || currentMessage.rawMeta!==sourceMessage.rawMeta ||
          currentMessage.subject!==sourceMessage.subject || currentMessage.bodyTablesJson!==sourceMessage.bodyTablesJson ||
          lockedEnquiry.rawText!==sourceMessage.body || lockedEnquiry.contactId!==enquiry.contactId ||
          lockedEnquiry.classification!=="RFQ") throw new Error("The original screw-set source changed during extraction.");
      if (existing.length) {
        // Fresh intake only. Don't add a parallel kit or re-read existing lines.
        const exactKey=structured.items[0]?.sourceKey;
        if (existing.some(line=>!line.retiredAt && line.sourceKey!==exactKey)) {
          packet.issues.push("An earlier read already created product lines. No existing lines were changed or duplicated.");
          bodyScheduleHeld=true;
        }
        return {createdIds:[],items:await tx.enquiryItem.findMany({where:{enquiryId:enquiry.id,...activeProcurementLines}})};
      }
    }
    if (flatBody.kind==="verified" && flatBody.recoveredWrappedDetails && sourceMessage) {
      const replacementKeys = new Set(structured.items.map(item=>item.sourceKey));
      const provisional = existing.filter(line=>!line.retiredAt && (!line.sourceKey || !replacementKeys.has(line.sourceKey)));
      if (provisional.length) {
        const currentMessage = await tx.message.findUnique({where:{enquiryId:enquiry.id}});
        const sameSource = currentMessage?.id===sourceMessage.id && currentMessage.direction==="INBOUND" &&
          currentMessage.channel==="EMAIL" && currentMessage.body===sourceMessage.body &&
          currentMessage.rawMeta===sourceMessage.rawMeta && currentMessage.subject===sourceMessage.subject &&
          currentMessage.bodyTablesJson===sourceMessage.bodyTablesJson && lockedEnquiry.rawText===sourceMessage.body &&
          lockedEnquiry.contactId===enquiry.contactId && lockedEnquiry.classification==="RFQ" &&
          ["NEW","EXTRACTING","NEEDS_REVIEW","READY"].includes(lockedEnquiry.status);
        const exactScope = verifiedBody && !sourceIncomplete && !sourceHistoryHold && !authored?.hasHistoricalBody &&
          !hasAttachments && !archivedBodyTables.length && !flatBody.unresolvedContext && !structured.verification.length &&
          structured.items.length===flatBody.spans.length && replacementKeys.size===flatBody.spans.length &&
          structured.items.every(item=>item.procurementEvidence.sourceDocumentId===sourceMessage.id) &&
          packet.issues.every(issue=>issue===unknownBodyUnitReason);
        if (!sameSource || !exactScope || !await retireProvisionalBodyReads(tx,enquiry.id,sourceMessage.id,provisional)) {
          // Do not show a second set of active rows or schedule new supplier
          // work next to historical lines the transaction could not replace.
          packet.issues.push(bodySupersessionIssue);
          bodyScheduleHeld=true;
          return { createdIds: [], items: await tx.enquiryItem.findMany({where:{enquiryId:enquiry.id,...activeProcurementLines}}) };
        }
        const retiredIds = new Set(provisional.map(line=>line.id));
        for (const line of existing) if (retiredIds.has(line.id)) line.retiredAt = new Date();
      }
    }
    const byKey = new Map(existing.flatMap((line) => line.sourceKey ? [[line.sourceKey, line] as const] : []));
    if(ambiguousEmailQuantity) for(const line of existing) {
      // Preserve persisted owner edits; prevent a stale machine read or an
      // already queued discovery from reopening this source before clarification.
      if(line.retiredAt || line.reviewStatus==="CONFIRMED" || line.reviewStatus==="REJECTED" || line.specConfirmedAt ||
          line.approvedOfferId || line.specSource!=="EXTRACTED" || !/^Email body(?:$| row)/i.test(line.sourceRef??""))continue;
      const old=parseJson<ItemDraft>(line.extractedJson??"{}",{} as ItemDraft);
      addExtractionHold(old,"governor_ambiguous_order_quantity",ambiguousOrderQuantityReason);
      await tx.enquiryItem.update({where:{id:line.id},data:{reviewStatus:"NEEDS_REVIEW",extractedJson:stringifyJson(old)}});
    }
    const retained = new Set<string>();
    const createdIds: string[] = [];
    let lineNo = existing.reduce((largest, line) => Math.max(largest, line.lineNo), 0) + 1;
    for (const item of extraction.items) {
      const sourceRow = "sourceKey" in item ? item as PacketItem : null;
      const ref = item.sourceEvidence?.rowRef ?? item.sourceRef ?? null;
      const legacyKey = (quantity: number | null) => JSON.stringify(["legacy", item.sourceRef, itemDedupeKey({ ...item, quantity })]);
      // Bind suppression to this original product row, never to an ambiguous
      // amount elsewhere in the message. The held key must not depend on which
      // of the two amounts a model guessed on a given read.
      const inlineExcerpt = inlineQuantityExcerpts.get(item);
      const ambiguousInterpretations = inlineExcerpt !== undefined && excerptClaims.get(inlineExcerpt) === 1
        ? ambiguousInlineAmountInterpretations(inlineExcerpt, item.unit) : [];
      const withholdInlineQuantity = item.quantity != null && ambiguousInterpretations.includes(item.quantity);
      const normalizedQuantity = withholdInlineQuantity ? null : item.quantity;
      const key = sourceRow?.sourceKey ?? (withholdInlineQuantity
        ? JSON.stringify(["legacy_ambiguous_quantity", ref, itemDedupeKey({ ...item, quantity: null })]) : legacyKey(item.quantity));
      const oldInlineMatches = withholdInlineQuantity && !byKey.has(key)
        ? ambiguousInterpretations.flatMap(amount => {
          const old = byKey.get(legacyKey(amount));
          return old && !old.retiredAt ? [old] : [];
        }) : [];
      // Do not add another candidate to a pre-existing collision, or rewrite
      // which prior row an owner authored. The packet remains held.
      if (oldInlineMatches.length > 1) continue;
      // Only a unique, exact row locator can migrate an older owner correction.
      const oldLocator = sourceRow?.procurementEvidence;
      const alternateRef = oldLocator?.sheet ? `${oldLocator.filename} · ${oldLocator.sheet} row ${oldLocator.rowNumber}` : null;
      const historical = !sourceRow || !ref ? [] : existing.filter((line) => !line.retiredAt && !line.sourceKey &&
        (line.sourceRef === ref || (alternateRef && line.sourceRef === alternateRef)));
      // A unit change alters the legacy key. Recover only an otherwise exact,
      // skipped single-line email, keeping its row ID and all other specs.
      const proof = !sourceRow && extraction.source === "ai" && directMessage && bodyTables.length === 0 &&
        extraction.items.length === 1 && sourceMessage && item.unit === "pcs" &&
        !item.rowReview?.flags.length && !packet.issues.length ? emailCountProof(item, email.body) : null;
      const oldKey = proof ? JSON.stringify(["legacy", item.sourceRef, itemDedupeKey({ ...item, unit: null })]) : null;
      const skipped = oldKey ? byKey.get(oldKey) : undefined;
      if (!byKey.has(key) && skipped && proof) {
        retained.add(skipped.id);
        const oldReading = parseJson<{ messageId?: string; rowReview?: { flags?: string[] } }>(skipped.extractedJson ?? "{}", {});
        const missing = parseJson<string[]>(skipped.missingFields, []);
        if (existing.length !== 1 || skipped.unit != null || skipped.sourceRef !== "Email body" ||
          oldReading.messageId !== sourceMessage?.id || oldReading.rowReview?.flags?.length ||
          skipped.retiredAt || skipped.specSource !== "EXTRACTED" || skipped.specConfirmedAt || skipped.approvedOfferId ||
          skipped.quantityFromStock > 0 || skipped.reviewStatus !== "NEEDS_CLARIFICATION" ||
          missing.length !== 1 || !/^unit$/i.test(missing[0]!)) continue;

        const jobKey = "sourcing-enquiry:" + enquiry.id + ":" + sha256(skipped.id).slice(0, 12);
        const [discovery, busy, threads, supplierQuotes, customerQuotes, orders, offers, demand] = await Promise.all([
          tx.sourcingDiscoveryLine.findUnique({ where: { enquiryId_enquiryItemId: { enquiryId: enquiry.id, enquiryItemId: skipped.id } } }),
          tx.backgroundJob.count({ where: { idempotencyKey: jobKey, status: { in: ["QUEUED", "PROCESSING"] } } }),
          tx.supplierThread.count({ where: { enquiryId: enquiry.id } }),
          tx.supplierQuote.count({ where: { enquiryId: enquiry.id } }),
          tx.customerQuotation.count({ where: { enquiryId: enquiry.id } }),
          tx.salesOrder.count({ where: { enquiryId: enquiry.id } }),
          tx.supplierOffer.count({ where: { enquiryItemId: skipped.id } }),
          tx.sourcingDemand.count({ where: { enquiryItemId: skipped.id } }),
        ]);
        const skipReason = parseJson<{ reason?: string }>(discovery?.resultJson ?? "{}", {}).reason;
        if (busy || threads || supplierQuotes || customerQuotes || orders || offers || demand ||
          discovery?.status !== "SKIPPED" || !/^Line requires clarification before outreach: unit\.$/i.test(skipReason ?? "")) continue;

        const repaired = await tx.enquiryItem.update({
          where: { id: skipped.id },
          data: {
            sourceKey: key, unit: "pcs", missingFields: "[]", clarificationQuestion: null, reviewStatus: "PENDING",
            inventoryStatus: "UNCHECKED", inventoryCheckedAt: null, matchedProductId: null, stockMatchStatus: null,
            extractedJson: stringifyJson({ ...oldReading, unit: "pcs", missingFields: [], clarificationQuestion: null, emailCountUnitCorrection: proof }),
          },
        });
        await tx.auditLog.create({ data: {
          action: "enquiry_item.email_count_unit_verified", actorLabel: "ai", entityType: "EnquiryItem",
          entityId: repaired.id, metaJson: stringifyJson({ before: null, after: "pcs", messageId: sourceMessage?.id, evidence: proof }),
        } });
        byKey.set(key, repaired);
        createdIds.push(repaired.id);
        continue;
      }
      const prior = byKey.get(key) ?? oldInlineMatches[0] ?? (historical.length === 1 ? historical[0] : undefined);
      const reviewed = prior && (prior.specSource !== "EXTRACTED" || prior.specConfirmedAt != null || prior.reviewStatus === "CONFIRMED" || prior.approvedOfferId != null);
      if (prior) retained.add(prior.id);
      if (prior?.reviewStatus === "REJECTED") continue;
      // A failed reload must not replace an existing reading with an incomplete
      // snapshot or remove previously corroborated technical fields.
      if (prior?.sourceKey && (unreadableFiles > 0 && recoveredSource)) continue;
      if (reviewed) {
        if (withholdInlineQuantity) continue;
        if (prior.sourceKey !== key || prior.retiredAt) {
          await tx.enquiryItem.update({ where: { id: prior.id }, data: {
            sourceKey: key, retiredAt: null,
            ...(sourceRow && !prior.sourceKey ? {
              sourceRef: ref,
              extractedJson: stringifyJson({
                ...parseJson<Record<string, unknown>>(prior.extractedJson, {}),
                procurementEvidence: sourceRow.procurementEvidence, technicalEvidence: sourceRow.technicalEvidence,
                technicalCandidates: sourceRow.technicalCandidates,
                procurementIssues: sourceRow.procurementIssues, rowReview: sourceRow.rowReview,
              }),
            } : {}),
          } });
        }
        continue;
      }
      // Legacy manual/AI workflows only append new evidence. Verified schedule
      // rows can be refreshed because they have a stable, immutable source key.
      if (!sourceRow && (prior || existing.some((line) => !line.retiredAt && line.sourceRef === ref &&
          (options.forceDocumentProcessing || itemDedupeKey(line) === itemDedupeKey(item))))) {
        // Only update an exact stable match; an owner-confirmed line (handled
        // above) must never be changed by a model review.
        if (prior && !prior.retiredAt && item.rowReview?.flags.some((flag) => flag.startsWith("governor_"))) {
          const quantityMissingFields = withholdInlineQuantity
            ? [...new Set([...parseJson<string[]>(prior.missingFields, []), "Quantity"])] : null;
          await tx.enquiryItem.update({ where: { id: prior.id }, data: {
            reviewStatus: "NEEDS_REVIEW",
            ...(quantityMissingFields ? { sourceKey: key, quantity: null, quantityToSource: 0, missingFields: stringifyJson(quantityMissingFields) } : {}),
            extractedJson: stringifyJson({
              ...parseJson<Record<string, unknown>>(prior.extractedJson, {}),
              ...(quantityMissingFields ? { quantity: null, missingFields: quantityMissingFields } : {}),
              rowReview: item.rowReview,
            }),
          } });
        }
        continue;
      }
      const literalBodyUnit = verifiedBody && sourceRow?.procurementEvidence.sourceDocumentId===sourceMessage?.id
        ? String(sourceRow?.procurementEvidence.fields.unit?.value ?? "").trim() : "";
      // An unknown original code is a fact about the request, not permission
      // to convert it. The unit parser and persisted issues keep this row held.
      const resolvedUnit = procurementUnit(item.unit) ?? (/^[a-z]{1,10}$/i.test(literalBodyUnit) ? literalBodyUnit : null);
      const missingFields = procurementReadiness({
        description: item.description, quantity: normalizedQuantity, unit: resolvedUnit,
        missingFields: stringifyJson(item.missingFields),
        category: item.category,
        industrialSpecJson: item.industrialSpec ? stringifyJson(item.industrialSpec) : null,
      }).missingFields;
      const data = {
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
        unit: resolvedUnit,
        quantity: normalizedQuantity,
        missingFields: stringifyJson(missingFields),
        confidence: stringifyJson(item.confidence ?? {}),
        sourceRef: item.sourceEvidence?.rowRef ?? item.sourceRef ?? null,
        clarificationQuestion: item.clarificationQuestion,
        reviewStatus:
          item.rowReview?.flags?.length ? "NEEDS_REVIEW" : missingFields.length ? "NEEDS_CLARIFICATION" : "PENDING",
        // Keep how this line was read with the line itself, so a later reviewer
        // can tell vision extraction from a text-only fallback.
        extractedJson: stringifyJson({
          ...item,
          ...(withholdInlineQuantity ? { quantity: null, missingFields } : {}),
          messageId: /^Email body/i.test(item.sourceRef ?? "") ? sourceMessage?.id ?? null : undefined,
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
      };
      if (prior?.extractedJson && prior.extractedJson !== data.extractedJson) {
        await tx.auditLog.create({ data: {
          action: "enquiry_item.extraction_superseded", actorLabel: "rule-parser", entityType: "EnquiryItem",
          entityId: prior.id, metaJson: stringifyJson({ priorExtraction: prior.extractedJson }),
        } });
      }
      const updated = prior && prior.extractedJson === data.extractedJson && prior.retiredAt == null
        ? prior
        : prior ? await tx.enquiryItem.update({
            where: { id: prior.id },
            data: exactReplay ? { ...data } : { ...data, sourceKey: key, retiredAt: null, inventoryStatus: "UNCHECKED",
              inventoryCheckedAt: null, quantityFromStock: 0, quantityToSource: normalizedQuantity ?? 0,
              matchedProductId: null, stockMatchStatus: null },
          })
          : await tx.enquiryItem.create({ data: { ...data, enquiryId: enquiry.id, lineNo: lineNo++, sourceKey: key, quantityToSource: normalizedQuantity ?? 0 } });
      retained.add(updated.id);
      byKey.set(key, updated);
      if (updated.inventoryStatus === "UNCHECKED") createdIds.push(updated.id);
    }
    // Retire superseded machine-generated candidates only after a complete
    // source reading. Preserve old records and their dependent audit history.
    if (structured.items.length && !structured.verification.length && !sourceIncomplete && !bodyScheduleHeld) {
      const completePacket = unreadableFiles === 0 && !packet.issues.length;
      const excludedSources = packet.decisions.filter((role) => role.decision === "ENRICH_ONLY" || role.decision === "SKIP");
      const stale = existing.filter((line) => {
        if (line.retiredAt || retained.has(line.id) || !line.extractedJson || !(line.sourceKey || line.sourceRef)) return false;
        if (line.specConfirmedAt || line.reviewStatus === "CONFIRMED" || line.approvedOfferId || verifiedBody && line.specSource !== "EXTRACTED") return false;
        const ref = line.sourceRef ?? "";
        return completePacket || /^Email (?:subject|body)(?:$|[ :])/i.test(ref) ||
          excludedSources.some(({ filename }) => ref === filename || ref.startsWith(`${filename} `));
      });
      if (stale.length) {
        await tx.enquiryItem.updateMany({
          where: { id: { in: stale.map((line) => line.id) } }, data: { retiredAt: new Date() },
        });
      }
    }
    if(authored?.hasHistoricalBody || ambiguousBodyTableQuantity) for(const line of existing) {
      if(retained.has(line.id) || line.retiredAt || line.reviewStatus==="CONFIRMED" || line.reviewStatus==="REJECTED" ||
          line.specConfirmedAt || line.approvedOfferId || line.specSource!=="EXTRACTED" ||
          !/^Email body(?:$| row| table)/i.test(line.sourceRef??"")) continue;
      const priorRead=parseJson<ItemDraft>(line.extractedJson??"{}",{} as ItemDraft);
      if (ambiguousBodyTableQuantity) {
        // An older different-key machine reading may already have queued sourcing.
        // Leave exact retained sibling rows and owner decisions untouched.
        addExtractionHold(priorRead,"governor_ambiguous_order_quantity",ambiguousOrderQuantityReason);
      } else {
        addExtractionHold(priorRead,"governor_historical_body_unverified","This older extracted line could not be traced to the current request; do not use quoted quantities for sourcing.");
      }
      await tx.enquiryItem.update({where:{id:line.id},data:{reviewStatus:"NEEDS_REVIEW",extractedJson:stringifyJson(priorRead)}});
    }
    const savedItems = await tx.enquiryItem.findMany({ where: { enquiryId: enquiry.id, ...activeProcurementLines } });
    if (exactReplay && confirmation) {
      // Re-read only the approved exact rows. Any cardinality, row identity,
      // or source conflict rolls back all row, status and approval changes.
      if (savedItems.length !== exactReplay.scope.expectedRows ||
          savedItems.some(item => !item.sourceKey || !exactReplay.rowKeys.includes(item.sourceKey) || !exactReplay.rowIds.includes(item.id))) rejectExactBodyReplay();
      const summary = procurementSummary(savedItems);
      const requiresReview = packet.issues.length > 0 || summary.needsClarification > 0 || summary.needsReview > 0;
      await tx.enquiry.update({
        where: { id: enquiry.id }, data: {
          status: requiresReview ? "NEEDS_REVIEW" : "READY", requiresReview,
          reviewReason: requiresReview ? [...packet.issues, ...(summary.needsReview || summary.needsClarification
            ? ["Some original source rows need clarification or verification before sourcing."] : [])].join(" ") : null,
          extractedJson: stringifyJson({ ...extraction.extraction, procurement: packetEvidence }),
          extractionConfidence: extraction.extraction.classificationConfidence,
        },
      });
      await tx.message.update({ where: { id: exactReplay.scope.messageId },
        data: { processingStatus: requiresReview ? "NEEDS_REVIEW" : "PROCESSED" } });
      await tx.auditLog.create({ data: {
        action: EXACT_BODY_REPLAY_ACTION, actorId: confirmation.ownerId, actorLabel: "owner",
        entityType: "Enquiry", entityId: enquiry.id,
        metaJson: stringifyJson({ sourceMessageId: exactReplay.scope.messageId, expectedRows: savedItems.length,
          bodySha256: exactReplay.scope.bodySha256, noFollowUpWork: true }),
      } });
      return { createdIds: [], items: savedItems, exactOutcome: { items: savedItems.length, requiresReview } };
    }
    return { createdIds, items: savedItems };
  }, { timeout: 60_000, ...(exactReplay || (flatBody.kind==="verified" && flatBody.recoveredWrappedDetails) ? {isolationLevel:"Serializable" as const} : {}) });
  if ("exactOutcome" in persisted && persisted.exactOutcome) return persisted.exactOutcome;
  const { createdIds, items } = persisted;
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

  const summary = procurementSummary(items);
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
  const imageCount = extractionDocuments.reduce((sum, doc) => sum + (doc.images?.length ?? 0), 0);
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
  const autoSourcingBlocked = requiresVisualReview || incompleteVision || ((imageCount > 0 || recoveredFromSaved) && !visionVerified);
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
    unreadableFiles > 0 || packet.issues.length > 0 || structured.verification.length > 0 ||
    summary.needsClarification > 0 || summary.needsReview > 0 ||
    (extraction.source === "rule" && !isTransientAiFailure) ||
    autoSourcingBlocked;
  if (deadlineExpired) requiresReview = true;

  const quietSetReview=isQuietClosedSetReview({
    proof:assemblySource,conserved:setMerge.kind==="CONSERVED" && !structured.verification.length,
    confirmedBuyer:knownBodyCustomer,issues:packet.issues,items,
    noUnrelatedHold:!deadlineExpired && !unreadableFiles && !autoSourcingBlocked && !isTransientAiFailure && !governor.held,
  });
  // A policy record alone does not opt legacy tenants into autonomous
  // product routing. Keep the existing narrow quiet-set notification rule
  // below independently; this disposition controls only owner surfaces.
  const ownerProductAutomation = unattendedMode && updateEnquiryStatus && knownBodyCustomer &&
    (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow==="OWNER_APPROVAL";
  const quietConfirmedSet=ownerProductAutomation && requiresReview && quietSetReview && !sourceIncomplete &&
    !extraction.aiError && !sourceHistoryHold && !sourceEmailFrom?.contradictory && sourceMessage?.channel==="EMAIL" && sourceMessage.direction==="INBOUND";
  // Retained packaging cells are informative, never proof of a pack size.
  // The original sourcing hold stays intact; only the owner-facing disposition
  // can be passive. No other packet/readability reason may be present.
  const sourcePackagingOnly=verifiedBody && packet.issues.length===1 && packet.issues[0]===unknownBodyUnitReason &&
    packet.rows.some(row=>recordedOpaquePackagingUnit(row)!==null) &&
    packet.rows.every(row=>!!row.unit || recordedOpaquePackagingUnit(row)!==null);
  // The indexed parser deliberately holds its row-bound technical notes for
  // sourcing. They need not become an owner assignment if the exact separate
  // note cell on every current row actually survived persistence.
  const retainedIndexedNotes=verifiedBody && flatBody.kind==="verified" &&
    flatBody.table.id==="email-body:indexed-wrapped:1" && !!flatBody.unresolvedContext &&
    packet.issues.length===1 && packet.issues[0]===flatBody.unresolvedContext &&
    flatBody.spans.length===packet.rows.length && packet.rows.every((row,i)=>
      row.rowNumber===flatBody.spans[i].from && row.otherFields?.["External note"]?.value===flatBody.table.rows[i]?.cells[4]);
  // Closure of original body rows does not classify or approve an attachment.
  // An intact unassigned companion image can stay explicitly pending without
  // turning into a product-edit job. Never use a possible demand document,
  // unread original, additional rows, or an unrelated packet error this way.
  const currentBodyOnly=ownerProductAutomation && verifiedBody && sourceMessage?.bodyRetained &&
    sourceMatches && !archivedBodyTables.length && !authored?.hasHistoricalBody && !sourceIncomplete && !sourceHistoryHold;
  const requisitionProof=currentBodyOnly && flatBody.kind==="verified" &&
    flatBody.table.id==="email-body:requisition:1" && !!flatBody.unresolvedContext
    ? provePassiveRequisitionBody(email.body) : null;
  // The underlying parser has a different proof for each of these whole
  // authored schedules. Their unknown supplement gets no demand or pricing
  // authority. Unheaded IDs and a configured set stay exactly as written.
  const isolatedBodyLayout=currentBodyOnly && flatBody.kind==="verified" &&
    (flatBody.table.id==="email-body:compact-numbered:1" && !flatBody.unresolvedContext ||
     flatBody.table.id==="email-body:configured-set:1" && flatBody.unresolvedContext &&
       flatBody.spans.length===1 && flatBody.table.header[3]==="Set specifications" ||
     flatBody.table.id==="email-body:single-stock:1" && flatBody.unresolvedContext &&
       flatBody.spans.length===1 && flatBody.table.header[1]==="Additional details" ||
     flatBody.table.id==="email-body:columns:1" && flatBody.unresolvedContext==="Text outside the extracted table still needs reconciliation." &&
       flatBody.spans.length===1 && flatBody.authoredTrailingNote?.row===flatBody.spans[0].from &&
       flatBody.authoredTrailingNote.line>flatBody.spans[0].to &&
       flatBody.table.header.at(-1)==="Additional description after table")
    ? flatBody : null;
  const scopedBody=requisitionProof??isolatedBodyLayout;
  const orderedContextNote=isolatedBodyLayout?.table.id==="email-body:configured-set:1" ? "Set specifications" as const
    : isolatedBodyLayout?.table.id==="email-body:single-stock:1" ? "Additional details" as const
    : isolatedBodyLayout?.table.id==="email-body:columns:1" ? "Additional description after table" as const : undefined;
  const attachment=enquiry.attachments[0], companion=documents[0];
  const companionRole=companion?.id && packet.decisions.find(d=>d.sourceDocumentId===companion.id);
  const pendingBodyImage=scopedBody && hasAttachments && enquiry.attachments.length===1 &&
    documents.length===1 && packageResult?.documents.length===1 &&
    packageResult.documents[0].originalBytesVerified===true &&
    attachment && companion?.id===attachment.id && packageResult.documents[0].attachmentId===attachment.id &&
    attachment.messageId===sourceMessage?.id && (attachment.sizeBytes??0)>0 && /^[a-f0-9]{64}$/i.test(attachment.sha256) &&
    // A no-provider worker can decode the same original PNG without producing
    // a model payload. Conversely a real file cue in a name/subject must not
    // become quiet just because provider-disabled vision candidates are empty.
    (requisitionProof ? /^image[-_ ]?\d{1,6}\.png$/i.test(attachment.filename)
      : /^(?:image[-_ ]?\d{1,6}|\d{8,18}_\d{6,18})\.(?:png|jpe?g)$/i.test(attachment.filename)) &&
    !/\b(?:attach(?:ed|ments?)|enclos(?:ed|ures?)|images?|photos?|pictures?|screenshots?|scans?|drawings?)\b/i.test(email.subject??"") &&
    !/\b(?:attach(?:ed|ments?)|enclos(?:ed|ures?)|see (?:the )?(?:images?|photos?|pictures?|screenshots?|drawings?)|refer to (?:the )?(?:file|image|photo|drawing)|as (?:shown|listed) in (?:the )?(?:image|photo|scan|drawing))\b/i.test(email.body) &&
    !email.body.toLowerCase().replace(/\[cid:[^\]\r\n]+\]/gi,"").includes(attachment.filename.toLowerCase()) &&
    companion.kind==="image" && (companion.format==="PNG" || !requisitionProof && companion.format==="JPEG") && companion.pageCount===1 &&
    typeof companion.metadata?.width==="number" && Number.isSafeInteger(companion.metadata.width) && companion.metadata.width>0 &&
    typeof companion.metadata.height==="number" && Number.isSafeInteger(companion.metadata.height) && companion.metadata.height>0 &&
    companion.metadata.frameCount===1 && !companion.metadata.declaredMimeMismatch && !companion.metadata.extensionMismatch &&
    !companion.recoveredFromSaved && !companion.text.trim() && !companion.tables?.length &&
    companionRole && companionRole.role==="UNKNOWN" && companionRole.decision==="REVIEW" &&
    !packet.demandDocuments.length && !packet.visionReviewDocuments.length && !requiresVisualReview &&
    !incompleteVision && unreadableFiles<=1
      ? {attachmentId:attachment.id,sha256:attachment.sha256,status:"ROLE_UNRESOLVED" as const,
         issue:companionRole.filename+": "+companionRole.rationale}
      : null;
  const scopedPassiveIssues=flatBody.kind==="verified"
    ? [...(flatBody.unresolvedContext?[flatBody.unresolvedContext]:[]),
      ...(pendingBodyImage?[mixedBodyAttachmentReason,pendingBodyImage.issue]:[])] : [];
  const isOnlyScopedPassiveHold=scopedPassiveIssues.length===packet.issues.length &&
    new Set(packet.issues).size===packet.issues.length && packet.issues.every(issue=>scopedPassiveIssues.includes(issue));
  const retainedRequisitionNotes=!!(requisitionProof && (!hasAttachments || pendingBodyImage) && isOnlyScopedPassiveHold && requisitionProof.spans.length===packet.rows.length &&
    packet.rows.every((row,i)=>row.sourceDocumentId===sourceMessage?.id &&
      row.key===JSON.stringify([sourceMessage.id,"body-schedule",requisitionProof.spans[i].from,requisitionProof.spans[i].to]) &&
      row.otherFields?.["Technical appendix"]?.value===requisitionProof.table.rows[i]?.cells[6]));
  const retainedBodyWithPendingImage=!!(isolatedBodyLayout && pendingBodyImage && isOnlyScopedPassiveHold &&
    isolatedBodyLayout.spans.length===packet.rows.length && packet.rows.every((row,i)=>
      row.sourceDocumentId===sourceMessage?.id &&
      row.key===JSON.stringify([sourceMessage.id,"body-schedule",isolatedBodyLayout.spans[i].from,isolatedBodyLayout.spans[i].to]) &&
      (!orderedContextNote || row.otherFields?.[orderedContextNote]?.value===
        isolatedBodyLayout.table.rows[i]?.cells[isolatedBodyLayout.table.header.indexOf(orderedContextNote)])));
  const sourceOnlyInfo=sourcePackagingOnly || retainedIndexedNotes || retainedRequisitionNotes || retainedBodyWithPendingImage;
  const passivelyPendingImage=retainedRequisitionNotes || retainedBodyWithPendingImage ? pendingBodyImage : null;
  const waTextProof = unattendedMode && updateEnquiryStatus && requiresReview && !deadlineExpired && !packet.issues.length &&
    !structured.verification.length && !governor.held && !unresolvedSource && !isTransientAiFailure && !autoSourcingBlocked &&
    !unreadableFiles && !hasOcrRowsToReview && sourceMessage?.channel==="WHATSAPP" && enquiry.contactId &&
    (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}))?.commercialWorkflow==="OWNER_APPROVAL"
    ? verifyRetainedWhatsAppProducts({source:sourceMessage,enquiryText:enquiry.rawText,lines:items,
      nativeText:sourceMeta.whatsappPriceEligible===true&&!sourceMeta.pendingMedia?.length,providerReply:!!sourceMeta.whatsappReplyToId,hasAttachments,
      currentRfq:enquiry.classification==="RFQ" && enquiry.classificationConfidence>=0.65}) : null;
  const waPhone=waTextProof ? canonicalPhone(sourceMessage?.fromAddress) : "";
  const waContacts=waPhone ? await db.contact.findMany({where:{phone:waPhone},select:{id:true,kind:true},take:2}) : [];
  const waIdentity=waContacts.length===1 && waContacts[0].id===enquiry.contactId && ["CUSTOMER","UNKNOWN"].includes(waContacts[0].kind) ? waContacts[0] : null;
  const waRouting=waTextProof && waIdentity ? {version:1,enquiryId:enquiry.id,messageId:waTextProof.messageId,lineCount:waTextProof.rows.length,status:"NEEDS_REVIEW",
    origin:"WHATSAPP_NATIVE_TEXT",firstContact:waIdentity.kind!=="CUSTOMER"} : null;
  const productRouting=waRouting ?? (quietConfirmedSet ? {version:1,enquiryId:enquiry.id,messageId:sourceMessage!.id,lineCount:1,status:"NEEDS_REVIEW"} : passiveProductRouting({
    enquiryId:enquiry.id,messageId:sourceMessage?.id,autonomous:ownerProductAutomation,
    knownBuyer:knownBodyCustomer,requiresReview,retainedIndexedNotes,retainedRequisitionNotes,
    ...(retainedBodyWithPendingImage && orderedContextNote?{orderedContextNote}:{}),
    fullyRead:!!orderedTable || (verifiedBody && flatBody.kind==="verified" && (!flatBody.unresolvedContext || retainedIndexedNotes || retainedRequisitionNotes || retainedBodyWithPendingImage) &&
      (!hasAttachments || !!passivelyPendingImage || !!orderedCard) &&
      sourceMessage?.channel==="EMAIL" && sourceMessage.direction==="INBOUND" && enquiry.classification==="RFQ"),
    independentHold:!!(sourceEmailFrom?.contradictory || sourceIncomplete || sourceHistoryHold || ambiguousEmailQuantity ||
      ambiguousBodyTableQuantity || (bodyScheduleHeld && !sourceOnlyInfo) || deadlineExpired ||
      (!passivelyPendingImage && (unreadableFiles || autoSourcingBlocked)) ||
      extraction.aiError || governor.held || (packet.issues.length && !sourceOnlyInfo) || structured.verification.length || hasOcrRowsToReview),
    sources:packet.rows,lines:items,
  }));
  // This path only records that a complete, retained image packet awaits
  // evidence. It leaves Product, Message, sourcing and approval holds intact.
  const imageEvidenceInput = !productRouting && unattendedMode && updateEnquiryStatus && requiresReview && !items.length &&
    !deadlineExpired && !sourceIncomplete && !sourceHistoryHold && !archivedBodyTables.length && !authored?.hasHistoricalBody &&
    !extraction.aiError && !legacy?.aiError && !governor.held && !structured.verification.length &&
    !packet.rows.length && !acceptedLegacy.length && !verifiedVisual && !legacy?.vision?.attempted &&
    sourceMessage?.channel==="EMAIL" && sourceMessage.direction==="INBOUND" && sourceMessage.bodyRetained && sourceMatches &&
    sourceEmailFrom?.address && !sourceEmailFrom.contradictory && enquiry.contactId && enquiry.classification==="RFQ" &&
    (enquiry.classificationConfidence??0)>=0.65 && packageResult && !packet.references.length &&
    {enquiryId:enquiry.id,messageId:sourceMessage.id,body:email.body,
      attachments:enquiry.attachments,readings:packageResult.documents,
      roles:packet.decisions.filter(d=>d.sourceDocumentId!==sourceMessage.id),issues:packet.issues};
  const cardObservation=imageEvidenceInput ? observeAuthoredCardPacket(imageEvidenceInput) : null;
  const namedCardException=imageEvidenceInput ? exactCardException : null;
  const potentialImages=imageEvidenceInput ? passiveImageIntake(imageEvidenceInput) ?? passivePartialCard(imageEvidenceInput,cardObservation,sourceMessage?.body??"",enquiry.contactId??"") ?? namedCardException : null;
  const possibleIntegrityIssue=imageEvidenceInput && !potentialImages && flatBody.kind==="absent" &&
    typeof sourceMessage?.body==="string" && enquiry.contactId ? proveAttachmentIntegrityDiagnostic({
      ...imageEvidenceInput,originalBody:sourceMessage.body,contactId:enquiry.contactId,
    }) : null;
  const imageContacts=(potentialImages || possibleIntegrityIssue) && sourceEmailFrom
    ? await exactInboundEmailContacts(sourceEmailFrom.address) : [];
  const ownerImageRouting=imageContacts.length===1 && imageContacts[0].kind==="CUSTOMER" &&
    imageContacts[0].id===enquiry.contactId &&
    (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow==="OWNER_APPROVAL";
  const imagePending=ownerImageRouting ? potentialImages : null;
  const orderedTablePending=orderedTableProof && "pending" in orderedTableProof && !items.length && !enquiry.items.length && !deadlineExpired &&
    !structured.verification.length && !legacy && !extraction.aiError && !governor.held &&
    !imagePending && !possibleIntegrityIssue ? orderedTableProof.pending : null;
  const attachmentIntegrityDiagnostic=ownerImageRouting ? possibleIntegrityIssue : null;
  const tableObservation = attachmentIntegrityDiagnostic ? await readIntactTableObservation(attachmentIntegrityDiagnostic,enquiry.attachments,readAttachment) : null;
  const imageStructureUnverified = !items.length && packageResult?.documents.some(({originalBytesVerified,analysis})=>
    originalBytesVerified===true && analysis.format==="PNG" && analysis.metadata?.imageReaderState==="OCR_DISABLED" &&
    analysis.metadata?.frameCount===null);
  const imagePayloadUnavailable = !items.length && packageResult?.documents.some(({originalBytesVerified,analysis})=>
    originalBytesVerified===true && analysis.metadata?.imageReaderState==="VISION_PAYLOAD_UNAVAILABLE");
  const recoveredImageReviewReason = "The page images could not be reloaded from storage, so the extracted text was recovered from a previously saved analysis. The original file needs to be read again and the products verified before sourcing.";

  await db.enquiry.update({
    where: { id: enquiry.id },
    data: {
      status: updateEnquiryStatus ? (requiresReview ? "NEEDS_REVIEW" : "READY") : undefined,
      requiresReview,
      extractionConfidence: extraction.extraction.classificationConfidence,
      extractedJson: stringifyJson({ ...extraction.extraction, procurement: { ...packetEvidence,
        ...(productRouting && retainedRequisitionNotes && requisitionProof ? { passiveRequisitionBody:{
          scope:"body_only",rowCount:requisitionProof.spans.length,referenceSections:requisitionProof.referenceAppendix?.length,
          technicalSections:requisitionProof.technicalAppendix?.length,
          ...(passivelyPendingImage?{pendingAttachment:passivelyPendingImage}:{}),
        }} : {}),
        ...(productRouting && retainedBodyWithPendingImage && passivelyPendingImage ? {passiveBodyWithPendingAttachment:{
          scope:"body_only",rowCount:items.length,layout:isolatedBodyLayout?.table.id,pendingAttachment:passivelyPendingImage,
        }} : {}),
      }, ...(cardObservation ? {argusCardEvidence:cardObservation} : {}), catalogEntries: [...catalogEntries.values()], argusProductRouting:productRouting, ...(waRouting&&waTextProof?{argusWhatsAppTextProof:waTextProof}:{}), argusImageIntakePending:imagePending,
        argusAttachmentIntegrityDiagnostic:attachmentIntegrityDiagnostic, argusOrderedTablePending:orderedTablePending, ...(tableObservation ? {argusUnassignedTableObservation:tableObservation} : {}) }),
      customerName: enquiry.customerName ?? extraction.extraction.customerName ?? undefined,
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
      reviewReason: attachmentIntegrityDiagnostic ? attachmentIntegrityDetail : orderedTablePending ? orderedTablePendingDetail : imagePending ? (imagePending.kind==="ATTACHMENT_CARD_OBSERVED" ? (namedCardException===imagePending?passiveCardExceptionReason:passiveCardReason) : passiveImageReason) : productRouting ? (waRouting?.firstContact ? passiveWhatsAppFirstContactReason : requiresReview ? passiveProductReviewReason : passiveProductReadyReason) : requiresReview
        ? deadlineExpired
          ? `The customer's bid deadline (${responseDeadline?.toISOString().slice(0, 10)}) has passed. Confirm whether a late submission is still accepted before quoting.`
          : sourceEmailFrom?.contradictory ? contradictoryEmailSenderReason
          : sourceHistoryHold ? sourceHistoryReason
          : (ambiguousEmailQuantity || ambiguousBodyTableQuantity) ? (assemblySource?closedSetQuantityHoldReason:ambiguousOrderQuantityReason)
          : sourceIncomplete ? (sourceMeta.attachmentFetchIncomplete
            ? "An email attachment was not retrieved. Recover the missing source before sourcing."
            : "The retained message may be truncated. Recover its complete body before sourcing.")
          : bodyScheduleHeld && verifiedBody && flatBody.kind==="verified" ? [
              "Argus read " + flatBody.spans.length + " original body rows.",
              ...packet.issues,
            ].join(" ")
          : bodyScheduleHeld && flatBody.kind==="hold" ? flatBody.reason
          : requiresVisualReview
            ? !mayReadVisualCandidates
              ? "Argus did not send these images to AI because the sender is not a confirmed contact. Verify the sender before re-reading."
              : visualCoverageProblem
                ? visualCoverageProblem + " Obtain a clean, complete copy of the attachment before sourcing."
                : items.length > 0
                  ? "Compare the AI-read products with the original images before sourcing."
                  : "Argus could not verify a product list in the attached images. Check the originals before sourcing."
          : governor.held > 0
            ? [
                recoveredFromSaved ? recoveredImageReviewReason : null,
                `Argus could not verify ${governor.held} product ${governor.held === 1 ? "line" : "lines"} against the original. Open Products to see what was held.`,
              ].filter(Boolean).join(" ")
          : verifiedBody && flatBody.kind==="verified" && !packet.issues.length && !structured.verification.length &&
            (summary.needsClarification || summary.needsReview)
            ? "Argus verified all " + flatBody.spans.length + " original body rows. " +
              (structured.items.some(i=>i.procurementIssues.includes("manufacturer_pending"))
                ? "A requested part has a manufacturer marked as pending; confirm it before supplier selection."
                : "Some requested products still need specification or identity confirmation before sourcing.")
          : imageStructureUnverified
            ? "An original attachment could not be verified as one complete image. Argus retained the file and did not read or source products."
          : imagePayloadUnavailable
            ? "Argus could not prepare an original attachment for the configured image reader. No products were read or sourced."
          : nativePacketScope?.kind==="UNVERIFIED_EXPLICIT_PACKET_SCOPE" ? nativePacketScope.reason
          : packet.issues.length || structured.verification.length
            ? "Some document roles or source mappings need review. Check the recorded procurement evidence."
          : recoveredFromSaved
            ? recoveredImageReviewReason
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
                  : summary.needsClarification || summary.needsReview
                    ? "One or more product lines need clarification or source review."
                  : extraction.aiError
                    ? "Products were read without AI assistance. Please check them before sourcing."
                    : "Please check the extracted products."
        : null,
    },
  });

  // Defer inventory checks to a separate batch job so extraction is not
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

  let sourcingSlots = limits.maxItemsPerEnquiry;
  let cappedItems = 0;
  const toSource: string[] = [];
  const checkedInline = new Set<string>();
  const canAutoSource = !unattendedMode && !options.skipAutoSourcing && !sourceIncomplete && !bodyScheduleHeld && !visualReviewOnly && !autoSourcingBlocked && !packet.issues.length;
  for (const stored of items) {
    let item = stored;
    // New lines are created as UNCHECKED, and the stock check normally runs
    // later as a batch job. Automatic sourcing must not wait for that job: a
    // line with no stock position can never be eligible, so every new enquiry
    // was skipped. Check the line now, bounded by the sourcing cap.
    if (canAutoSource && item.inventoryStatus === "UNCHECKED" && sourcingSlots > 0) {
      try {
        const checked = await applyInventoryCheck(item.id);
        if (checked?.item) {
          item = checked.item;
          checkedInline.add(item.id);
        }
      } catch (error) {
        console.warn(
          "[enquiry] inventory check before sourcing failed:",
          error instanceof Error ? error.message : error,
        );
      }
    }
    const eligibility = supplierSearchEligibility(item);
    if (canAutoSource && eligibility.eligible && eligibility.status !== "UNCHECKED") {
      if (sourcingSlots <= 0) {
        cappedItems += 1;
        continue;
      }
      sourcingSlots -= 1;
      toSource.push(item.id);
    }
  }

  // Check the remaining new lines in the batch job; the ones checked above are
  // left out so the work is not done twice.
  const batchIds = createdIds.filter((id) => !checkedInline.has(id));
  if (batchIds.length > 0) {
    await enqueueJob({
      type: JOB_TYPES.CHECK_INVENTORY_BATCH,
      payload: { enquiryId: enquiry.id, itemIds: batchIds },
      idempotencyKey: `inventory-batch:${enquiry.id}:${sha256([...batchIds].sort().join(","))}`,
    });
  }

  if (unattendedMode && items.length > 0 && !sourceEmailFrom?.contradictory && !options.skipAutoSourcing && !visualReviewOnly && !sourceIncomplete && !bodyScheduleHeld && !ambiguousEmailQuantity && !sourceHistoryHold) {
    // Grouped unattended sourcing replaces the legacy per-line search/RFQ
    // pipeline. Persist one idempotent job for the normal worker entry point.
    const lineKey = sha256(items.map((item) => item.id).sort().join(",")).slice(0, 12);
    await enqueueJob({
      type: JOB_TYPES.SOURCING_ENQUIRY,
      payload: { enquiryId: enquiry.id },
      // The original unit-blocked job already completed. The persisted marker
      // keeps this second attempt idempotent even if extraction retries.
      idempotencyKey: "sourcing-enquiry:" + enquiry.id + ":" + lineKey +
        (items.length === 1 && parseJson<{ emailCountUnitCorrection?: unknown }>(items[0]?.extractedJson ?? "{}", {}).emailCountUnitCorrection
          ? ":verified-count-unit:v1" : ""),
      maxAttempts: 3,
    });
  }

  // Run sourcing in parallel in-process (no job queue) so a 150-line enquiry
  // does not wait for per-item queue slots. Bounded concurrency keeps the
  // outbound search load sane.
  if (toSource.length > 0) {
    const concurrency = 6;
    const queue = [...toSource];
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length > 0) {
        const id = queue.shift();
        if (!id) break;
        try {
          await runSourcingForItem(id, { discoveryOnly: false });
        } catch (error) {
          console.error("[enquiry] sourcing failed", { enquiryItemId: id, error: error instanceof Error ? error.message : String(error) });
        }
      }
    });
    await Promise.all(workers);
  }
  // Sourcing-cap overflow is informational; it is already visible on the enquiry
  // page, so we do not raise an alert for it.
  if (cappedItems > 0) {
    console.info(`[enquiry] ${cappedItems} item(s) kept for review (not auto-sourced) on enquiry ${enquiry.id}`);
  }

  // Only alert when the enquiry actually needs a human decision. Auto-sourced
  // enquiries are visible in the enquiries list and need no alert.
  if (items.length > 0 && requiresReview && !quietSetReview && !productRouting) {
    const { notifyOwner } = await import("../audit");
    await notifyOwner({
      type: "ENQUIRY_REVIEW",
      title: "A new enquiry needs your review",
      body: `${items.length} product${items.length === 1 ? "" : "s"} read from the request.`,
      link: `/enquiries/${enquiry.id}`,
    });
  }

  if ((sourceMessage?.channel === "WHATSAPP" || sourceMessage?.channel === "EMAIL") && enquiry.attachments.length === 0 && !sourceEmailFrom?.contradictory && !sourceIncomplete && !bodyScheduleHeld && !ambiguousEmailQuantity && !sourceHistoryHold) {
    const { prepareCustomerPriceReply } = await import("../pricing/customerPriceReply");
    await prepareCustomerPriceReply(enquiry.id).catch(async () => {
      await writeAudit({ action: "whatsapp.price_reply_draft_failed", entityType: "Enquiry", entityId: enquiry.id, actorLabel: "system" });
    });
  }
  // A transient fallback may schedule another extraction and is not a terminal mail read.
  if(waRouting && sourceMessage) await db.message.updateMany({where:{id:sourceMessage.id,channel:"WHATSAPP",bodyHash:sourceMessage.bodyHash,
    enquiryId:enquiry.id,processingStatus:"PROCESSING"},data:{processingStatus:"PROCESSED"}});
  if (!isTransientAiFailure) await options.onTerminalEmailExtraction?.(requiresReview && !productRouting);
  return { items: items.length, requiresReview };
}

/** Manual re-run of the inventory comparison for every line. Kept sequential so
 * the caller (a manual admin action) sees clear progress. For automatic flows,
 * use CHECK_INVENTORY_BATCH instead.
 */
export async function checkEnquiryInventory(enquiryId: string) {
  const items = await db.enquiryItem.findMany({ where: { enquiryId, ...activeProcurementLines } });
  for (const item of items) {
    await applyInventoryCheck(item.id);
  }
  return items.length;
}

/** Kept for callers that used the old helper name. */
export const normalizeIdentifier = (value: string | null | undefined): string =>
  value && value.includes("@") ? (parseEmailAddress(value) || value.trim().toLowerCase()) : canonicalPhone(value);
