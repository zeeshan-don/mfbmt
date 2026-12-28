import { db } from "../db";
import { writeAudit } from "../audit";
import { sha256 } from "../crypto";
import { parseJson,stringifyJson } from "../json";
import { whatsappImageSha,type WaImageReceipt } from "./whatsappImageReceipt";
import {
assertAllowedUpload,readAttachment,
saveAttachmentForOrganization,
storageReadiness,
} from "../storage";
import { requireTenantId } from "../tenant";
import { enqueueJob } from "./jobs";
import { JOB_TYPES } from "../constants";
import {
canonicalPhone,
findExclusion,
identify,
isPrivateCategory,parseEmailAddress,
parseEmailDisplayName
} from "../intake/identity";
import { downloadWhatsAppMediaWithRetry,type WhatsAppMediaRef } from "../intake/whatsapp";
import { identifyStoredHtmlReplyScope,parseInboundBody,type StoredHtmlReplyScope } from "../email/inboundBody";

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
  // Serialize inbound contact resolution within its tenant before reading the
  // non-unique identity columns. Do not merge historical duplicates or grant
  // identity authority: native admission still checks ambiguity independently.
  const org = await requireTenantId();
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
    const existing = or.length > 0 ? await tx.contact.findFirst({ where: { OR: or } }) : null;
    if (existing) {
      const patch: Record<string, string> = {};
      if (input.phone && !existing.phone) patch.phone = input.phone;
      if (input.email && !existing.email) patch.email = input.email;
      if (Object.keys(patch).length === 0) return existing;
      return tx.contact.update({ where: { id: existing.id }, data: patch });
    }
    return tx.contact.create({
      data: {
        name: input.identityLabel ?? input.fromName ?? null,
        phone: input.phone || null,
        email: input.email || null,
        kind: "UNKNOWN",
      },
    });
  }, { isolationLevel: "ReadCommitted" });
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
  // An explicit provider thread remains authoritative. Otherwise bind the
  // conversation to a nonempty canonical sender (WhatsApp has email="").
  const conversationKey = input.conversationExternalId?.trim()
    ? input.conversationExternalId
    : (identity.email || identity.phone || input.from.trim()).toLowerCase();
  if (!conversationKey) throw new Error("Inbound conversation identity is missing.");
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

  // Native admission is the only procurement route. Connected business sources
  // enter the Sol/Astra case, or remain held with retained original evidence.
  // No unsupported/manual or historical channel can elect a second engine.
  if (message.channel === "EMAIL" || message.channel === "WHATSAPP") {
    const {admitNeutralCase}=await import("../procurement/caseTriage");
    const intake=await admitNeutralCase(message.id,contact?.id??null);
    if(intake?.outcome==="agent_source_held"&&message.channel==="EMAIL"){
      // This separately isolated observation is deterministic/read-only as to
      // procurement; it never creates demand, messages or commercial authority.
      await (await import("../email/unmatchedProcurementReading")).readHeldSalesMail(message.id);
    }
    return intake??{outcome:"agent_source_held"};
  }
  // Retain non-connected/manual/demo originals without classification, billing,
  // product/offer creation, or a legacy extraction job. Source provenance and
  // the existing historical records remain untouched.
  await db.message.updateMany({where:{organizationId:message.organizationId,id:message.id,enquiryId:null,bodyRetained:true,processingStatus:{in:["RECEIVED","QUEUED","PROCESSING"]}},data:{processingStatus:"NEEDS_REVIEW",classificationReason:"Source retained; no verified native connected-channel authority."}});
  return {outcome:"manual_source_parked"};
}

/** Pure retained contact-normalization compatibility; not an execution route. */
export const normalizeIdentifier = (value: string | null | undefined): string =>
  value && value.includes("@") ? (parseEmailAddress(value) || value.trim().toLowerCase()) : canonicalPhone(value);
