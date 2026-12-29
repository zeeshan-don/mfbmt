import {bindLegacyMailbox,retainLegacySingleMailbox,SINGLE_MAILBOX_SOURCE_RETRY,type LegacyMailboxProof} from "./legacySingleMailboxSource";
import { recordedAuthenticationFailure } from "../intake/reported-email-auth";
import { verifiedMailboxReceiptTime } from "./verified-receipt-time";
import { env } from "../env";
import { ingestInboundMessage, isSenderExcluded } from "../workflow/enquiry";
import { htmlToText } from "../sourcing/pages";
import { isSoleBlankInlineLogo } from "./inlineLogoDecoration";
import { getAccessToken } from "./oauth";
import { getIntegration, saveIntegration } from "../integrations/store";
import { parseJson } from "../json";
import { assertAllowedUpload } from "../storage";
import { writeAudit } from "../audit";
import { parseEmailAddress, parseEmailDisplayName } from "../intake/identity";
import { activeEmailProvider } from "./send";
import { getZohoAccessToken, syncZohoInbox, zohoMailboxProfile, type ZohoMailboxScope } from "./zoho";
import { graphClientState } from "./routing";
import { requireTenantId } from "../tenant";
import { ingestSupplierReply, type SupplierReplyInput } from "../workflow/supplierReply";
import { routeTerminalResetPacket } from "./terminalResetRouting";
import { ingestCustomerAcceptanceReply } from "../orders/customerAcceptance";
import { ingestCustomerCounterofferReply } from "../orders/customerCounteroffer";
import { withMutex } from "../concurrency/mutex";
import { downloadGraphAttachments, graphErrorDetail, graphFetch, graphInlineImageReferences, graphMailboxProfile, normalizedContentId } from "./graph";
import { enqueueJob } from "../workflow/jobs";
import { db } from "../db";
import { captureProcurementEmail } from "../procurement/emailCapture";
import { readUnmatchedProcurementMail } from "./unmatchedProcurementReading";
import { JOB_TYPES } from "../constants";
import { getMailboxAccessToken, listMailboxConnections, updateMailboxPollState, type MailboxRole, type MailboxRow } from "./mailboxes";
import { fetchPolledGmailAttachment, type GmailAttachmentPollRetry } from "./gmailAttachmentPoll";
import {trialRoute,trialRoles,pollTrial,excludeIncoming,excludeTrialSent,gmailAllowed,issuedTrialReply,supplierTrialRef,type TrialRoute,type TrialCursor,type GmailReplyPin} from "./controlledMailTrial";
import { pollSplitGmailInbox, type GmailSplitContinuation } from "./gmailSplitInbox";
import { isOwnMailboxDeliveryCheck } from "./mailboxDeliveryCheck";
import { MAILBOX_CHECK_HEADER, MAILBOX_CHECK_SUBJECT, singleMailboxCheckAddress } from "./mailboxCheckContent";

/**
 * Automatic mailbox intake.
 *
 * Two modes, both durable:
 *  - push   Gmail Pub/Sub watch / Microsoft Graph change notification
 *  - poll   scheduled sync with a persistent cursor, pagination and dedupe
 *
 * Cursors live in the integration config, so restarts and retries never re-read
 * the whole mailbox and never skip messages that arrived while the worker was
 * down. Every message is ingested through the same path as WhatsApp, which
 * enforces contact exclusions before anything is stored.
 */

type GmailPart = {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailPart[];
  headers?: Array<{ name?: string; value?: string }>;
};

export type EmailStats = {
  messagesScanned: number;
  enquiriesCreated: number;
  supplierReplies: number;
  messagesIgnored: number;
  attachmentsProcessed: number;
  attachmentsFailed: number;
};

const EMPTY_STATS: EmailStats = {
  messagesScanned: 0,
  enquiriesCreated: 0,
  supplierReplies: 0,
  messagesIgnored: 0,
  attachmentsProcessed: 0,
  attachmentsFailed: 0,
};

function addStats(previous: Partial<EmailStats> | undefined, run: Partial<EmailStats> | undefined): EmailStats {
  const total = { ...EMPTY_STATS, ...(previous ?? {}) };
  for (const key of Object.keys(EMPTY_STATS) as Array<keyof EmailStats>) {
    total[key] += run?.[key] ?? 0;
  }
  return total;
}

type EmailConfig = {
  trialCursor?:TrialCursor;
  /** Gmail incremental cursor (history id). */
  historyId?: string;
  /** Gmail watch expiry (epoch ms). */
  watchExpiration?: number;
  googleSubject?: string;
  gmailSplitContinuation?: GmailSplitContinuation | null;
  /** Graph delta cursor for the inbox folder. Stored and used exactly as Microsoft returned it. */
  deltaLink?: string;
  /** A fully handled inbox page can checkpoint the opaque next link without advancing its completed delta. */
  graphInboxContinuation?: {
    url: string;
    folder: string;
    accountEmail: string | null;
    graphUserId: string | null;
    baseDeltaLink: string | null;
    initialCutoffMs: number | null;
  } | null;
  /** Graph delta cursor for the Sent Items folder, kept separate from inbox sync. */
  sentDeltaLink?: string;
  /** Fully handled Sent Items page, bound to the mailbox, folder and opt-in. */
  graphSentContinuation?: {
    url: string;
    folder: string;
    accountEmail: string | null;
    graphUserId: string | null;
    baseDeltaLink: string | null;
    optInAt: string;
  } | null;
  sentItemsDeltaLink?: string;
  outboundDeltaLink?: string;
  /** Graph subscription id + expiry. */
  subscriptionId?: string;
  subscriptionExpiresAt?: number;
  pushStatus?: "ACTIVE" | "FAILED" | "NOT_CONFIGURED";
  pushError?: string | null;
  lastSyncAt?: string;
  lastSuccessAt?: string;
  lastAttemptedSyncAt?: string;
  lastError?: string;
  processedCount?: number;
  mode?: "push" | "poll";
  syncStatus?: "CONNECTING" | "SYNCED" | "ERROR" | "PAUSED" | "NOT_CONNECTED";
  initialSyncCompleted?: boolean;
  initialSyncDays?: number;
  autoSyncEnabled?: boolean;
  stats?: Partial<EmailStats>;
  folder?: string;
  sentFolder?: string;
  /** Opt-in: also sync the Sent Items folder for outbound RFQ capture. */
  sentItemsSyncEnabled?: boolean;
  syncSentItems?: boolean;
  captureSentItems?: boolean;
  outboundSyncEnabled?: boolean;
  /** Time the workspace opted in; Sent Items sync starts here and never imports older mail. */
  sentItemsSyncEnabledAt?: string;
  sentItemsSyncStartedAt?: string;
  sentItemsSyncOptInAt?: string;
  sentItemsOptInAt?: string;
  outboundSyncStartedAt?: string;
  sentSyncStartedAt?: string;
  /** Connected mailbox address, used to route push notifications to this tenant. */
  accountEmail?: string;
  graphUserId?: string | null;
};

function decodeBase64Url(data: string): Buffer {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function header(part: GmailPart, name: string): string | null {
  return part.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
}

type GmailAttachment = { filename: string; attachmentId?: string; data?: string; size?:number; mime:string; contentId: string | null; inlineContentId: string | null; explicitInline:boolean };
const MAX_GMAIL_ATTACHMENTS = 10;

function collectParts(
  part: GmailPart,
  acc: { plain: string; html: string; attachments: GmailAttachment[] },
) {
  const mime = part.mimeType?.toLowerCase() ?? "";
  const disposition = header(part, "Content-Disposition") ?? "";
  const contentId = normalizedContentId(header(part, "Content-ID"));
  // A named file is not a multipart plain-text alternative. Keep genuine
  // attachments separately even when Gmail supplies their bytes inline.
  if (part.filename || /^attachment(?:;|$)/i.test(disposition.trim()) ||
      (mime.startsWith("image/") && contentId) || mime === "message/rfc822") {
    const imageFormat = /^(?:png|jpeg|gif|webp|bmp|tiff)$/.test(mime.slice(6)) ? mime.slice(6) : "bin";
    const inlineContentId = mime.startsWith("image/") && !/^attachment(?:;|$)/i.test(disposition.trim()) ? contentId : null;
    acc.attachments.push({
      filename: part.filename || (inlineContentId ? "inline-image-" + (acc.attachments.length + 1) + "." + imageFormat : "attachment.bin"),
      attachmentId:part.body?.attachmentId, data:part.body?.data, size:part.body?.size, mime, contentId, inlineContentId,
      explicitInline:/^inline\s*(?:;|$)/i.test(disposition.trim()),
    });
    return;
  }
  if (mime === "text/plain" && part.body?.data) {
    acc.plain += decodeBase64Url(part.body.data).toString("utf8");
  } else if (mime === "text/html" && part.body?.data) {
    acc.html += decodeBase64Url(part.body.data).toString("utf8");
  }
  for (const child of part.parts ?? []) collectParts(child, acc);
}

function exactResetGmailBytes(encoded:string,bytes:Buffer,size?:number) {
  return bytes.length>0 && /^[A-Za-z0-9_-]+={0,2}$/.test(encoded) &&
    bytes.toString("base64url")===encoded.replace(/=+$/,"") &&
    (size===undefined||size===bytes.length);
}
function exactResetGmailMimeTree(root:GmailPart) {
  let count=0;
  function visit(part:GmailPart,depth:number):boolean {
    if(++count>100||depth>12)return false;
    const mime=part.mimeType?.toLowerCase()??"",disp=header(part,"Content-Disposition")??"",
      cid=normalizedContentId(header(part,"Content-ID")),b=part.body;
    if(part.filename||/^attachment(?:;|$)/i.test(disp.trim())||mime.startsWith("image/")&&cid||mime==="message/rfc822")return true;
    if(mime==="text/plain"||mime==="text/html"){
      if(b?.data&&!exactResetGmailBytes(b.data,decodeBase64Url(b.data),b.size))return false;
      if(!b?.data&&(b?.attachmentId||(b?.size??0)>0))return false;
    }else if(!mime.startsWith("multipart/")&&(b?.data||b?.attachmentId||(b?.size??0)>0))return false;
    return (part.parts??[]).every(p=>visit(p,depth+1));
  }
  return visit(root,0);
}

function bodyText(acc: { plain: string; html: string }): string {
  const plain = acc.plain.trim();
  if (plain.length > 0) return plain;
  return acc.html ? htmlToText(acc.html) : "";
}

export type SyncResult = {
  ok: boolean;
  processed: number;
  skipped: number;
  failed: number;
  detail: string;
  /** Per-mailbox results while split Sales/Procurement mailboxes are enabled. */
  mailboxes?: Array<{ role: string; address: string; ok: boolean; processed: number; skipped: number; failed: number; detail: string }>;
};

type MailboxContext = { role: MailboxRole; address: string; connectionId?: string;trial?:TrialRoute;receiptMid?:string;expectedGmailReply?:GmailReplyPin;verifyTrialReply?:(ref:string,thread:string)=>Promise<boolean> } | null;

const emptyResult = (detail: string, ok = false): SyncResult => ({
  ok,
  processed: 0,
  skipped: 0,
  failed: 0,
  detail,
});

/**
 * Pulls new messages from the connected mailbox. Only the connected mailbox is
 * read; there is no access to other accounts or personal folders beyond the
 * granted scope.
 */
export async function syncEmailIntake(
  options: { trigger?: "poll" | "push" | "manual" | "initial" } = {},
): Promise<SyncResult> {
  // A sync for one company must never block another company's mailbox.
  const ownerTenant = await requireTenantId(); const lockKey = `email-sync:${ownerTenant}`;
  const lock = await withMutex(lockKey, async () => {
    const splitMailboxes = await listMailboxConnections();
    const route=trialRoute(ownerTenant);
    if(route&&(splitMailboxes.some(m=>m.organizationId!==ownerTenant)||!trialRoles(route,splitMailboxes)))return emptyResult("Trial roles do not match. No mailbox was polled.");
    if(route?.mode==="stage"&&splitMailboxes.some(m=>m.status!=="CONNECTED"))return emptyResult("Both trial roles must be connected. No mailbox was polled.");
    if (splitMailboxes.length > 0) {
      return syncSplitMailboxes(splitMailboxes, options.trigger ?? "poll");
    }
    const provider = await activeEmailProvider();
    if (provider === "none") return emptyResult("No mailbox is connected.");

    const integrationKey =
      provider === "gmail" ? "GMAIL" : provider === "microsoft365" ? "MICROSOFT365" : "ZOHO_MAIL";
    const integration = await getIntegration(integrationKey);
    const config = parseJson<EmailConfig>(integration?.configJson ?? "{}", {});
    const token =
      provider === "gmail"
        ? await getAccessToken("gmail")
        : provider === "microsoft365"
          ? await getAccessToken("microsoft")
          : await getZohoAccessToken();
    if (!token) {
      await saveIntegration({
        key: integrationKey,
        status: "NEEDS_ATTENTION",
        lastError: "Mailbox authorisation expired. Reconnect the mailbox in Settings.",
      });
      return emptyResult("Mailbox authorisation expired. Reconnect the mailbox in Settings.");
    }

    const trigger = options.trigger ?? "poll";
    const result =
      provider === "gmail"
        ? await syncGmail(token, config, trigger)
        : provider === "microsoft365"
          ? await syncGraph(token, config, trigger)
          : await syncZoho(token, config, trigger);

    const now = new Date().toISOString();
    const stats = result.stats ? addStats(config.stats, result.stats) : (config.stats ?? EMPTY_STATS);
    await saveIntegration({
      key: integrationKey,
      status: result.ok || (integrationKey!=="ZOHO_MAIL"&&result.detail.includes(SINGLE_MAILBOX_SOURCE_RETRY)) ? "CONNECTED" : "NEEDS_ATTENTION",
      lastError: result.ok ? null : result.detail,
      markSuccess: result.ok,
      accountLabel: result.nextConfig.accountEmail ?? undefined,
      config: {
        ...result.nextConfig,
        stats,
        lastSyncAt: now,
        lastAttemptedSyncAt: now,
        lastSuccessAt: result.ok ? now : config.lastSuccessAt ?? null,
        processedCount: result.processed,
        mode: trigger === "push" ? "push" : "poll",
        syncStatus: result.ok
          ? (result.initialCompleted ?? config.initialSyncCompleted ? "SYNCED" : "CONNECTING")
          : "ERROR",
        initialSyncCompleted: result.initialCompleted ?? config.initialSyncCompleted ?? false,
        lastError: result.ok ? null : result.detail,
      },
    });

    if (!result.ok) {
      await writeAudit({
        action: "email.sync_failed",
        entityType: "Integration",
        entityId: integrationKey,
        actorLabel: "system",
        meta: { detail: result.detail },
      });
    }
    return {
      ok: result.ok,
      processed: result.processed,
      skipped: result.skipped,
      failed: result.failed,
      detail: result.detail,
    };
  });

  if (!lock.acquired) {
    return emptyResult("Email sync already in progress.");
  }
  return lock.value as SyncResult;
}

async function syncOneSplitMailbox(row: MailboxRow, trigger: "poll" | "push" | "manual" | "initial"): Promise<SyncResult> {
  const role = row.role as MailboxRole;
  const trial=trialRoute(row.organizationId);const context: MailboxContext = { role, address: row.address, connectionId: row.id,...(trial?{trial}:{}) };
  const config = parseJson<EmailConfig>(row.configJson ?? "{}", {});
  if(trial?.mode==="stage"&&trial.exactIdTrial&&!(await import("./exactTrialReceipts")).trialLaneReceipts(trial,row,config.trialCursor).length)return emptyResult("No exact receipt authorized for this role; its credential was not accessed.",true);
  const provider = row.provider === "GMAIL" ? "gmail" : row.provider === "ZOHO_MAIL" ? "zoho" : "microsoft365";
  const token = await getMailboxAccessToken(row);
  if (!token) {
    const saved = await updateMailboxPollState({
      row,
      status: "NEEDS_ATTENTION",
      config: { ...config, lastAttemptedSyncAt: new Date().toISOString(), syncStatus: "ERROR", lastError: "Mailbox authorisation expired. Reconnect this mailbox in Settings." },
      lastError: "Mailbox authorisation expired. Reconnect this mailbox in Settings.",
    });
    return emptyResult(saved
      ? `${role} mailbox authorisation expired. Reconnect it in Settings.`
      : `${role} mailbox changed during sync. Its latest settings were kept.`);
  }
  let scoped:InternalSyncResult|undefined;
  if(trial?.mode==="stage"){
    const issued=async(ref:string,conversation:string)=>{const sent=await db.sourcingMessage.findMany({where:{organizationId:row.organizationId,kind:{in:["RFQ_INITIAL","NEGOTIATION","CLARIFICATION","RFQ_AMENDMENT"]},status:"SENT",mailboxRole:"PROCUREMENT",senderAddress:trial.procurement,recipient:trial.supplier,providerThreadId:conversation,providerMessageId:{not:null},subject:{contains:ref},sentAt:{gte:new Date(trial.since),lte:new Date(trial.until)}},select:{enquiryId:true,subject:true,providerMessageId:true},take:21});return issuedTrialReply(trial,ref,sent);};
    const scan=await pollTrial(trial,row,token,config.trialCursor,(id,receiptMid,expectedGmailReply)=>gmailMessage(token,id,{...context,receiptMid,expectedGmailReply,verifyTrialReply:issued}),m=>graphIngest(token,m,context),GRAPH_SELECT,issued);
    scoped={ok:true,processed:scan.processed,skipped:scan.skipped,failed:0,detail:"Dedicated trial route only",initialCompleted:true,nextConfig:{trialCursor:scan.cursor}};
  }
  const result = scoped??(
    provider === "gmail"
      ? await syncGmail(token, config, trigger, context)
      : provider === "microsoft365"
        ? await syncGraph(token, config, trigger, context, row)
        : await syncZoho(token, config, trigger, {connectionId:row.id,role,address:row.address}));
  const now = new Date().toISOString();
  const stats = result.stats ? addStats(config.stats, result.stats) : (config.stats ?? EMPTY_STATS);
  const saved = await updateMailboxPollState({
    row,
    status: result.ok || (row.status==="CONNECTED" && (
      (row.role==="SALES" && result.detail.includes("HISTORICAL_BUYER_SOURCE_RETRY")) ||
      (row.role==="PROCUREMENT" && result.detail.includes("ORIGINAL_SUPPLIER_SOURCE_RETRY")) ||
      result.detail.includes("TERMINAL_RESET_SOURCE_RETRY")
    )) ? "CONNECTED" : "NEEDS_ATTENTION",
    config: {
      ...result.nextConfig,
      stats,
      accountEmail: result.nextConfig.accountEmail ?? row.address,
      lastSyncAt: now,
      lastAttemptedSyncAt: now,
      lastSuccessAt: result.ok ? now : (config.lastSuccessAt ?? null),
      processedCount: result.processed,
      mode: trigger === "push" ? "push" : "poll",
      syncStatus: result.ok ? "SYNCED" : "ERROR",
      initialSyncCompleted: result.initialCompleted ?? config.initialSyncCompleted ?? false,
      lastError: result.ok ? null : result.detail,
    },
    lastError: result.ok ? null : result.detail,
    markSuccess: result.ok,
  });
  if (!saved) {
    return {
      ok: false,
      processed: result.processed,
      skipped: result.skipped,
      failed: result.failed,
      detail: `${role} mailbox changed during sync. Its latest settings were kept.`,
    };
  }
  if (!result.ok) {
    await writeAudit({
      action: "email.sync_failed",
      entityType: "MailboxConnection",
      entityId: `${role}:${row.address}`,
      actorLabel: "system",
      meta: { role, address: row.address, detail: result.detail },
    });
  }
  return {
    ok: result.ok,
    processed: result.processed,
    skipped: result.skipped,
    failed: result.failed,
    detail: result.detail,
  };
}

async function syncSplitMailboxes(mailboxes: MailboxRow[], trigger: "poll" | "push" | "manual" | "initial"): Promise<SyncResult> {
  // Each mailbox has its own cursor and credentials. A failed poll updates only
  // that mailbox's state (keeping its last good cursor) and the other continues.
  // Keep split routing even when every role is disconnected. Do not request
  // tokens or update status for a role that the owner explicitly disabled.
  const pollable = mailboxes.filter(({ status }) => status === "CONNECTED" || status === "NEEDS_ATTENTION");
  if (pollable.length === 0) {
    return { ...emptyResult("No split mailbox is enabled for syncing."), mailboxes: [] };
  }
  const results: SyncResult["mailboxes"] = [];
  for (const row of pollable) {
    try {
      const outcome = await syncOneSplitMailbox(row, trigger);
      results.push({ role: row.role, address: row.address, ok: outcome.ok, processed: outcome.processed, skipped: outcome.skipped, failed: outcome.failed, detail: outcome.detail });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Mailbox poll failed.";
      await writeAudit({
        action: "email.sync_failed",
        entityType: "MailboxConnection",
        entityId: `${row.role}:${row.address}`,
        actorLabel: "system",
        meta: { role: row.role, address: row.address, detail },
      }).catch(() => undefined);
      results.push({ role: row.role, address: row.address, ok: false, processed: 0, skipped: 0, failed: 1, detail });
    }
  }
  const ok = results.every((entry) => entry.ok);
  return {
    ok,
    processed: results.reduce((sum, entry) => sum + entry.processed, 0),
    skipped: results.reduce((sum, entry) => sum + entry.skipped, 0),
    failed: results.reduce((sum, entry) => sum + entry.failed, 0),
    detail: results.map((entry) => `${entry.role} (${entry.address}): ${entry.ok ? "ok" : "failed"} — ${entry.detail}`).join(" | "),
    mailboxes: results,
  };
}

type InternalSyncResult = SyncResult & {
  nextConfig: Partial<EmailConfig>;
  stats?: Partial<EmailStats>;
  initialCompleted?: boolean;
};

async function ingestAttachmentSet(
  attachments: Array<{ filename: string; buffer: Buffer }>,
  failures: string[],
): Promise<Array<{ filename: string; buffer: Buffer }>> {
  const accepted: Array<{ filename: string; buffer: Buffer }> = [];
  for (const attachment of attachments) {
    const check = assertAllowedUpload(attachment.buffer, attachment.filename);
    if (!check.ok) {
      failures.push(`${attachment.filename}: ${check.error}`);
      continue;
    }
    accepted.push({ filename: check.filename, buffer: attachment.buffer });
  }
  return accepted;
}

// ---------------------------------------------------------------------------
// Gmail
// ---------------------------------------------------------------------------

async function gmailMessage(
  token: string,
  id: string,
  mailboxContext: MailboxContext = null,
  attachmentRetry?: GmailAttachmentPollRetry,
  legacyProof?:LegacyMailboxProof|null,
): Promise<{ ok: true; ingested: boolean } | { ok: false; error: string }> {
  const excluded=mailboxContext?.trial;
  if(excluded?.mode==="exclude"&&excluded.exactIdTrial){
    // Identify a test message without fetching its content. On metadata errors, do not fall through.
    const u=new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages/"+encodeURIComponent(id));u.searchParams.set("format","metadata");for(const k of ["From","To","Subject","Message-ID"])u.searchParams.append("metadataHeaders",k);
    const res=await fetch(u,{headers:{Authorization:"Bearer "+token},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(8000)});
    if(!res.ok)return {ok:false,error:"Protected Gmail envelope lookup failed; message not read."};
    const m=await res.json();if(m.id!==id||!Array.isArray(m.payload?.headers))return {ok:false,error:"Invalid protected Gmail envelope; message not read."};
    if(excludeIncoming(excluded,mailboxContext!.role,singleMailboxCheckAddress(header(m.payload,"From")),singleMailboxCheckAddress(header(m.payload,"To")),header(m.payload,"Subject")??undefined,header(m.payload,"Message-ID")??undefined))return {ok:true,ingested:false};
  }
  const fetchMessage = async () => fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`, {
    ...(mailboxContext?.trial?{redirect:"error" as const}:{}),headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  let response = await fetchMessage();
  // Transient 403 (rate/quota) or 429: retry with backoff, honouring Retry-After.
  for (let attempt = 0; attempt < 3 && !response.ok && (response.status === 403 || response.status === 429); attempt++) {
    let waitMs = 1000 * Math.pow(2, attempt);
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) {
        waitMs = Math.min(seconds * 1000, 15_000);
      } else {
        const date = Date.parse(retryAfter);
        if (!Number.isNaN(date)) waitMs = Math.min(Math.max(0, date - Date.now()), 15_000);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    response = await fetchMessage();
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    let detail = body.trim();
    try {
      const json = JSON.parse(detail) as { error?: { code?: number; status?: string; message?: string; errors?: Array<{ message?: string; reason?: string }> } };
      // Account-verified split polling can encounter a history/list entry whose
      // exact message has subsequently been deleted. Only a structured provider
      // NOT_FOUND for this individual GET is terminal; page, identity, auth,
      // transient and malformed failures still retain the checkpoint.
      if (response.status === 404 && json.error?.code === 404 &&
          (json.error.status === "NOT_FOUND" || json.error.errors?.some(e => e.reason === "notFound")) &&
          mailboxContext?.connectionId && !mailboxContext.trial) {
        const organizationId = await requireTenantId();
        const { createHash } = await import("node:crypto");
        const evidence = createHash("sha256").update(JSON.stringify([mailboxContext.connectionId, mailboxContext.address.trim().toLowerCase(), id])).digest("hex");
        const where = { organizationId, action: "email.gmail_message_unavailable", entityType: "MailboxConnection", entityId: evidence };
        // The surrounding tenant mailbox poll is serialized. Commit evidence
        // before acknowledging this missing ID; if the audit cannot be written,
        // the failure is retained and the same exact ID is retried.
        try {
          if (!await db.auditLog.findFirst({ where, select: { id: true } })) {
            await db.auditLog.create({ data: { ...where, actorLabel: "system", metaJson: JSON.stringify({ connectionId: mailboxContext.connectionId, role: mailboxContext.role, provider: "GMAIL", nativeMessageId: id, httpStatus: 404, code: "NOT_FOUND" }) } });
          }
          return { ok: true, ingested: false };
        } catch {
          return { ok: false, error: "Gmail message unavailable; durable diagnostic could not be saved." };
        }
      }
      detail =
        json?.error?.message ||
        json?.error?.errors?.[0]?.message ||
        (json?.error?.errors?.[0]?.reason ? `reason: ${json.error.errors[0].reason}` : "") ||
        detail;
    } catch {
      // keep raw body
    }
    return {
      ok: false,
      error: `Gmail message fetch failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 300)}` : ""}.`,
    };
  }

  const message = (await response.json()) as {
    id: string;
    threadId?: string;
    internalDate?: string;
    labelIds?: string[];
    payload?: GmailPart;
  };
  if(mailboxContext?.trial?.mode==="stage"){
    const trial=mailboxContext.trial,role=mailboxContext.role;
    if(Date.parse(trial.until)<=Date.now()||!gmailAllowed(trial,message,id,mailboxContext.receiptMid,role,mailboxContext.expectedGmailReply))return {ok:true,ingested:false};
    // Procurement Gmail is exact-only. Recheck the metadata-pinned native thread
    // AND subject, plus the actual scoped issued outreach row, on the full fetch
    // before attachments, body parsing or business routing. Never infer a thread.
    if(role==="PROCUREMENT"){
      const expected=mailboxContext.expectedGmailReply,thread=message.threadId,ref=supplierTrialRef(header(message.payload??{},"Subject")??undefined);
      if(!expected||!thread||thread!==expected.threadId||!ref||!mailboxContext.verifyTrialReply||
         !await mailboxContext.verifyTrialReply(ref,thread))return {ok:true,ingested:false};
    }
  }
  if(mailboxContext?.trial?.mode==="exclude"&&excludeIncoming(mailboxContext.trial,mailboxContext.role,singleMailboxCheckAddress(header(message.payload??{},"From")),singleMailboxCheckAddress(header(message.payload??{},"To")),header(message.payload??{},"Subject")??undefined,header(message.payload??{},"Message-ID")??undefined))return {ok:true,ingested:false};
  if ((mailboxContext||legacyProof) && message.labelIds?.some((label) => ["DRAFT", "SENT", "SPAM", "TRASH"].includes(label))) {
    return { ok: true, ingested: false };
  }
  const payload = message.payload ?? {};
  const rawFrom = header(payload, "From") ?? "";
  const from = parseEmailAddress(rawFrom);
  if (!from) return { ok: false, error: "Message has no usable sender address." };

  const subject = header(payload, "Subject") ?? "";
  const messageId = header(payload, "Message-ID") ?? `gmail-${message.id}`;
  const inReplyTo = header(payload, "In-Reply-To");
  const references = header(payload, "References");
  const acc = { plain: "", html: "", attachments: [] as GmailAttachment[] };
  collectParts(payload, acc);
  if (mailboxContext && subject === MAILBOX_CHECK_SUBJECT && await isOwnMailboxDeliveryCheck({
    mailbox: mailboxContext, provider: "gmail", from: singleMailboxCheckAddress(rawFrom),
    to: singleMailboxCheckAddress(header(payload, "To")), subject, body: acc.plain,
    checkId: header(payload, MAILBOX_CHECK_HEADER),
    hasOtherContent: payload.mimeType?.toLowerCase() !== "text/plain" || Boolean(acc.html || acc.attachments.length || header(payload, "Cc") || header(payload, "Bcc")),
  })) return { ok: true, ingested: false };

  const attachmentFailures: string[] = [];
  const attachments: Array<{ filename: string; buffer: Buffer }> = [];
  const authoredInline = graphInlineImageReferences(acc.html);
  const allInline = graphInlineImageReferences(acc.html,{includeQuoted:true});
  const currentIds=new Set(authoredInline.contentIds), allIds=new Set(allInline.contentIds);
  if(authoredInline.limited||authoredInline.malformed) attachmentFailures.push("Not every current inline image reference in the email could be checked.");
  const proofComplete=!authoredInline.limited&&!authoredInline.malformed&&!allInline.limited&&!allInline.malformed;
  const onlyQuoted=(part:GmailAttachment)=>Boolean(proofComplete&&part.inlineContentId&&
    allIds.has(part.inlineContentId)&&!currentIds.has(part.inlineContentId));
  const retained=acc.attachments.filter(part=>!(part.explicitInline&&onlyQuoted(part)));
  if(retained.some(onlyQuoted)) attachmentFailures.push("An image appears only in quoted text but its attachment role is unclear.");
  if(!proofComplete && retained.some(part=>part.inlineContentId && !currentIds.has(part.inlineContentId)))
    attachmentFailures.push("The email's inline images could not be fully assigned to current or quoted content.");
  // Count MIME parts, not HTML references. A current image can appear twice in
  // the body; two different parts claiming that reference cannot prove its source.
  const candidatesById=new Map<string,number>();
  for(const part of retained) {
    if(part.contentId && currentIds.has(part.contentId))
      candidatesById.set(part.contentId,(candidatesById.get(part.contentId)??0)+1);
  }
  const authoredInlineAttachmentAmbiguous=[...candidatesById.values()].some(count=>count>1);
  if(authoredInlineAttachmentAmbiguous) attachmentFailures.push("Multiple Gmail attachments claim one current inline image.");
  const presentIds=new Set(retained.map(part=>part.inlineContentId));
  if(authoredInline.contentIds.some(id=>!presentIds.has(id))) attachmentFailures.push("A current inline image referenced by the email was not supplied.");
  if(retained.length>MAX_GMAIL_ATTACHMENTS) attachmentFailures.push("The email has more attachments than can be read safely in one intake.");
  let exactRawGmailBytes=true;
  for (const attachment of retained.slice(0, MAX_GMAIL_ATTACHMENTS)) {
    if(attachment.data){
      const buffer=decodeBase64Url(attachment.data);
      exactRawGmailBytes&&=exactResetGmailBytes(attachment.data,buffer,attachment.size);
      attachments.push({filename:attachment.filename,buffer});
      continue;
    }
    if(!attachment.attachmentId){
      attachmentFailures.push("The mail provider did not supply one of the retained attachments.");
      continue;
    }
    const retryThisGet = attachmentRetry && mailboxContext && message.id === id &&
      /^[A-Za-z0-9_-]+={0,2}$/.test(attachment.attachmentId) && attachment.attachmentId.length<=4096;
    const att = retryThisGet
      ? await fetchPolledGmailAttachment({messageId:id, attachmentId:attachment.attachmentId, token, retry:attachmentRetry})
      : await fetch(
          "https://gmail.googleapis.com/gmail/v1/users/me/messages/"+encodeURIComponent(message.id)+"/attachments/"+encodeURIComponent(attachment.attachmentId),
          { headers: { Authorization: "Bearer "+token }, cache: "no-store" },
        );
    if (!att.ok) {
      attachmentFailures.push(`${attachment.filename}: download failed (HTTP ${att.status}).`);
      continue;
    }
    const payloadJson = (await att.json()) as { data?: string; size?: number };
    if (!payloadJson.data) {
      attachmentFailures.push(`${attachment.filename}: Gmail returned no content.`);
      continue;
    }
    const buffer=decodeBase64Url(payloadJson.data);
    exactRawGmailBytes&&=exactResetGmailBytes(payloadJson.data,buffer,attachment.size)&&
      (payloadJson.size===undefined||payloadJson.size===buffer.length);
    attachments.push({ filename: attachment.filename, buffer });
  }

  // Observe complete transport before normal supported-format filtering.
  const rawResetComplete=exactRawGmailBytes&&attachmentFailures.length===0&&attachments.length===retained.length&&exactResetGmailMimeTree(payload);
  const accepted = await ingestAttachmentSet(attachments, attachmentFailures);
  const plainBody = bodyText(acc);
  const providerReceivedAt = verifiedMailboxReceiptTime("GMAIL", message.internalDate);
  const nativeDate = message.internalDate ? new Date(Number(message.internalDate)) : null;
  const receivedAt = nativeDate && Number.isFinite(nativeDate.getTime()) ? nativeDate : new Date();

  if(!mailboxContext){
    if(message.id!==id)return {ok:false,error:SINGLE_MAILBOX_SOURCE_RETRY};
    try{const held=await retainLegacySingleMailbox(legacyProof??null,{nativeId:message.id,externalId:messageId,thread:message.threadId,internetId:header(payload,"Message-ID"),inReplyTo,references,from,fromName:parseEmailDisplayName(rawFrom),subject,body:plainBody,html:acc.html||null,receivedAt,providerReceivedAt:providerReceivedAt??null,attachments:accepted,incomplete:attachmentFailures.length>0,authFailed:Object.keys(recordedAuthenticationFailure(payload.headers)).length>0});return {ok:true,ingested:held.ingested};}
    catch{return {ok:false,error:SINGLE_MAILBOX_SOURCE_RETRY};}
  }

  // A reply from a known supplier is routed to the RFQ ingestion path first. If
  // it is not a supplier email, normal customer intake continues unchanged.
  const supplierPacket: SupplierReplyInput = {
    provider: "GMAIL",
    loadOriginalMime:mailboxContext?.role==="PROCUREMENT"&&message.id===id?async()=>(await import("../procurement/ordinaryMail")).fetchOriginalMime("GMAIL",message.id,token):undefined,
    loadSentOriginalMime:mailboxContext?.role==="PROCUREMENT"&&message.id===id?async(parent:string)=>(await import("../procurement/ordinaryMail")).fetchOriginalMime("GMAIL",parent,token):undefined,
    nativeConnectionId:mailboxContext?.connectionId,providerAuthFailed:Object.keys(recordedAuthenticationFailure(payload.headers)).length>0,
    providerNativeReplyId: message.id,
    externalMessageId: messageId,
    providerThreadId: message.threadId ?? null,
    internetMessageId: messageId,
    inReplyTo,
    references,
    from,
    fromName: parseEmailDisplayName(rawFrom),
    subject,
    body: plainBody,
    bodyHtml: acc.html ? acc.html.slice(0, 2 * 1024 * 1024) : null,
    receivedAt, providerReceivedAt,
    sourcePacketComplete: attachmentFailures.length===0 && (acc.html?.length??0)<2*1024*1024 && plainBody.length<2*1024*1024,
    attachments: accepted,
    attachmentFetchIncomplete: attachmentFailures.length > 0,
    mailboxRole: mailboxContext?.role ?? null,
    mailboxAddress: mailboxContext?.address ?? null,
  };
  const reset = await routeTerminalResetPacket(supplierPacket,{
    body: acc.plain.trim(), toAddress: singleMailboxCheckAddress(header(payload,"To")),
    internetMessageId: header(payload,"Message-ID"),
    rawAttachments:attachments,
    rawComplete:message.id===id&&proofComplete&&!authoredInlineAttachmentAmbiguous&&rawResetComplete&&
      (acc.html?.length??0)<2*1024*1024&&acc.plain.length<2*1024*1024&&plainBody.length<2*1024*1024,
    complete: message.id===id && proofComplete && !authoredInlineAttachmentAmbiguous &&
      attachmentFailures.length===0 && (acc.html?.length??0)<2*1024*1024 &&
      acc.plain.length<2*1024*1024 && plainBody.length<2*1024*1024,
  });
  if(reset === "retry") return {ok:false,error:"TERMINAL_RESET_SOURCE_RETRY"};
  if(reset !== "none") return {ok:true,ingested:reset === "retained"};
  if(mailboxContext?.role==="SALES"&&!mailboxContext.trial){
    const clarification=await(await import("../procurement/nativeBuyerClarificationReply")).captureNativeBuyerClarificationReply({
      ...supplierPacket,to:singleMailboxCheckAddress(header(payload,"To")),rawPlainBody:acc.plain.trim(),
      providerNativeReplyId:message.id===id?message.id:undefined,
      sourcePacketComplete:message.id===id&&proofComplete&&!authoredInlineAttachmentAmbiguous&&attachmentFailures.length===0&&acc.plain.length<20_000&&!acc.html&&header(payload,"Message-ID")===messageId,
      loadOriginalMime:message.id===id?async()=>(await import("../procurement/ordinaryMail")).fetchOriginalMime("GMAIL",message.id,token):undefined,
    });
    if(clarification)return {ok:true,ingested:!clarification.duplicate};
  }
  const supplierReply = await ingestSupplierReply(supplierPacket);
  if (supplierReply.handled) {
    if (supplierReply.enqueueFailed) {
      return { ok: false, error: supplierReply.originalTransferRetry?"ORIGINAL_SUPPLIER_SOURCE_RETRY":"Supplier reply could not be completely retained or its follow-up queued." };
    }
    if(supplierReply.unassignedOriginal&&mailboxContext?.role==="PROCUREMENT"&&!mailboxContext.trial&&message.id===id){
      await readUnmatchedProcurementMail({provider:"GMAIL",connectionId:mailboxContext.connectionId,address:mailboxContext.address,nativeId:message.id,from,subject,body:plainBody,attachments:accepted,partial:attachmentFailures.length>0});
    }
    if (attachmentFailures.length > 0) {
      await writeAudit({
        action: "email.attachment_failed",
        entityType: "SupplierEmailReply",
        entityId: supplierReply.replyId ?? null,
        actorLabel: "system",
        meta: { failures: attachmentFailures },
      });
    }
    return { ok: true, ingested: !supplierReply.duplicate };
  }

  // Customer counteroffer requests are handled before acceptance reviews so a
  // revised quotation can be issued without creating a purchase order.
  const counteroffer = await ingestCustomerCounterofferReply({
    nativeConnectionId:mailboxContext?.connectionId,providerNativeReplyId:message.id,providerAuthFailed:Object.keys(recordedAuthenticationFailure(payload.headers)).length>0,providerReceivedAt,sourcePacketComplete:attachmentFailures.length===0&&(acc.html?.length??0)<2*1024*1024&&plainBody.length<2*1024*1024,
    provider: "GMAIL",
    externalMessageId: messageId,
    providerThreadId: message.threadId ?? null,
    internetMessageId: messageId,
    inReplyTo,
    references,
    from,
    fromName: parseEmailDisplayName(rawFrom),
    subject,
    body: plainBody,
    bodyHtml: acc.html ? acc.html.slice(0, 2 * 1024 * 1024) : null,
    receivedAt,
    attachments: accepted,
    mailboxRole: mailboxContext?.role ?? null,
    mailboxAddress: mailboxContext?.address ?? null,
  } as any);
  if (counteroffer.handled) {
    return {
      ok: true,
      ingested: !counteroffer.duplicate,
    };
  }

  // A customer reply carrying a strong quotation reference is an acceptance,
  // not a new enquiry. It is stored for owner review; no order is created here.
  const acceptance = await ingestCustomerAcceptanceReply({
    nativeConnectionId:mailboxContext?.connectionId,providerNativeReplyId:message.id===id?message.id:undefined,rawPlainBody:acc.plain,
    providerAuthFailed:Object.keys(recordedAuthenticationFailure(payload.headers)).length>0,loadOriginalMime:mailboxContext?.role==="SALES"&&message.id===id?async()=>(await import("../procurement/ordinaryMail")).fetchOriginalMime("GMAIL",message.id,token):undefined,
    provider: "GMAIL",
    externalMessageId: messageId,
    providerThreadId: message.threadId ?? null,
    internetMessageId: messageId,
    inReplyTo,
    references,
    from,
    fromName: parseEmailDisplayName(rawFrom),
    subject,
    body: plainBody,
    bodyHtml: acc.html ? acc.html.slice(0, 2 * 1024 * 1024) : null,
    receivedAt, providerReceivedAt,
    sourcePacketComplete: attachmentFailures.length === 0 && (acc.html?.length ?? 0) < 2 * 1024 * 1024 && plainBody.length < 2 * 1024 * 1024 && acc.plain.length < 2 * 1024 * 1024,
    attachments: accepted,
    mailboxRole: mailboxContext?.role ?? null,
    mailboxAddress: mailboxContext?.address ?? null,
  } as any).catch((error:unknown)=>{if(error instanceof Error&&error.message==="HISTORICAL_BUYER_SOURCE_RETRY")return null;throw error;});
  if(!acceptance)return {ok:false,error:"HISTORICAL_BUYER_SOURCE_RETRY"};
  if (acceptance.handled) {
    if (attachmentFailures.length > 0) {
      await writeAudit({
        action: "email.attachment_failed",
        entityType: "CustomerAcceptanceReview",
        entityId: acceptance.reviewId,
        actorLabel: "system",
        meta: { failures: attachmentFailures },
      });
    }
    return { ok: true, ingested: !acceptance.duplicate };
  }

  if (mailboxContext?.role === "PROCUREMENT") {
    // Reading is separately scoped, local-only and never changes commercial routing.
    // Retain the original unmatched/wrong-inbox quarantine even if read permission exists.
    if(!mailboxContext.trial&&message.id===id){
      await readUnmatchedProcurementMail({provider:"GMAIL",connectionId:mailboxContext.connectionId,address:mailboxContext.address,nativeId:message.id,from,subject,body:plainBody,attachments:accepted,partial:attachmentFailures.length>0});
    }
    await writeAudit({
      action: "email.wrong_inbox_quarantined",
      entityType: "MailboxConnection",
      entityId: `PROCUREMENT:${mailboxContext.address}`,
      actorLabel: "system",
      meta: { from, subject, externalMessageId: messageId },
    }).catch(() => undefined);
    return { ok: true, ingested: false };
  }


  // Only the Sales enquiry intake suppresses a proved decorative inline
  // logo. Supplier/reply paths above keep their original evidence, and any
  // ambiguity, real attachment or current prose keeps normal intake intact.
  const onlyInline = retained[0];
  const omitDecorativeLogo = proofComplete && attachmentFailures.length===0 &&
    retained.length===1 && currentIds.size===1 && allIds.size===1 && accepted.length===1 &&
    onlyInline.inlineContentId!==null && currentIds.has(onlyInline.inlineContentId) &&
    await isSoleBlankInlineLogo(acc.plain,acc.html,{
      ...accepted[0],inlineContentId:onlyInline.inlineContentId,explicitInline:onlyInline.explicitInline,
    });
  const gmailHeaders: Record<string, string> = recordedAuthenticationFailure(payload.headers);
  for (const name of ["List-Unsubscribe", "List-Unsubscribe-Post", "Auto-Submitted", "Precedence", "X-Mailer", "X-Campaign", "X-Mailgun-Sid"]) {
    const value = header(payload, name);
    if (value) gmailHeaders[name] = value;
  }

  // Scope recovery to ordinary standalone current Sales mail with a complete
  // explicit Gmail attachment manifest. Only transient provider downloads may
  // have been missing; unsafe formats, inline ambiguity, HTML, or changed
  // message identity are never re-admitted by this receipt.
  const transfer = mailboxContext?.role==="SALES" && mailboxContext.connectionId && !mailboxContext.trial &&
    message.id===id && message.threadId && nativeDate && Number.isFinite(nativeDate.getTime()) &&
    header(payload,"Message-ID")===messageId && singleMailboxCheckAddress(header(payload,"To"))===mailboxContext.address.toLowerCase() &&
    !inReplyTo && !references && !acc.html && acc.plain.length<=20_000 && !omitDecorativeLogo &&
    !Object.keys(gmailHeaders).length && proofComplete && !authoredInlineAttachmentAmbiguous &&
    retained.length>0 && retained.length<=MAX_GMAIL_ATTACHMENTS && retained.every(a=>a.attachmentId&&!a.data&&!a.contentId&&!a.inlineContentId&&!a.explicitInline) &&
    attachmentFailures.every(x=>/download failed \(HTTP (?:408|429|5[0-9]{2})\)\.$/.test(x)) &&
    accepted.every(f=>retained.some(a=>a.filename===f.filename&&a.size===f.buffer.length))
      ? await (await import("./gmailPartialTransfer")).verifiedGmailTransfer({connectionId:mailboxContext.connectionId,address:mailboxContext.address,
        nativeId:message.id,threadId:message.threadId,envelope:[rawFrom,header(payload,"To"),subject,messageId,acc.plain.trim(),nativeDate.toISOString()],
        parts:retained.map(a=>({id:a.attachmentId,name:a.filename,size:a.size,mime:a.mime}))})
      : undefined;
  // Only retain provider provenance here. The raw MIME/DKIM proof is deferred
  // until Sol classifies this exact current message as genuine native demand.
  const nativeBuyerObservation=mailboxContext?.role==="SALES"&&mailboxContext.connectionId&&!mailboxContext.trial&&message.id===id&&providerReceivedAt&&header(payload,"Message-ID")===messageId&&proofComplete&&!omitDecorativeLogo&&!authoredInlineAttachmentAmbiguous&&!attachmentFailures.length&&retained.length===accepted.length&&retained.every(a=>!a.contentId&&!a.inlineContentId&&!a.explicitInline)
    ? await(await import("../procurement/nativeBuyerRecipient")).observeNativeBuyerProvider({connectionId:mailboxContext.connectionId,provider:"GMAIL",address:mailboxContext.address,nativeId:message.id,threadId:message.threadId,internetId:messageId,providerAt:providerReceivedAt,from,to:singleMailboxCheckAddress(header(payload,"To")),subject,plain:acc.plain.trim(),html:acc.html||null,attachments:accepted,complete:true,negativeAuth:Object.keys(recordedAuthenticationFailure(payload.headers)).length>0,inReplyTo,references}).catch(()=>undefined):undefined;
  const result = await ingestInboundMessage({
    channel: "EMAIL",
    gmailSalesTransfer:transfer,
    nativeBuyerObservation,
    nativeSalesOrigin: mailboxContext?.role==="SALES" && mailboxContext.connectionId ? {connectionId:mailboxContext.connectionId,address:mailboxContext.address,provider:"GMAIL"} : undefined,
    externalMessageId: messageId,
    from,
    fromName: parseEmailDisplayName(rawFrom),
    // Retain only the actual single provider recipient, never infer it from the mailbox.
    to: singleMailboxCheckAddress(header(payload, "To")),
    subject,
    // Only genuine MIME text/plain is an alternate. An HTML-only message
    // must be normalized by the same parser that proves its authored scope.
    body: acc.plain.trim(),
    bodyHtml: acc.html || null,
    receivedAt,
    conversationExternalId: message.threadId ?? null,
    attachments: omitDecorativeLogo ? [] : accepted,
    attachmentFetchIncomplete: attachmentFailures.length>0,
    authoredInlineAttachmentAmbiguous,
    headers: gmailHeaders,
  });

  if (attachmentFailures.length > 0) {
    await writeAudit({
      action: "email.attachment_failed",
      entityType: "Message",
      entityId: result.messageId,
      actorLabel: "system",
      meta: { failures: attachmentFailures },
    });
  }
  return { ok: true, ingested: !result.duplicate };
}

async function syncGmail(token: string, config: EmailConfig, trigger: string, mailboxContext: MailboxContext = null): Promise<InternalSyncResult> {
  // Split Gmail roles use a durable, account-bound cursor. Scheduled polling
  // is sufficient; never create or replace a legacy Gmail Pub/Sub watch.
  if (mailboxContext) {
    // The ingest callback only runs after the split poll has checked the
    // original connected mailbox identity with this same access token.
    const attachmentRetry: GmailAttachmentPollRetry | undefined = trigger==="poll" ? {remaining:1} : undefined;
    return pollSplitGmailInbox({
      token,
      account: mailboxContext.address,
      configAccount: config.accountEmail,
      subject: config.googleSubject,
      historyId: config.historyId,
      continuation: config.gmailSplitContinuation,
      query: env.EMAIL_FILTER || "",
      maxMessages: env.EMAIL_MAX_MESSAGES_PER_RUN,
      pace: () => new Promise((resolve) => setTimeout(resolve, 120)),
      ingest: (id) => gmailMessage(token, id, mailboxContext, attachmentRetry),
    });
  }
  let processed = 0;
  let skipped = 0;
  let failed = 0;
  const failures: string[] = [];

  const profile = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!profile.ok) {
    const body = await profile.text().catch(() => "");
    return {
      ok: false,
      processed,
      skipped,
      failed,
      detail: `Gmail profile request failed (HTTP ${profile.status})${body ? `: ${body.slice(0, 300)}` : ""}.`,
      nextConfig: config,
    };
  }
  const profileData = (await profile.json()) as { historyId?: string; emailAddress?: string };
  const currentHistoryId = profileData.historyId ?? undefined;
  const legacyProof=await bindLegacyMailbox("GMAIL",profileData.emailAddress,null);
  if(!legacyProof)return {ok:false,processed,skipped,failed:1,detail:"Single mailbox identity could not be verified against its connected integration.",nextConfig:config};

  const ids: string[] = [];
  let incompletePage=false;

  if (config.historyId) {
    // Incremental: only messages added since the last cursor.
    let pageToken: string | undefined;
    try {
      do {
        const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/history");
        url.searchParams.set("startHistoryId", config.historyId);
        url.searchParams.set("historyTypes", "messageAdded");
        url.searchParams.set("maxResults", "100");
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
        if (response.status === 404) {
          // Cursor too old: fall back to a bounded listing below.
          break;
        }
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          return {
            ok: false,
            processed,
            skipped,
            failed,
            detail: `Gmail history request failed (HTTP ${response.status})${body ? `: ${body.slice(0, 300)}` : ""}.`,
            nextConfig: config,
          };
        }
        const data = (await response.json()) as {
          nextPageToken?: string;
          history?: Array<{ messagesAdded?: Array<{ message?: { id?: string } }> }>;
        };
        for (const entry of data.history ?? []) {
          for (const added of entry.messagesAdded ?? []) {
            if (added.message?.id) ids.push(added.message.id);
          }
        }
        pageToken = data.nextPageToken;
        if(pageToken&&ids.length>=env.EMAIL_MAX_MESSAGES_PER_RUN)incompletePage=true;
      } while (pageToken && ids.length < env.EMAIL_MAX_MESSAGES_PER_RUN);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "Gmail history failed.");
    }
  }

  if (ids.length === 0) {
    // Scheduled fallback / first run: a bounded listing, deduplicated by Message-ID.
    const query = env.EMAIL_FILTER || "";
    let pageToken: string | undefined;
    try {
      do {
        const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
        if (query) url.searchParams.set("q", query);
        url.searchParams.set("maxResults", "100");
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          return {
            ok: false,
            processed,
            skipped,
            failed,
            detail: `Gmail list failed (HTTP ${response.status})${body ? `: ${body.slice(0, 300)}` : ""}.`,
            nextConfig: config,
          };
        }
        const data = (await response.json()) as {
          messages?: Array<{ id: string }>;
          nextPageToken?: string;
        };
        if((data.messages?.length??0)>env.EMAIL_MAX_MESSAGES_PER_RUN-ids.length)incompletePage=true;
        for (const message of data.messages ?? []) {
          ids.push(message.id);
          if (ids.length >= env.EMAIL_MAX_MESSAGES_PER_RUN) break;
        }
        pageToken = data.nextPageToken;
        if(pageToken&&ids.length>=env.EMAIL_MAX_MESSAGES_PER_RUN)incompletePage=true;
      } while (pageToken && ids.length < env.EMAIL_MAX_MESSAGES_PER_RUN);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "Gmail list failed.");
    }
  }

  const unique = [...new Set(ids)].slice(0, env.EMAIL_MAX_MESSAGES_PER_RUN);
  let rateLimited = false;
  for (let i = 0; i < unique.length; i++) {
    const id = unique[i];
    try {
      const outcome = await gmailMessage(token, id, mailboxContext,undefined,legacyProof);
      if (!outcome.ok) {
        failed += 1;
        failures.push(outcome.error);
        if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded/i.test(outcome.error)) {
          rateLimited = true;
        }
      } else {
        if (outcome.ingested) processed += 1;
        else skipped += 1;
      }
    } catch (error) {
      failed += 1;
      failures.push(error instanceof Error ? error.message : "Gmail message failed.");
    }
    if (rateLimited) break;
    // Gentle pacing to stay under Gmail's per-user rate limit.
    if (i < unique.length - 1) await new Promise((resolve) => setTimeout(resolve, 120));
  }

  // Never advance the cursor past messages that failed: keeping the previous
  // historyId replays them on the next run (deduplication prevents duplicates).
  // Mirrors the Graph sync behaviour and prevents a transient 403 from making
  // messages permanently unreadable.
  const nextConfig: Partial<EmailConfig> = {
    historyId: failed === 0 && failures.length===0 && !incompletePage && ids.length<=env.EMAIL_MAX_MESSAGES_PER_RUN ? (currentHistoryId ?? config.historyId) : config.historyId,
    accountEmail: profileData.emailAddress ?? config.accountEmail,
  };
  if(incompletePage||ids.length>env.EMAIL_MAX_MESSAGES_PER_RUN){failed++;failures.push(SINGLE_MAILBOX_SOURCE_RETRY+" The bounded provider page was not exhausted.");}
  // Keep the watch alive whenever a sync runs; the renewal job does the same.
  const watch = await ensureGmailWatch(token);
  if (watch.ok) {
    nextConfig.watchExpiration = watch.expiration;
  } else {
    failures.push(watch.detail);
  }

  const ok = failed === 0 && failures.length === 0;
  return {
    ok,
    processed,
    skipped,
    failed,
    detail: ok
      ? `Checked ${unique.length} message(s)${trigger === "push" ? " after a Gmail notification" : ""}: ${processed} new, ${skipped} already seen.`
      : `Checked ${unique.length} message(s): ${processed} new, ${skipped} seen, ${failed} failed. ${failures.slice(0, 2).join(" ")}`,
    nextConfig,
  };
}

async function ensureGmailWatch(
  token: string,
): Promise<{ ok: true; expiration: number } | { ok: false; detail: string }> {
  if (!env.GMAIL_PUBSUB_TOPIC) {
    return { ok: false, detail: "Gmail push is not configured (GMAIL_PUBSUB_TOPIC is empty); polling is used." };
  }
  try {
    const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/watch", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ topicName: env.GMAIL_PUBSUB_TOPIC, labelIds: ["INBOX"] }),
    });
    if (!response.ok) return { ok: false, detail: `Gmail watch failed (HTTP ${response.status}).` };
    const data = (await response.json()) as { expiration?: string };
    return { ok: true, expiration: Number(data.expiration ?? 0) };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : "Gmail watch failed." };
  }
}

// ---------------------------------------------------------------------------
// Microsoft Graph
// ---------------------------------------------------------------------------

const GRAPH_SELECT =
  "id,conversationId,internetMessageId,internetMessageHeaders,subject,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,body,hasAttachments";

/** Metadata-only select used for the first Sent Items pass. The body is fetched
 * later, only for messages that look like procurement mail. */
const GRAPH_SENT_METADATA_SELECT =
  "id,conversationId,internetMessageId,internetMessageHeaders,subject,from,toRecipients,sentDateTime,receivedDateTime,hasAttachments";

function sentItemsOptInAt(config: EmailConfig): Date {
  const raw =
    config.sentItemsSyncEnabledAt ??
    config.sentItemsSyncStartedAt ??
    config.sentItemsSyncOptInAt ??
    config.sentItemsOptInAt ??
    config.outboundSyncStartedAt ??
    config.sentSyncStartedAt;
  const parsed = raw ? new Date(raw) : null;
  if (parsed && !Number.isNaN(parsed.getTime())) return parsed;
  return new Date();
}

type GraphMessage = {
  id: string;
  conversationId?: string;
  internetMessageId?: string;
  subject?: string;
  from?: { emailAddress?: { address?: string; name?: string } };
  receivedDateTime?: string;
  sentDateTime?: string;
  body?: { content?: string; contentType?: string };
  hasAttachments?: boolean;
  internetMessageHeaders?: Array<{ name?: string; value?: string }>;
  toRecipients?: Array<{ emailAddress?: { address?: string; name?: string } }>;
  ccRecipients?: Array<{ emailAddress?: { address?: string; name?: string } }>;
  bccRecipients?: Array<{ emailAddress?: { address?: string; name?: string } }>;
  /** Present when a delta page reports a message removed from the folder. */
  "@removed"?: { reason?: string };
};

function graphHeader(message: GraphMessage, name: string): string | null {
  return message.internetMessageHeaders?.find((header) => header.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
}

type MessageOutcome = {
  ingested: boolean;
  ignored: boolean;
  outcome: "ENQUIRY" | "SUPPLIER_REPLY" | "CUSTOMER_ACCEPTANCE" | "CUSTOMER_COUNTEROFFER" | "IGNORED" | "DUPLICATE" | "OTHER";
  attachmentsProcessed: number;
  attachmentsFailed: number;
};

async function graphIngest(token: string, message: GraphMessage, mailboxContext: MailboxContext = null,legacyProof?:LegacyMailboxProof|null): Promise<MessageOutcome> {
  if(mailboxContext?.trial?.mode==="exclude"&&excludeIncoming(mailboxContext.trial,mailboxContext.role,message.from?.emailAddress?.address?.toLowerCase()??null,message.toRecipients?.length===1?message.toRecipients[0].emailAddress?.address?.toLowerCase()??null:null,message.subject,message.internetMessageId))return {ingested:false,ignored:true,outcome:"IGNORED",attachmentsProcessed:0,attachmentsFailed:0};
  const from = parseEmailAddress(message.from?.emailAddress?.address ?? "");
  if (!from) throw new Error("Message has no usable sender address.");
  if (mailboxContext && message.subject === MAILBOX_CHECK_SUBJECT && await isOwnMailboxDeliveryCheck({
    mailbox: mailboxContext, provider: "microsoft365", from,
    to: message.toRecipients?.length === 1 ? message.toRecipients[0]?.emailAddress?.address ?? null : null,
    subject: message.subject, body: message.body?.content ?? "", checkId: graphHeader(message, MAILBOX_CHECK_HEADER),
    hasOtherContent: message.hasAttachments !== false || (message.body?.contentType ?? "").toLowerCase() !== "text" ||
      Boolean(message.ccRecipients?.length || message.bccRecipients?.length),
  })) return { ingested: false, ignored: true, outcome: "IGNORED", attachmentsProcessed: 0, attachmentsFailed: 0 };

  // Contact exclusions are checked before any attachment is downloaded.
  const exclusion = await isSenderExcluded({ channel: "EMAIL", from });
  const attachmentFailures: string[] = [];
  const attachments: Array<{ filename: string; buffer: Buffer }> = [];

  const isHtml = message.body?.contentType?.toLowerCase() === "html";
  // Graph hasAttachments deliberately excludes inline attachments.
  const inline = isHtml && !exclusion.excluded ? graphInlineImageReferences(message.body?.content ?? "") : null;
  if (inline?.limited) attachmentFailures.push("Not all referenced inline images could be checked within intake limits.");
  if (inline?.malformed) attachmentFailures.push("An inline image reference in the email was not readable.");
  let exactRawGraphBytes=!exclusion.excluded&&typeof message.hasAttachments==="boolean";
  if (!exclusion.excluded && (message.hasAttachments || inline?.contentIds.length)) {
    const downloaded = await downloadGraphAttachments(token, message.id, inline?.contentIds);
    exactRawGraphBytes&&=downloaded.rawTransportComplete===true&&downloaded.skippedInline===0;
    attachmentFailures.push(...downloaded.failures);
    for (const name of downloaded.unsupported) {
      attachmentFailures.push(`${name}: this attachment type is not supported.`);
    }
    attachments.push(...downloaded.attachments.map((file) => ({ filename: file.filename, buffer: file.buffer })));
  }

  const rawResetComplete=exactRawGraphBytes&&attachmentFailures.length===0;
  const accepted = await ingestAttachmentSet(attachments, attachmentFailures);

  const bodyTextValue =
    isHtml ? htmlToText(message.body?.content ?? "") : (message.body?.content ?? "");
  const providerReceivedAt = verifiedMailboxReceiptTime("MICROSOFT365", message.receivedDateTime);
  const nativeDate = message.receivedDateTime ? new Date(message.receivedDateTime) : null;
  const receivedAt = nativeDate && Number.isFinite(nativeDate.getTime()) ? nativeDate : new Date();

  if(!mailboxContext){
    const held=await retainLegacySingleMailbox(legacyProof??null,{nativeId:message.id,externalId:message.internetMessageId??`graph-${message.id}`,thread:message.conversationId,internetId:message.internetMessageId,inReplyTo:graphHeader(message,"In-Reply-To"),references:graphHeader(message,"References"),from,fromName:message.from?.emailAddress?.name,subject:message.subject,body:bodyTextValue,html:isHtml?message.body?.content:null,receivedAt,providerReceivedAt:providerReceivedAt??null,attachments:accepted,incomplete:attachmentFailures.length>0||!message.body||!message.body.contentType,authFailed:Object.keys(recordedAuthenticationFailure(message.internetMessageHeaders)).length>0});
    return {ingested:held.ingested,ignored:held.ignored,outcome:held.ignored?"IGNORED":held.ingested?"OTHER":"DUPLICATE",attachmentsProcessed:accepted.length,attachmentsFailed:attachmentFailures.length};
  }

  const supplierPacket: SupplierReplyInput = {
    provider: "MICROSOFT365",
    loadOriginalMime:mailboxContext?.role==="PROCUREMENT"?async()=>(await import("../procurement/ordinaryMail")).fetchOriginalMime("MICROSOFT365",message.id,token):undefined,
    loadSentOriginalMime:mailboxContext?.role==="PROCUREMENT"?async(parent:string)=>(await import("../procurement/ordinaryMail")).fetchOriginalMime("MICROSOFT365",parent,token):undefined,
    nativeConnectionId:mailboxContext?.connectionId,providerAuthFailed:Object.keys(recordedAuthenticationFailure(message.internetMessageHeaders)).length>0,
    providerNativeReplyId: message.id,
    externalMessageId: message.internetMessageId ?? `graph-${message.id}`,
    providerThreadId: message.conversationId ?? null,
    internetMessageId: message.internetMessageId ?? null,
    inReplyTo: graphHeader(message, "In-Reply-To"),
    references: graphHeader(message, "References"),
    from,
    fromName: message.from?.emailAddress?.name ?? null,
    subject: message.subject ?? null,
    body: bodyTextValue,
    bodyHtml: message.body?.contentType === "html" ? (message.body.content ?? "").slice(0, 2 * 1024 * 1024) : null,
    receivedAt, providerReceivedAt,
    sourcePacketComplete: attachmentFailures.length===0 && (message.body?.content?.length??0)<2*1024*1024 && bodyTextValue.length<2*1024*1024,
    attachments: accepted,
    attachmentFetchIncomplete: attachmentFailures.length > 0,
    mailboxRole: mailboxContext?.role ?? null,
    mailboxAddress: mailboxContext?.address ?? null,
  };
  const reset = await routeTerminalResetPacket(supplierPacket,{
    body: isHtml ? "" : bodyTextValue,
    toAddress: message.toRecipients?.length===1?singleMailboxCheckAddress(message.toRecipients[0]?.emailAddress?.address):null,
    internetMessageId: message.internetMessageId??null,
    rawAttachments:attachments,
    rawComplete:rawResetComplete&&Boolean(message.id&&message.body&&["text","html"].includes(message.body.contentType?.toLowerCase()??""))&&
      (message.body?.content?.length??0)<2*1024*1024&&bodyTextValue.length<2*1024*1024,
    complete: Boolean(message.id&&message.body&&message.body.contentType) &&
      attachmentFailures.length===0 && (message.body?.content?.length??0)<2*1024*1024 && bodyTextValue.length<2*1024*1024,
  });
  if(reset === "retry") throw new Error("TERMINAL_RESET_SOURCE_RETRY");
  if(reset !== "none") return {ingested:reset === "retained",ignored:reset === "duplicate",
    outcome:reset === "duplicate"?"DUPLICATE":"OTHER",attachmentsProcessed:accepted.length,attachmentsFailed:0};
  if(mailboxContext?.role==="SALES"&&!mailboxContext.trial){
    const clarification=await(await import("../procurement/nativeBuyerClarificationReply")).captureNativeBuyerClarificationReply({
      ...supplierPacket,to:message.toRecipients?.length===1?singleMailboxCheckAddress(message.toRecipients[0]?.emailAddress?.address):null,
      rawPlainBody:isHtml?null:message.body?.content??null,
      sourcePacketComplete:!!message.id&&!isHtml&&message.body?.contentType?.toLowerCase()==="text"&&!message.ccRecipients?.length&&!message.bccRecipients?.length&&attachmentFailures.length===0&&bodyTextValue.length<20_000&&typeof message.hasAttachments==="boolean"&&message.hasAttachments===(accepted.length>0),
      loadOriginalMime:message.id?async()=>(await import("../procurement/ordinaryMail")).fetchOriginalMime("MICROSOFT365",message.id!,token):undefined,
    });
    if(clarification)return {ingested:!clarification.duplicate,ignored:false,outcome:clarification.duplicate?"DUPLICATE":"OTHER",attachmentsProcessed:accepted.length,attachmentsFailed:attachmentFailures.length};
  }
  const supplierReply = await ingestSupplierReply(supplierPacket);
  if (supplierReply.handled) {
    if (supplierReply.enqueueFailed) {
      throw new Error(supplierReply.originalTransferRetry?"ORIGINAL_SUPPLIER_SOURCE_RETRY":"Supplier reply could not be completely retained or its follow-up queued.");
    }
    if(supplierReply.unassignedOriginal&&mailboxContext?.role==="PROCUREMENT"&&!mailboxContext.trial){
      await readUnmatchedProcurementMail({provider:"MICROSOFT365",connectionId:mailboxContext.connectionId,address:mailboxContext.address,nativeId:message.id,from,subject:message.subject??null,body:bodyTextValue,attachments:accepted,partial:attachmentFailures.length>0});
    }
    if (attachmentFailures.length > 0) {
      await writeAudit({
        action: "email.attachment_failed",
        entityType: "SupplierEmailReply",
        entityId: supplierReply.replyId ?? null,
        actorLabel: "system",
        meta: { failures: attachmentFailures },
      });
    }
    return {
      ingested: !supplierReply.duplicate,
      ignored: false,
      outcome: supplierReply.duplicate ? "DUPLICATE" : "SUPPLIER_REPLY",
      attachmentsProcessed: accepted.length,
      attachmentsFailed: attachmentFailures.length,
    };
  }

  // Customer counteroffer requests are handled before acceptance reviews so a
  // revised quotation can be issued without creating a purchase order.
  const counteroffer = await ingestCustomerCounterofferReply({
    nativeConnectionId:mailboxContext?.connectionId,providerNativeReplyId:message.id,providerAuthFailed:Object.keys(recordedAuthenticationFailure(message.internetMessageHeaders)).length>0,providerReceivedAt,sourcePacketComplete:attachmentFailures.length===0&&(message.body?.content?.length??0)<2*1024*1024&&bodyTextValue.length<2*1024*1024,
    provider: "MICROSOFT365",
    externalMessageId: message.internetMessageId ?? `graph-${message.id}`,
    providerThreadId: message.conversationId ?? null,
    internetMessageId: message.internetMessageId ?? null,
    inReplyTo: graphHeader(message, "In-Reply-To"),
    references: graphHeader(message, "References"),
    from,
    fromName: message.from?.emailAddress?.name ?? null,
    subject: message.subject ?? null,
    body: bodyTextValue,
    bodyHtml: message.body?.contentType === "html" ? (message.body.content ?? "").slice(0, 2 * 1024 * 1024) : null,
    receivedAt,
    attachments: accepted,
    mailboxRole: mailboxContext?.role ?? null,
    mailboxAddress: mailboxContext?.address ?? null,
  } as any);
  if (counteroffer.handled) {
    return {
      ingested: !counteroffer.duplicate,
      ignored: false,
      outcome: counteroffer.duplicate ? "DUPLICATE" : "CUSTOMER_COUNTEROFFER",
      attachmentsProcessed: accepted.length,
      attachmentsFailed: attachmentFailures.length,
    };
  }

  // A customer reply carrying a strong quotation reference is an acceptance,
  // not a new enquiry. It is stored for owner review; no order is created here.
  const acceptance = await ingestCustomerAcceptanceReply({
    nativeConnectionId:mailboxContext?.connectionId,providerNativeReplyId:message.id,rawPlainBody:isHtml?null:message.body?.content??null,
    providerAuthFailed:Object.keys(recordedAuthenticationFailure(message.internetMessageHeaders)).length>0,loadOriginalMime:mailboxContext?.role==="SALES"&&message.id?async()=>(await import("../procurement/ordinaryMail")).fetchOriginalMime("MICROSOFT365",message.id!,token):undefined,
    provider: "MICROSOFT365",
    externalMessageId: message.internetMessageId ?? `graph-${message.id}`,
    providerThreadId: message.conversationId ?? null,
    internetMessageId: message.internetMessageId ?? null,
    inReplyTo: graphHeader(message, "In-Reply-To"),
    references: graphHeader(message, "References"),
    from,
    fromName: message.from?.emailAddress?.name ?? null,
    subject: message.subject ?? null,
    body: bodyTextValue,
    bodyHtml: isHtml ? (message.body?.content ?? "").slice(0, 2 * 1024 * 1024) : null,
    receivedAt, providerReceivedAt,
    sourcePacketComplete: attachmentFailures.length === 0 && (message.body?.content?.length ?? 0) < 2 * 1024 * 1024 && bodyTextValue.length < 2 * 1024 * 1024,
    attachments: accepted,
    mailboxRole: mailboxContext?.role ?? null,
    mailboxAddress: mailboxContext?.address ?? null,
  } as any);
  if (acceptance.handled) {
    if (attachmentFailures.length > 0) {
      await writeAudit({
        action: "email.attachment_failed",
        entityType: "CustomerAcceptanceReview",
        entityId: acceptance.reviewId,
        actorLabel: "system",
        meta: { failures: attachmentFailures },
      });
    }
    return {
      ingested: !acceptance.duplicate,
      ignored: false,
      outcome: acceptance.duplicate ? "DUPLICATE" : "CUSTOMER_ACCEPTANCE",
      attachmentsProcessed: accepted.length,
      attachmentsFailed: attachmentFailures.length,
    };
  }

  if (mailboxContext?.role === "PROCUREMENT") {
    if(!mailboxContext.trial){
      await readUnmatchedProcurementMail({provider:"MICROSOFT365",connectionId:mailboxContext.connectionId,address:mailboxContext.address,nativeId:message.id,from,subject:message.subject??null,body:bodyTextValue,attachments:accepted,partial:attachmentFailures.length>0});
    }
    await writeAudit({
      action: "email.wrong_inbox_quarantined",
      entityType: "MailboxConnection",
      entityId: `PROCUREMENT:${mailboxContext.address}`,
      actorLabel: "system",
      meta: { from, subject: message.subject ?? null, externalMessageId: message.internetMessageId ?? null },
    }).catch(() => undefined);
    return {
      ingested: false,
      ignored: true,
      outcome: "IGNORED",
      attachmentsProcessed: accepted.length,
      attachmentsFailed: attachmentFailures.length,
    };
  }

  const graphHeaders: Record<string, string> = recordedAuthenticationFailure(message.internetMessageHeaders);
  for (const h of message.internetMessageHeaders ?? []) {
    if (!h.name) continue;
    const lower = h.name.toLowerCase();
    if (["list-unsubscribe", "list-unsubscribe-post", "auto-submitted", "precedence", "x-mailer", "x-campaign"].includes(lower)) {
      graphHeaders[h.name] = h.value ?? "";
    }
  }

  const nativeBuyerObservation=mailboxContext?.role==="SALES"&&mailboxContext.connectionId&&!mailboxContext.trial&&!exclusion.excluded&&providerReceivedAt&&!isHtml&&message.body?.contentType?.toLowerCase()==="text"&&!attachmentFailures.length&&!message.ccRecipients?.length&&!message.bccRecipients?.length&&typeof message.hasAttachments==="boolean"&&message.hasAttachments===(accepted.length>0)
    ? await(await import("../procurement/nativeBuyerRecipient")).observeNativeBuyerProvider({connectionId:mailboxContext.connectionId,provider:"MICROSOFT365",address:mailboxContext.address,nativeId:message.id,threadId:message.conversationId,internetId:message.internetMessageId,providerAt:providerReceivedAt,from,to:message.toRecipients?.length===1?singleMailboxCheckAddress(message.toRecipients[0]?.emailAddress?.address):null,subject:message.subject??null,plain:bodyTextValue,attachments:accepted,complete:true,negativeAuth:Object.keys(recordedAuthenticationFailure(message.internetMessageHeaders)).length>0,inReplyTo:graphHeader(message,"In-Reply-To"),references:graphHeader(message,"References")}).catch(()=>undefined):undefined;

  const result = await ingestInboundMessage({
    channel: "EMAIL",
    nativeBuyerObservation,
    nativeSalesOrigin: mailboxContext?.role==="SALES" && mailboxContext.connectionId ? {connectionId:mailboxContext.connectionId,address:mailboxContext.address,provider:"MICROSOFT365"} : undefined,
    externalMessageId: message.internetMessageId ?? `graph-${message.id}`,
    from,
    fromName: message.from?.emailAddress?.name ?? null,
    // Graph's actual single recipient is needed to prove a new file in a forward.
    to: message.toRecipients?.length === 1 ? singleMailboxCheckAddress(message.toRecipients[0]?.emailAddress?.address) : null,
    subject: message.subject ?? null,
    // Graph returns one body representation; its generic display flattening
    // is not an independent text/plain alternative for current-source proof.
    body: isHtml ? "" : bodyTextValue,
    bodyHtml: isHtml ? (message.body?.content ?? "") : null,
    receivedAt,
    conversationExternalId: message.conversationId ?? null,
    attachments: accepted,
    attachmentFetchIncomplete: attachmentFailures.length > 0,
    headers: graphHeaders,
  });

  if (attachmentFailures.length > 0) {
    await writeAudit({
      action: "email.attachment_failed",
      entityType: "Message",
      entityId: result.messageId,
      actorLabel: "system",
      meta: { failures: attachmentFailures },
    });
  }
  return {
    ingested: !result.duplicate && !result.ignored,
    ignored: result.ignored,
    outcome: result.duplicate ? "DUPLICATE" : result.ignored ? "IGNORED" : "ENQUIRY",
    attachmentsProcessed: accepted.length,
    attachmentsFailed: attachmentFailures.length,
  };
}

/**
 * Bounded first delta. Microsoft supports `$filter=receivedDateTime ge {value}`
 * and `$orderby=receivedDateTime desc` on the message delta endpoint. The
 * resulting deltaLink is durable and is reused exactly as returned thereafter.
 */
export function initialGraphDeltaUrl(folder: string, days: number, now: Date = new Date()): string {
  const bounded = Math.max(1, Math.min(365, Math.round(days) || 30));
  const since = new Date(now.getTime() - bounded * 24 * 60 * 60 * 1000).toISOString();
  const filter = encodeURIComponent(`receivedDateTime ge ${since}`);
  const orderBy = encodeURIComponent("receivedDateTime desc");
  return (
    `https://graph.microsoft.com/v1.0/me/mailFolders/${encodeURIComponent(folder)}/messages/delta` +
    `?$select=${GRAPH_SELECT}&$top=50&$filter=${filter}&$orderby=${orderBy}&changeType=created`
  );
}

export function initialGraphDeltaUrlSince(folder: string, since: Date | string, select: string = GRAPH_SENT_METADATA_SELECT): string {
  const iso = since instanceof Date ? since.toISOString() : new Date(since).toISOString();
  const filter = encodeURIComponent(`receivedDateTime ge ${iso}`);
  const orderBy = encodeURIComponent("receivedDateTime desc");
  return (
    `https://graph.microsoft.com/v1.0/me/mailFolders/${encodeURIComponent(folder)}/messages/delta` +
    `?$select=${select}&$top=50&$filter=${filter}&$orderby=${orderBy}&changeType=created`
  );
}

function trustedGraphInboxCursor(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    const url = new URL(value);
    // Do not rewrite Microsoft's opaque URL or follow an off-origin redirect/continuation.
    return url.origin === "https://graph.microsoft.com" && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

async function syncGraph(
  token: string,
  config: EmailConfig,
  trigger: "poll" | "push" | "manual" | "initial" = "poll",
  mailboxContext: MailboxContext = null,
  mailboxRow: MailboxRow | null = null,
): Promise<InternalSyncResult> {
  let processed = 0;
  let skipped = 0;
  let failed = 0;
  const failures: string[] = [];

  const folder = config.folder || env.EMAIL_FOLDER || "inbox";
  const days = config.initialSyncDays ?? env.EMAIL_INITIAL_SYNC_DAYS;
  const boundedDays = Math.max(1, Math.min(365, Math.round(days) || 30));

  let currentToken = token;
  let refreshed = false;
  let resetApplied = false;
  let cursor = trustedGraphInboxCursor(config.deltaLink) ? config.deltaLink : undefined;
  const mailboxEmail = (mailboxContext?.address ?? config.accountEmail)?.trim().toLowerCase() || null;
  const mailboxGraphUserId = config.graphUserId ?? null;
  const saved = config.graphInboxContinuation;
  const continuation = saved?.folder === folder && saved.baseDeltaLink === (cursor ?? null) &&
    saved.accountEmail === mailboxEmail && saved.graphUserId === mailboxGraphUserId &&
    trustedGraphInboxCursor(saved.url) ? saved : null;
  let resumeUrl: string | null = continuation?.url ?? null;
  let isInitial = !cursor;
  let cutoff = isInitial
    ? (continuation?.initialCutoffMs ?? Date.now() - boundedDays * 24 * 60 * 60 * 1000) : 0;
  let url: string | null = resumeUrl ?? cursor ?? initialGraphDeltaUrl(folder, boundedDays);
  const visited = new Set<string>();
  let pages = 0;
  const continuationConfig = () => ({
    graphInboxContinuation: resumeUrl ? {
      url: resumeUrl,
      folder,
      accountEmail: mailboxEmail,
      graphUserId: mailboxGraphUserId,
      baseDeltaLink: cursor ?? null,
      initialCutoffMs: isInitial ? cutoff : null,
    } : null,
  });
  let scanned = 0;
  let accountEmail = config.accountEmail;
  let legacyProof:LegacyMailboxProof|null=null;
  if(!mailboxContext){
    try{const profile=await graphMailboxProfile(currentToken);legacyProof=await bindLegacyMailbox("MICROSOFT365",profile.mailboxEmail,profile.id);accountEmail=legacyProof?.account;}
    catch{return {ok:false,processed,skipped,failed:1,detail:"Single mailbox identity could not be verified.",nextConfig:config};}
    if(!legacyProof)return {ok:false,processed,skipped,failed:1,detail:"Single mailbox identity could not be verified against its connected integration.",nextConfig:config};
  }
  if (!accountEmail) {
    // A connection made by the pre-upgrade flow stored no mailbox address.
    try {
      accountEmail = (await graphMailboxProfile(currentToken)).mailboxEmail;
    } catch {
      // The sync continues; the address is cosmetic and retried next run.
    }
  }
  let enquiriesCreated = 0;
  let supplierReplies = 0;
  let messagesIgnored = 0;
  let attachmentsProcessed = 0;
  let attachmentsFailed = 0;

  const runStats = () => ({
    messagesScanned: scanned,
    enquiriesCreated,
    supplierReplies,
    messagesIgnored,
    attachmentsProcessed,
    attachmentsFailed,
  });

  const fail = (detail: string): InternalSyncResult => ({
    ok: false,
    processed,
    skipped,
    failed,
    detail,
    nextConfig: { folder, deltaLink: cursor, ...continuationConfig() },
    stats: runStats(),
    initialCompleted: config.initialSyncCompleted ?? false,
  });

  while (url && scanned < env.EMAIL_MAX_MESSAGES_PER_RUN && pages < Math.max(1, env.EMAIL_MAX_MESSAGES_PER_RUN)) {
    if (visited.has(url)) return fail("Microsoft returned a repeating inbox continuation.");
    let response: Response;
    try {
      response = await graphFetch(url, currentToken, {
        headers: { Prefer: mailboxContext?'outlook.body-content-type="text"':'outlook.body-content-type="html"' },
        redirect: "error",
      });
    } catch (error) {
      return fail(
        `Microsoft Graph could not be reached. ${error instanceof Error ? error.message : "Please try again later."}`,
      );
    }

    if (response.status === 401 && !refreshed) {
      refreshed = true;
      const next = mailboxRow
        ? await getMailboxAccessToken(mailboxRow, { force: true })
        : await getAccessToken("microsoft", { force: true });
      if (next) {
        currentToken = next;
        if(!mailboxContext){try{const profile=await graphMailboxProfile(currentToken),rebound=await bindLegacyMailbox("MICROSOFT365",profile.mailboxEmail,profile.id);if(!rebound||JSON.stringify(rebound)!==JSON.stringify(legacyProof))return fail("Single mailbox identity changed during retry.");}catch{return fail("Single mailbox identity could not be reverified after token renewal.");}}
        continue;
      }
      return fail("Microsoft rejected the mailbox session. Reconnect Outlook in Settings.");
    }
    if (response.status === 410) {
      // Delta cursor expired: rebuild a bounded delta. Already-ingested messages
      // are deduplicated, so nothing is lost or duplicated by the replay.
      if (resetApplied) return fail("Microsoft's mailbox sync cursor keeps expiring. Try again later.");
      resetApplied = true;
      cursor = undefined;
      resumeUrl = null;
      visited.clear();
      isInitial = true;
      cutoff = Date.now() - boundedDays * 24 * 60 * 60 * 1000;
      url = initialGraphDeltaUrl(folder, boundedDays);
      continue;
    }
    if (response.status === 403) {
      return fail(
        "Microsoft refused access to this mailbox. Reconnect Outlook and approve the read permission.",
      );
    }
    if (!response.ok) {
      const detail = await graphErrorDetail(response);
      return fail(
        `Microsoft Graph mailbox request failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
      );
    }

    const data = (await response.json()) as {
      value?: GraphMessage[];
      "@odata.nextLink"?: string;
      "@odata.deltaLink"?: string;
    };

    const next = data["@odata.nextLink"];
    const delta = data["@odata.deltaLink"];
    if ((next !== undefined && !trustedGraphInboxCursor(next)) ||
        (delta !== undefined && !trustedGraphInboxCursor(delta)) ||
        (next && (delta || next === url || visited.has(next)))) {
      return fail("Microsoft returned an invalid inbox continuation.");
    }
    visited.add(url);
    pages++;
    for (const message of data.value ?? []) {
      // Delta reports removals and read/unread changes that are not new mail.
      if (message["@removed"]) continue;
      if (isInitial && message.receivedDateTime) {
        const received = Date.parse(message.receivedDateTime);
        // Change events can fall outside the initial filter; skip old mail.
        if (Number.isFinite(received) && received < cutoff) continue;
      }
      scanned += 1;
      try {
        const outcome = await graphIngest(currentToken, message, mailboxContext,legacyProof);
        if (outcome.ingested) processed += 1;
        else skipped += 1;
        if (outcome.outcome === "ENQUIRY") enquiriesCreated += 1;
        if (outcome.outcome === "SUPPLIER_REPLY") supplierReplies += 1;
        if (outcome.outcome === "IGNORED") messagesIgnored += 1;
        attachmentsProcessed += outcome.attachmentsProcessed;
        attachmentsFailed += outcome.attachmentsFailed;
      } catch (error) {
        failed += 1;
        failures.push(error instanceof Error ? error.message : "Message failed.");
      }
    }

    // Checkpoint only completely handled pages. On a failure, keep the start
    // of this page (or the prior completed delta for page one) for safe replay.
    if (failed > 0) break;
    if (delta) {
      cursor = delta;
      resumeUrl = null;
    } else if (next) {
      resumeUrl = next;
    }
    url = next ?? null;
  }

  // A partial page chain resumes from the stored nextLink on the next poll;
  // only the terminal page promotes the new deltaLink.
  const completed = Boolean(cursor);
  const subscription = mailboxRow
    ? { ok: true, detail: "Push notifications use the mailbox role routing when configured.", pushStatus: "NOT_CONFIGURED" as const }
    : await ensureGraphSubscription(currentToken, config);
  const nextConfig: Partial<EmailConfig> = {
    deltaLink: cursor,
    ...continuationConfig(),
    folder,
    accountEmail,
    initialSyncDays: boundedDays,
    initialSyncCompleted: Boolean(config.initialSyncCompleted) || completed,
    subscriptionId: subscription.id ?? config.subscriptionId,
    subscriptionExpiresAt: subscription.expiresAt ?? config.subscriptionExpiresAt,
    pushStatus: subscription.pushStatus,
    pushError: subscription.ok ? null : subscription.detail,
  };

  // Opt-in Sent Items sync for outbound RFQ capture. It uses its own cursor and
  // never shares the inbox delta link, so a sent-folder replay cannot rewind
  // or skip inbox messages.
  const sentEnabled =
    config.sentItemsSyncEnabled === true ||
    config.syncSentItems === true ||
    config.captureSentItems === true ||
    config.outboundSyncEnabled === true ||
    process.env.OUTLOOK_SENT_ITEMS_SYNC === "true";
  if (sentEnabled && mailboxContext) {
    const sentResult = await syncGraphSentItems(currentToken, config, accountEmail, mailboxRow);
    nextConfig.sentDeltaLink = sentResult.deltaLink;
    nextConfig.sentItemsDeltaLink = sentResult.deltaLink;
    nextConfig.outboundDeltaLink = sentResult.deltaLink;
    nextConfig.sentFolder = sentResult.folder;
    nextConfig.graphSentContinuation = sentResult.continuation;
    nextConfig.sentItemsSyncEnabledAt = sentResult.optInAt;
    processed += sentResult.processed;
    skipped += sentResult.skipped;
    failed += sentResult.failed || (sentResult.ok ? 0 : 1);
    scanned += sentResult.scanned;
    failures.push(...sentResult.failures);
  }

  const ok = failed === 0;
  const pushNote = subscription.ok ? "" : ` ${subscription.detail}`;
  return {
    ok,
    processed,
    skipped,
    failed,
    detail: ok
      ? `Checked ${scanned} message(s) in Outlook${trigger === "initial" ? " (first scan)" : ""}: ${processed} new, ${skipped} already seen.${pushNote}`
      : `Checked ${scanned} message(s): ${processed} new, ${skipped} seen, ${failed} failed. ${failures.slice(0, 2).join(" ")}`,
    nextConfig,
    stats: runStats(),
    initialCompleted: nextConfig.initialSyncCompleted,
  };
}

async function syncGraphSentItems(
  token: string,
  config: EmailConfig,
  accountEmail?: string,
  mailboxRow: MailboxRow | null = null,
): Promise<{
  ok: boolean;
  processed: number;
  skipped: number;
  failed: number;
  scanned: number;
  deltaLink?: string;
  folder: string;
  failures: string[];
  continuation: NonNullable<EmailConfig["graphSentContinuation"]> | null;
  optInAt: string;
}> {
  const folder = (config.sentFolder || "sentitems").trim() || "sentitems";
  const optInAt = sentItemsOptInAt(config);

  let currentToken = token;
  let refreshed = false;
  let resetApplied = false;
  // The canonical field may be explicitly cleared at reconnect. Do not fall
  // back to compatibility aliases when that happened.
  const baseCursor = Object.prototype.hasOwnProperty.call(config, "sentDeltaLink")
    ? config.sentDeltaLink : config.sentItemsDeltaLink ?? config.outboundDeltaLink;
  let cursor = trustedGraphInboxCursor(baseCursor) ? baseCursor : undefined;
  const identity = (mailboxRow?.address ?? accountEmail ?? config.accountEmail)?.trim().toLowerCase() || null;
  const graphUserId = config.graphUserId ?? null;
  const optInKey = optInAt.toISOString();
  const saved = config.graphSentContinuation;
  let resumeUrl = saved && (identity || graphUserId) && saved.folder === folder &&
    saved.accountEmail === identity && saved.graphUserId === graphUserId &&
    saved.optInAt === optInKey && saved.baseDeltaLink === (cursor ?? null) &&
    trustedGraphInboxCursor(saved.url) ? saved.url : null;
  const cutoff = optInAt.getTime();
  let url: string | null = resumeUrl ?? cursor ?? initialGraphDeltaUrlSince(folder, optInAt);
  const visited = new Set<string>();
  const limit = Math.max(1, env.EMAIL_MAX_MESSAGES_PER_RUN);
  let scanned = 0;
  let processed = 0;
  let skipped = 0;
  let failed = 0;
  const failures: string[] = [];
  const result = (error?: string) => ({
    ok: failed === 0 && !error, processed, skipped, failed, scanned, deltaLink: cursor,
    folder, optInAt: optInKey,
    continuation: resumeUrl ? { url: resumeUrl, folder, accountEmail: identity,
      graphUserId, baseDeltaLink: cursor ?? null, optInAt: optInKey } : null,
    failures: error ? [...failures, error] : failures,
  });

  while (url && scanned < limit && visited.size < limit) {
    if (visited.has(url)) return result("Outlook Sent Items returned a repeating continuation.");
    let response: Response;
    try {
      response = await graphFetch(url, currentToken, {
        headers: { Prefer: 'outlook.body-content-type="text"' },
        redirect: "error",
      });
    } catch {
      return result("Outlook Sent Items could not be reached.");
    }

    if (response.status === 401 && !refreshed) {
      refreshed = true;
      const next = mailboxRow
        ? await getMailboxAccessToken(mailboxRow, { force: true })
        : await getAccessToken("microsoft", { force: true });
      if (next) {
        currentToken = next;

        continue;
      }
      return result("Outlook rejected the Sent Items session. Reconnect Outlook in Settings.");
    }
    if (response.status === 410) {
      // The cursor expired. Rebuild only from the opt-in time, so no older
      // Sent Items messages are imported during recovery.
      if (resetApplied) return result("The Outlook Sent Items cursor keeps expiring. Try again later.");
      resetApplied = true;
      cursor = undefined;
      resumeUrl = null;
      visited.clear();
      url = initialGraphDeltaUrlSince(folder, optInAt);
      continue;
    }
    if (response.status === 403) {
      return result("Outlook refused access to Sent Items. Check the mailbox read permission.");
    }
    if (!response.ok) {
      return result(`Outlook Sent Items request failed (HTTP ${response.status}).`);
    }

    const data = await response.json().catch(() => null) as {
      value?: GraphMessage[];
      "@odata.nextLink"?: string;
      "@odata.deltaLink"?: string;
    } | null;
    if (!data || !Array.isArray(data.value)) return result("Outlook returned an invalid Sent Items page.");
    const next = data["@odata.nextLink"];
    const delta = data["@odata.deltaLink"];
    if ((next !== undefined && !trustedGraphInboxCursor(next)) ||
        (delta !== undefined && !trustedGraphInboxCursor(delta)) ||
        (next && (delta || next === url || visited.has(next))) || (!next && !delta)) {
      return result("Outlook returned an invalid Sent Items continuation.");
    }
    visited.add(url);

    for (const message of data.value) {
      if (message["@removed"]) continue;
      // Apply the stored opt-in cutoff on every Sent Items page, before fetching
      // any body. Use Outlook's sent timestamp; skip messages whose timestamp is
      // missing or invalid.
      const sentOrReceived = message.sentDateTime ?? message.receivedDateTime;
      const received = sentOrReceived ? Date.parse(sentOrReceived) : NaN;
      if (!Number.isFinite(received) || received < cutoff) continue;
      scanned += 1;
      try {
        const metadata = message as GraphMessage;
        const trial=mailboxRow?trialRoute(mailboxRow.organizationId):null;if(trial?.mode==="exclude"&&metadata.toRecipients?.length===1&&!metadata.ccRecipients?.length&&!metadata.bccRecipients?.length&&excludeTrialSent(trial,metadata.from?.emailAddress?.address,metadata.toRecipients[0].emailAddress?.address,received,metadata.subject)){continue;}
        const subject = metadata.subject ?? null;
        const internetMessageId = metadata.internetMessageId ?? null;
        // Author-controlled headers and RFQ tokens cannot discard or prove a native original.
        // Exact delivery correlation is read-only after the opted-in source has been fetched.
        // Metadata-first: only fetch the body for mail that looks like a
        // procurement RFQ. Other Sent Items mail never downloads its body.
        if (!isProcurementSentMail(metadata)) {
          skipped += 1;
          continue;
        }

        const fullResponse = await graphFetch(
          `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(metadata.id)}?$select=${GRAPH_SELECT}`,
          currentToken,
          { redirect: "error" },
        );
        if (!fullResponse.ok) {
          const detail = await graphErrorDetail(fullResponse);
          throw new Error(detail || `Microsoft Graph message fetch failed (HTTP ${fullResponse.status}).`);
        }
        const full = (await fullResponse.json()) as GraphMessage;
        const addrs=(xs:GraphMessage["toRecipients"])=>JSON.stringify((xs??[]).map(x=>x.emailAddress?.address?.trim().toLowerCase()??""));
        if (!metadata.id || full.id !== metadata.id || typeof full.body?.content !== "string" ||
            full.subject!==metadata.subject || (metadata.internetMessageId&&full.internetMessageId!==metadata.internetMessageId) ||
            (metadata.conversationId&&full.conversationId!==metadata.conversationId) ||
            (metadata.from?.emailAddress?.address&&full.from?.emailAddress?.address?.trim().toLowerCase()!==metadata.from.emailAddress.address.trim().toLowerCase()) ||
            (metadata.toRecipients&&addrs(full.toRecipients)!==addrs(metadata.toRecipients)) ||
            (metadata.receivedDateTime&&full.receivedDateTime&&Date.parse(metadata.receivedDateTime)!==Date.parse(full.receivedDateTime))) throw new Error("PROCUREMENT_SENT_ORIGINAL_INCOMPLETE");

        const from = parseEmailAddress(full.from?.emailAddress?.address ?? metadata.from?.emailAddress?.address ?? "");
        const recipients = full.toRecipients ?? metadata.toRecipients ?? [];
        const toAddress = recipients.map((r) => r.emailAddress?.address ?? "").filter(Boolean).join(", ");
        const bodyTextValue =
          full.body?.contentType === "html" ? htmlToText(full.body.content ?? "") : (full.body?.content ?? "");
        const providerThreadId = full.conversationId ?? metadata.conversationId ?? null;
        const internetMessageIdFinal = full.internetMessageId ?? internetMessageId;
        const capture = await captureProcurementEmail({
          provider: "MICROSOFT365",
          ...(mailboxRow&&metadata.id?{providerOriginal:{connectionId:mailboxRow.id,nativeId:metadata.id,bodyType:full.body?.contentType??"text",rawBody:full.body?.content??"",cc:(full.ccRecipients??metadata.ccRecipients??[]).map(r=>r.emailAddress?.address??""),bcc:(full.bccRecipients??metadata.bccRecipients??[]).map(r=>r.emailAddress?.address??""),hasAttachments:full.hasAttachments??metadata.hasAttachments??null}}:{}),
          externalMessageId: internetMessageIdFinal ?? `graph-sent-${metadata.id}`,
          direction: "OUTBOUND",
          from: from?.trim()??"",
          fromName: full.from?.emailAddress?.name ?? metadata.from?.emailAddress?.name ?? null,
          to: toAddress || "",
          subject,
          body: bodyTextValue,
          providerThreadId,
          internetMessageId: internetMessageIdFinal,
          inReplyTo: null,
          references: null,
          receivedAt: new Date(received),
          enquiryId: null,
          enquiryItemId: null,
          supplierId: null,
          buyerId: null,
          buyerEmail: from ?? accountEmail ?? null,
        });
        if (!capture.ok) throw new Error("PROCUREMENT_ORIGINAL_REPLAY_CONFLICT");
        if (capture.duplicate) skipped += 1;
        else processed += 1;
      } catch (error) {
        failed += 1;
        failures.push(error instanceof Error ? error.message : "Message failed.");
      }
    }

    // Only checkpoint an entirely handled page. A partial page replays from
    // the previous checkpoint, so a failed message cannot be skipped.
    if (failed > 0) break;
    if (delta) {
      cursor = delta;
      resumeUrl = null;
    } else if (next) {
      resumeUrl = next;
    }
    url = next ?? null;
  }

  return result();
}

function isProcurementSentMail(message: GraphMessage): boolean {
  const subject = (message.subject ?? "").toLowerCase();
  if (/\brfq\b/.test(subject)) return true;
  if (/\benq-[a-z0-9]/.test(subject)) return true;
  if (/\bquote|quotation|purchase|procurement\b/.test(subject)) return true;
  const headerSubject = message.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === "subject")?.value?.toLowerCase() ?? "";
  return /\brfq\b|\benq-/.test(headerSubject);
}

async function ensureGraphSubscription(
  token: string,
  config: EmailConfig,
): Promise<{
  ok: boolean;
  detail: string;
  id?: string;
  expiresAt?: number;
  pushStatus: "ACTIVE" | "FAILED" | "NOT_CONFIGURED";
}> {
  if (!env.GRAPH_WEBHOOK_CLIENT_STATE) {
    return {
      ok: true,
      detail: "Push notifications are not configured; the mailbox is polled on a schedule.",
      pushStatus: "NOT_CONFIGURED",
    };
  }
  // Delegated shared-mailbox folders cannot use Graph change notifications.
  // This pass only connects the signed-in user's own mailbox.
  const folder = config.folder || env.EMAIL_FOLDER || "inbox";
  const notificationUrl = `${env.APP_URL.replace(/\/$/, "")}/api/webhooks/microsoft`;
  const minutes = Math.min(4200, Math.max(15, env.GRAPH_SUBSCRIPTION_MINUTES));
  const expirationDateTime = new Date(Date.now() + minutes * 60 * 1000).toISOString();
  const organizationId = await requireTenantId();
  const clientState = graphClientState(organizationId, env.GRAPH_WEBHOOK_CLIENT_STATE);

  try {
    if (config.subscriptionId) {
      const current = config.subscriptionExpiresAt ?? 0;
      if (current > Date.now() + 60 * 60 * 1000) {
        return {
          ok: true,
          detail: "Subscription is current.",
          id: config.subscriptionId,
          expiresAt: current,
          pushStatus: "ACTIVE",
        };
      }
      const patch = await graphFetch(
        `https://graph.microsoft.com/v1.0/subscriptions/${encodeURIComponent(config.subscriptionId)}`,
        token,
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expirationDateTime }) },
      );
      if (patch.ok) {
        return {
          ok: true,
          detail: "Subscription renewed.",
          id: config.subscriptionId,
          expiresAt: new Date(expirationDateTime).getTime(),
          pushStatus: "ACTIVE",
        };
      }
      // Fall through and create a new subscription (the old one expired/was removed).
    }

    const response = await graphFetch("https://graph.microsoft.com/v1.0/subscriptions", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl,
        lifecycleNotificationUrl: notificationUrl,
        resource: `/me/mailFolders/${folder}/messages`,
        expirationDateTime,
        clientState,
      }),
    });
    if (!response.ok) {
      const detail = await graphErrorDetail(response);
      return {
        ok: false,
        detail: `Mailbox push notifications could not be enabled (HTTP ${response.status})${detail ? `: ${detail}` : "."} Polling continues.`,
        pushStatus: "FAILED",
      };
    }
    const data = (await response.json()) as { id?: string; expirationDateTime?: string };
    return {
      ok: true,
      detail: "Subscription created.",
      id: data.id,
      expiresAt: data.expirationDateTime ? new Date(data.expirationDateTime).getTime() : undefined,
      pushStatus: "ACTIVE",
    };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : "Graph subscription failed.",
      pushStatus: "FAILED",
    };
  }
}

/**
 * Renews the push channel for whichever mailbox is connected. Called by the
 * worker; a failure is reported in Settings and polling continues meanwhile.
 */
export async function renewEmailSubscriptions(): Promise<{ ok: boolean; detail: string }> {
  if(trialRoute(await requireTenantId())?.mode==="stage")return {ok:true,detail:"Trial uses scoped polling only; no provider subscriptions changed."};
  const provider = await activeEmailProvider();
  if (provider === "none") return { ok: false, detail: "No mailbox is connected." };
  const key = provider === "gmail" ? "GMAIL" : provider === "microsoft365" ? "MICROSOFT365" : "ZOHO_MAIL";
  const integration = await getIntegration(key);
  const config = parseJson<EmailConfig>(integration?.configJson ?? "{}", {});
  const token =
    provider === "gmail"
      ? await getAccessToken("gmail")
      : provider === "microsoft365"
        ? await getAccessToken("microsoft")
        : await getZohoAccessToken();
  if (!token) return { ok: false, detail: "Mailbox authorisation expired. Reconnect the mailbox." };

  if (provider === "zoho") {
    return { ok: true, detail: "Zoho Mail has no push channel to renew; polling is used." };
  }

  if (provider === "gmail") {
    const watch = await ensureGmailWatch(token);
    if (!watch.ok) {
      await saveIntegration({ key, lastError: watch.detail });
      return { ok: false, detail: watch.detail };
    }
    await saveIntegration({
      key,
      status: "CONNECTED",
      config: { watchExpiration: watch.expiration },
      lastError: null,
      markSuccess: true,
    });
    return { ok: true, detail: `Gmail push watch renewed until ${new Date(watch.expiration).toISOString()}.` };
  }

  const subscription = await ensureGraphSubscription(token, config);
  if (!subscription.ok) {
    await saveIntegration({
      key,
      lastError: subscription.detail,
      config: { pushStatus: subscription.pushStatus, pushError: subscription.detail },
    });
    return { ok: false, detail: subscription.detail };
  }
  await saveIntegration({
    key,
    status: "CONNECTED",
    config: {
      subscriptionId: subscription.id,
      subscriptionExpiresAt: subscription.expiresAt,
      pushStatus: subscription.pushStatus,
      pushError: null,
    },
    lastError: null,
    markSuccess: true,
  });
  return { ok: true, detail: subscription.detail };
}

async function syncZoho(token: string, config: EmailConfig, trigger: string, scope?: ZohoMailboxScope): Promise<InternalSyncResult> {
  let processed = 0;
  let skipped = 0;
  let failed = 0;
  const failures: string[] = [];

  const profile = await zohoMailboxProfile(token, scope);
  if (!profile) {
    return {
      ok: false,
      processed,
      skipped,
      failed,
      detail: "Zoho Mail did not return the mailbox identity.",
      nextConfig: config,
    };
  }
  const accountEmail = profile.mailboxEmail;

  const max = env.EMAIL_MAX_MESSAGES_PER_RUN;
  const out = await syncZohoInbox({ token, accountId: profile.accountId, config: config as Record<string, unknown>, maxMessages: max, scope });
  processed = out.processed;
  skipped = out.skipped;
  failed = out.failed;
  failures.push(...out.failures);

  const nextConfig: Partial<EmailConfig> = {
    accountEmail,
    lastSyncAt: new Date().toISOString(),
  };

  const ok = failed === 0 && failures.length === 0;
  return {
    ok,
    processed,
    skipped,
    failed,
    detail: ok
      ? `Checked ${out.scanned} message(s) in Zoho Mail: ${processed} new, ${skipped} already seen.`
      : `Checked ${out.scanned} message(s): ${processed} new, ${skipped} seen, ${failed} failed. ${failures.slice(0, 2).join(" ")}`,
    nextConfig,
    stats: {
      messagesScanned: out.scanned,
      enquiriesCreated: 0,
      supplierReplies: 0,
      messagesIgnored: 0,
      attachmentsProcessed: 0,
      attachmentsFailed: 0,
    },
    initialCompleted: true,
  };
}

export function emailSyncState(configJson: string | null | undefined) {
  const config = parseJson<EmailConfig>(configJson ?? "{}", {});
  return {
    lastSyncAt: config.lastSyncAt ?? null,
    lastSuccessAt: config.lastSuccessAt ?? null,
    lastAttemptedSyncAt: config.lastAttemptedSyncAt ?? null,
    mode: config.mode ?? null,
    watchExpiration: config.watchExpiration ?? null,
    subscriptionExpiresAt: config.subscriptionExpiresAt ?? null,
    pushStatus: config.pushStatus ?? null,
    pushError: config.pushError ?? null,
    syncStatus: config.syncStatus ?? null,
    initialSyncCompleted: config.initialSyncCompleted ?? false,
    initialSyncDays: config.initialSyncDays ?? null,
    autoSyncEnabled: config.autoSyncEnabled !== false,
    folder: config.folder ?? null,
    stats: config.stats ?? {},
    lastError: config.lastError ?? null,
  };
}

/** True unless the owner explicitly paused automatic mailbox processing. */
export async function emailAutoSyncEnabled(): Promise<boolean> {
  const integration = await getIntegration("MICROSOFT365");
  const config = parseJson<EmailConfig>(integration?.configJson ?? "{}", {});
  return config.autoSyncEnabled !== false;
}

/**
 * Owner preferences for the connected Outlook mailbox. Changing the folder or
 * history window invalidates the delta cursor, so the next scan starts a fresh
 * bounded delta. Historical enquiries and attachments are never deleted.
 */
export async function saveOutlookPreferences(input: {
  folder: string;
  initialSyncDays: number;
  autoSyncEnabled: boolean;
}): Promise<{ ok: boolean; detail: string }> {
  const integration = await getIntegration("MICROSOFT365");
  if (!integration || integration.status === "DISCONNECTED" || integration.status === "NOT_CONFIGURED") {
    return { ok: false, detail: "Connect Outlook before changing its settings." };
  }
  const config = parseJson<EmailConfig>(integration.configJson, {});
  const folder = input.folder.trim().slice(0, 120) || "inbox";
  const days = Math.max(1, Math.min(365, Math.round(input.initialSyncDays) || 30));
  const folderChanged = folder !== (config.folder ?? env.EMAIL_FOLDER);
  await saveIntegration({
    key: "MICROSOFT365",
    config: {
      folder,
      initialSyncDays: days,
      autoSyncEnabled: input.autoSyncEnabled,
      ...(folderChanged
        ? { deltaLink: null, graphInboxContinuation: null, subscriptionId: null, subscriptionExpiresAt: null, initialSyncCompleted: false, syncStatus: "CONNECTING" }
        : {}),
    },
  });
  if (folderChanged) {
    // Read the new folder promptly instead of waiting for the next interval.
    await enqueueJob({
      type: JOB_TYPES.SYNC_EMAIL,
      payload: { trigger: "manual" },
      idempotencyKey: `email-folder-change:${Date.now()}`,
      maxAttempts: 3,
    }).catch(() => undefined);
  }
  return {
    ok: true,
    detail: folderChanged
      ? `Now reading the ${folder} folder. The next scan starts fresh.`
      : "Outlook settings saved.",
  };
}
