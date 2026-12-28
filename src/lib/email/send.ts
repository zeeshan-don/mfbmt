import { env, isDemoMode } from "../env";
import { getAccessToken, microsoftSendingEnabled } from "./oauth";
import { getZohoAccessToken, zohoSendEmail, zohoMailboxProfile, testZohoConnection } from "./zoho";
import { getIntegration, saveIntegration } from "../integrations/store";
import { getCurrentOrganization } from "../organization";
import { outboundRecipientDecision } from "./outbound-guard";
import { resolveSendMailbox, type MailboxRole } from "./mailboxes";
import { isOutlookDailyQuotaRejection } from "./outlookSendError";
import { graphRetryDelayMs } from "./graph";
import { getTenantId } from "../tenant";
import { trialRoute,laneMarked } from "./controlledMailTrial";

export type OutgoingAttachment = { filename: string; content: Buffer; contentType: string };

/** Which mailbox is actually connected, independent of a stale env setting. */
export async function activeEmailProvider(): Promise<"gmail" | "microsoft365" | "zoho" | "none"> {
  const [gmail, microsoft, zoho] = await Promise.all([
    getIntegration("GMAIL"),
    getIntegration("MICROSOFT365"),
    getIntegration("ZOHO_MAIL"),
  ]);
  const gmailReady = gmail?.status === "CONNECTED" && Boolean(env.GMAIL_CLIENT_ID);
  const microsoftReady = microsoft?.status === "CONNECTED" && Boolean(env.MICROSOFT_CLIENT_ID);
  const zohoReady = zoho?.status === "CONNECTED" && Boolean(env.ZOHO_CLIENT_ID);
  if (env.EMAIL_INTAKE_PROVIDER === "gmail" && gmailReady) return "gmail";
  if (env.EMAIL_INTAKE_PROVIDER === "microsoft365" && microsoftReady) return "microsoft365";
  if (env.EMAIL_INTAKE_PROVIDER === "zoho" && zohoReady) return "zoho";
  if (gmailReady) return "gmail";
  if (microsoftReady) return "microsoft365";
  if (zohoReady) return "zoho";
  return "none";
}

import { MAILBOX_CHECK_BODY, MAILBOX_CHECK_SUBJECT, MAILBOX_CHECK_HEADER, isMailboxCheckId } from "./mailboxCheckContent";

function encodeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").slice(0, 900);
}

/**
 * Builds a MIME message. Attachments are base64 encoded; no external dependency
 * is needed for the text + attachments case this app actually sends.
 */
function buildMime(input: {
  from: string;
  to: string;
  subject: string;
  text: string;
  attachments: OutgoingAttachment[];
  inReplyTo?: string;
  references?: string;
  mailboxCheckId?: string;
  internetId?:string;
}): string {
  const boundary = `mfbmt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const headers = [
    `From: ${encodeHeader(input.from)}`,
    `To: ${encodeHeader(input.to)}`,
    `Subject: ${encodeHeader(input.subject)}`,
    "MIME-Version: 1.0",
    "X-Argus-Outbound: true",
  ];
  if(input.internetId)headers.push("Message-ID: "+input.internetId);
  if (input.mailboxCheckId) headers.push(MAILBOX_CHECK_HEADER + ": " + input.mailboxCheckId);
  if (input.inReplyTo) headers.push(`In-Reply-To: ${encodeHeader(input.inReplyTo)}`);
  if (input.references) headers.push(`References: ${encodeHeader(input.references)}`);

  if (input.attachments.length === 0) {
    return [
      ...headers,
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(input.text).toString("base64"),
    ].join("\r\n");
  }

  const parts: string[] = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(input.text).toString("base64"),
  ];

  for (const attachment of input.attachments) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${attachment.contentType}; name="${encodeHeader(attachment.filename)}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${encodeHeader(attachment.filename)}"`,
      "",
      attachment.content.toString("base64"),
    );
  }
  parts.push(`--${boundary}--`, "");
  return parts.join("\r\n");
}

/** Sends through the connected company mailbox. Returns a real error, never a fake success. */
export type SendEmailResult =
  | { ok: true; simulated?: boolean; providerIds?: { messageId?: string; threadId?: string } }
  | {
      ok: false;
      error: string;
      /** True when the provider may have accepted the message despite the error. */
      uncertain?: boolean;
      /** Bounded wait for a confirmed transient throttling rejection. */
      retryAfterMs?: number;
    };

/**
 * Guard against a test run reaching a real supplier or customer. Inert unless
 * E2E_OUTBOUND_MODE is set; production refuses to start with it enabled.
 */
function outboundDecision(to: string) {
  return outboundRecipientDecision(to, env.E2E_OUTBOUND_MODE, env.E2E_OUTBOUND_ALLOWLIST);
}

export async function sendEmail(input: {
  to: string;
  subject: string;
  text: string;
  attachments?: OutgoingAttachment[];
  /** Gmail/Graph thread id to keep the message in the original conversation. */
  threadId?: string;
  /** RFC 5322 Message-ID being replied to (for In-Reply-To header). */
  inReplyTo?: string;
  /** RFC 5322 References header (space-separated Message-IDs). */
  references?: string;
  /** Required role while the tenant has split Sales and Procurement mailboxes. */
  mailboxRole?: MailboxRole | null;
  /** Split sender observed by the caller; this send must not change or drop it. */
  expectedSplitSender?: string;
  controlledSupplierOperation?:string;
  nativeRfqOperation?:import("../procurement/nativeSupplierOperationGate").NativeRfqProviderScope;
  nativeBuyerClarificationOperation?:import("../procurement/nativeBuyerClarification").BuyerClarificationProviderScope;
  mailboxCheckId?: string;
  expectedMailboxCheckProvider?: "gmail" | "microsoft365";
}): Promise<SendEmailResult> {
  let providerSendStarted = false;
  try {
  // In split mode the role's mailbox is resolved first; a disconnected role
  // blocks the send and never falls back to the other mailbox.
  const splitMailbox = await resolveSendMailbox(input.mailboxRole);
  if (splitMailbox.mode === "SPLIT" && !splitMailbox.ok) {
    return { ok: false, error: splitMailbox.reason };
  }
  const trialOrg=splitMailbox.mode==="SPLIT"&&splitMailbox.ok?splitMailbox.row?.organizationId:getTenantId();
  let dualGmailStage=false;
  if (trialOrg?.startsWith("argus-mailtrial-")||process.env.ARGUS_CONTROLLED_MAIL_ROUTE) {
    try { const r=trialRoute(trialOrg??""); if(r?.mode==="stage"&&!(splitMailbox.mode==="SPLIT"&&splitMailbox.ok&&splitMailbox.role===input.mailboxRole&&
      ((splitMailbox.role==="SALES"&&splitMailbox.provider==="gmail"&&splitMailbox.address===r.sales&&input.to===r.buyer)||
      (splitMailbox.role==="PROCUREMENT"&&splitMailbox.provider===(r.procurementProvider==="GMAIL"?"gmail":"microsoft365")&&splitMailbox.address===r.procurement&&input.to===r.supplier))&&
      laneMarked(r,splitMailbox.role,input.subject)))return {ok:false,error:"Unmarked or unauthorized controlled trial envelope; no email sent."}; dualGmailStage=r?.mode==="stage"&&r.procurementProvider==="GMAIL"; }
    catch {return {ok:false,error:"Controlled trial route unavailable; no email sent."};}
  }
  if (input.expectedSplitSender != null && (
    splitMailbox.mode !== "SPLIT" ||
    splitMailbox.address.trim().toLowerCase() !== input.expectedSplitSender.trim().toLowerCase()
  )) {
    return {
      ok: false,
      error: "The configured sender changed. Review and approve the message with the current mailbox before sending.",
    };
  }
  if (input.mailboxCheckId !== undefined && (!isMailboxCheckId(input.mailboxCheckId) || splitMailbox.mode !== "SPLIT" || !splitMailbox.ok ||
      !input.expectedSplitSender || !input.expectedMailboxCheckProvider || input.expectedMailboxCheckProvider !== splitMailbox.provider ||
      input.to.trim().toLowerCase() !== splitMailbox.address.trim().toLowerCase() ||
      input.subject !== MAILBOX_CHECK_SUBJECT || input.text !== MAILBOX_CHECK_BODY ||
      input.attachments?.length || input.threadId || input.inReplyTo || input.references)) {
    return { ok: false, error: "The mailbox delivery check no longer matches the verified self-recipient." };
  }
  const splitToken = splitMailbox.mode === "SPLIT" && splitMailbox.ok ? splitMailbox.token : null;
  // Demo mode is an adapter, not a warning: no provider request is made.
  if (isDemoMode) return { ok: true, simulated: true };
  // Checked before any provider call so a restricted staging run cannot send to
  // an address that is not explicitly allowlisted.
  const outbound = outboundDecision(input.to);
  if (!outbound.allowed) return { ok: false, error: outbound.reason };
  const provider =
    splitMailbox.mode === "SPLIT" && splitMailbox.ok
      ? splitMailbox.provider
      : await activeEmailProvider();
  if (provider === "none") {
    return { ok: false, error: "No company email account is connected. Connect Gmail or Microsoft 365 in Settings." };
  }
  // The sender identifies the company that owns this request. Never fall back
  // to another tenant's mailbox: the integration lookup above is tenant-scoped.
  const organization = await getCurrentOrganization().catch(() => null);
  const fromAddress =
    splitMailbox.mode === "SPLIT" && splitMailbox.ok
      ? splitMailbox.address
      : organization?.email || env.COMPANY_EMAIL_FROM || "me";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.to)) {
    return { ok: false, error: "The recipient email address is not valid." };
  }

  // Set immediately before the provider send request is issued. An exception raised
  // before that point (token lookup, MIME build, local validation) proves the provider
  // never received the message, so it is a safe failure rather than an uncertain send.
    if (provider === "gmail") {
      const token = splitToken ?? await getAccessToken("gmail");
      if (!token) return { ok: false, error: "Gmail needs to be reconnected in Settings." };
      const isRoleGmail = splitMailbox.mode === "SPLIT";
      if (isRoleGmail) {
        try {
          const profile = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
            headers: { Authorization: `Bearer ${token}` },
            cache: "no-store",
            redirect: "error",
          });
          if (!profile.ok) return { ok: false, error: "The verified Gmail sender could not be checked; no email was sent." };
          const identity = (await profile.json()) as { emailAddress?: string };
          if (identity.emailAddress?.trim().toLowerCase() !== fromAddress.trim().toLowerCase()) {
            return { ok: false, error: "Gmail returned a different sender account. Reconnect this mailbox before sending." };
          }
        } catch {
          return { ok: false, error: "The verified Gmail sender could not be checked; no email was sent." };
        }
      }
      // A provider message ID is not an RFC Message-ID. Never pass it off as
      // an RFC reply header or force Gmail into a thread without reply evidence.
      const rfcIds = (value?: string) => value?.match(/<[^<>\s@]+@[^<>\s@]+>/g) ?? [];
      const splitReferences = [...new Set([...rfcIds(input.references), ...rfcIds(input.inReplyTo)])].slice(-20);
      const splitReplyTo = rfcIds(input.inReplyTo).at(-1) ?? splitReferences.at(-1);
      const raw = Buffer.from(
        buildMime({
          from: fromAddress,
          to: input.to,
          subject: input.subject,
          text: input.text,
          attachments: input.attachments ?? [],
          mailboxCheckId: input.mailboxCheckId,
          inReplyTo: isRoleGmail ? splitReplyTo : input.inReplyTo,
          references: isRoleGmail ? splitReferences.join(" ") || undefined : input.references,
        }),
      ).toString("base64url");
      const gmailBody: { raw: string; threadId?: string } = { raw };
      if (input.threadId && (!isRoleGmail || splitReplyTo)) gmailBody.threadId = input.threadId;
      if(input.nativeRfqOperation&&!await(await import("../procurement/nativeSupplierOperationGate")).verifyNativeRfqProviderScope(input.nativeRfqOperation,input.to,fromAddress,input.subject,input.text))return {ok:false,error:"The native RFQ recipient or source evidence changed; no email was sent."};
      if(input.nativeBuyerClarificationOperation&&!await(await import("../procurement/nativeBuyerClarification")).verifyNativeBuyerClarificationProviderScope(input.nativeBuyerClarificationOperation!,input.to,fromAddress,input.subject,input.text))return {ok:false,error:"Buyer clarification authority changed; no mail was sent."};
      providerSendStarted = true;
      const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(gmailBody),
      });
      if (!response.ok) {
        const detail = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
        return {
          ok: false,
          error: detail.error?.message ?? `Gmail returned HTTP ${response.status}.`,
          // A 5xx or gateway timeout can mean the message was accepted before
          // the error response; that outcome must not be retried blindly.
          uncertain: response.status >= 500 || response.status === 408,
        };
      }
      const data = (await response.json().catch(() => ({}))) as { id?: string; threadId?: string };
      if(dualGmailStage&&(!data||typeof data.id!=="string"||typeof data.threadId!=="string"||
        !/^[A-Za-z0-9_+=-]{1,512}$/.test(data.id)||!/^[A-Za-z0-9_+=-]{1,512}$/.test(data.threadId))){
        return {ok:false,uncertain:true,error:"Gmail may have accepted the controlled trial message, but its exact message and thread identifiers were not verified. Do not resend automatically."};
      }
      return { ok: true, providerIds: { messageId: data.id, threadId: data.threadId } };
    }

    // Connecting a mailbox does not authorise sending. Mail.Send is a separate consent.
    const sendingAllowed =
      splitMailbox.mode === "SPLIT" && splitMailbox.ok
        ? splitMailbox.sendingEnabled
        : await microsoftSendingEnabled();
    if (!sendingAllowed) {
      return {
        ok: false,
        error:
          "Email sending is not enabled for this Outlook mailbox. Enable it in Settings, then choose the sending permission.",
      };
    }
    const token = splitToken ?? await getAccessToken("microsoft");
    if (!token) return { ok: false, error: "Microsoft 365 needs to be reconnected in Settings." };

    if (input.mailboxCheckId||input.controlledSupplierOperation) {
      try {
        const response = await fetch("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName", {
          headers: { Authorization: "Bearer " + token }, cache: "no-store", redirect: "error",
        });
        const profile = response.ok ? await response.json() as { mail?: string; userPrincipalName?: string } : null;
        const address = profile?.mail?.trim() || profile?.userPrincipalName?.trim();
        if (address?.toLowerCase() !== fromAddress.trim().toLowerCase()) {
          return { ok: false, error: "Outlook could not verify the expected sender for this check; no email was sent." };
        }
      } catch {
        return { ok: false, error: "Outlook could not verify the expected sender for this check; no email was sent." };
      }
    }

    // Send as MIME (base64-encoded RFC 822) instead of JSON. The JSON path
    // caps internetMessageHeaders at 5 entries, which Microsoft rejects with
    // "Maximum number of headers in one message should be less than or equal
    // to 5". MIME carries In-Reply-To/References (and any other headers)
    // inside the message body and is not subject to that cap.
    const started=Date.now(),controlled=input.controlledSupplierOperation,mid=controlled?(await import("./ownedSentItem")).outboundInternetId(controlled,fromAddress,input.to,input.subject,input.text):null;
    if(controlled&&(!mid||!input.expectedSplitSender||input.mailboxRole!=="PROCUREMENT"))return {ok:false,error:"Controlled Procurement operation was not pinned."};
    const mime = buildMime({
      ...(mid?{internetId:mid}:{}),
      from: fromAddress,
      to: input.to,
      subject: input.subject,
      text: input.text,
      attachments: input.attachments ?? [],
      mailboxCheckId: input.mailboxCheckId,
      inReplyTo: input.inReplyTo,
      references: input.references,
    });
    const base64Mime = Buffer.from(mime).toString("base64");
    if(input.nativeRfqOperation&&!await(await import("../procurement/nativeSupplierOperationGate")).verifyNativeRfqProviderScope(input.nativeRfqOperation,input.to,fromAddress,input.subject,input.text))return {ok:false,error:"The native RFQ recipient or source evidence changed; no email was sent."};
    if(input.nativeBuyerClarificationOperation&&!await(await import("../procurement/nativeBuyerClarification")).verifyNativeBuyerClarificationProviderScope(input.nativeBuyerClarificationOperation!,input.to,fromAddress,input.subject,input.text))return {ok:false,error:"Buyer clarification authority changed; no mail was sent."};
    providerSendStarted = true;
    const response = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
      body: base64Mime,
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => ""));
      let message = detail;
      try {
        const parsed = JSON.parse(detail) as { error?: { message?: string } };
        if (parsed?.error?.message) message = parsed.error.message;
      } catch {
        // body was not JSON; keep raw text
      }
      if (response.status === 401 || response.status === 403) {
        // Some Outlook quota denials use a permission-shaped response. The
        // confirmed daily cap isn't a request to modify mailbox authorization.
        if (isOutlookDailyQuotaRejection(message)) return { ok:false, error:message };
        if (!input.mailboxCheckId) await saveIntegration({
          key: "MICROSOFT365",
          config: { sendingEnabled: false },
          lastError: "Microsoft no longer permits sending from this mailbox. Grant the sending permission again in Settings.",
        }).catch(() => undefined);
        return {
          ok: false,
          error: "Microsoft no longer permits sending from this mailbox. Enable email sending again in Settings.",
        };
      }
      return {
        ok: false,
        error: message || `Microsoft Graph returned HTTP ${response.status}.`,
        uncertain: response.status >= 500 || response.status === 408,
        ...(response.status === 429 && !isOutlookDailyQuotaRejection(message)
          ? { retryAfterMs: Math.max(30_000, graphRetryDelayMs(response, 0)) }
          : {}),
      };
    }
    if(mid){const ids=await (await import("./ownedSentItem")).confirmOwnedSentItem(token,mid,fromAddress,input.to,input.subject,input.text,started);return ids?{ok:true,providerIds:ids}:{ok:false,uncertain:true,error:"Outlook accepted the request but the exact Sent Item has not been observed. Do not resend automatically."};}
    return { ok: true };

  if (provider === "zoho") {
    const token = splitToken ?? await getZohoAccessToken();
    if (!token) return { ok: false, error: "Zoho Mail needs to be reconnected in Settings." };
    const profile = await zohoMailboxProfile(token as string);
    if (!profile) return { ok: false, error: "Zoho Mail needs to be reconnected in Settings." };
    const nativeRfqOperation=input.nativeRfqOperation;
    if(nativeRfqOperation&&!await(await import("../procurement/nativeSupplierOperationGate")).verifyNativeRfqProviderScope(nativeRfqOperation!,input.to,fromAddress,input.subject,input.text))return {ok:false,error:"The native RFQ recipient or source evidence changed; no email was sent."};
    if(input.nativeBuyerClarificationOperation&&!await(await import("../procurement/nativeBuyerClarification")).verifyNativeBuyerClarificationProviderScope(input.nativeBuyerClarificationOperation!,input.to,fromAddress,input.subject,input.text))return {ok:false,error:"Buyer clarification authority changed; no mail was sent."};
    providerSendStarted = true;
    const result = await zohoSendEmail({
      token: token as string,
      accountId: (profile as { accountId: string }).accountId,
      from: fromAddress,
      to: input.to,
      subject: input.subject,
      text: input.text,
      inReplyTo: input.inReplyTo,
      references: input.references,
    });
    if (!result.ok) return { ok: false, error: (result as { error: string }).error, uncertain: (result as { uncertain?: boolean }).uncertain };
    return { ok: true, providerIds: { messageId: (result as { messageId?: string }).messageId } };
  }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Email send failed.";
    // A local guard that refused the request before any provider accepted it may
    // mark its error with preProviderSendFailure = true; that is also a safe failure.
    const preProvider = !providerSendStarted || (typeof error === "object" && error !== null && (error as { preProviderSendFailure?: unknown }).preProviderSendFailure === true);
    if (preProvider) return { ok: false, error: message + " No email was sent." };
    return {
      ok: false,
      error: message,
      uncertain: true,
    };
  }
}

export async function testEmailConnection(): Promise<{ ok: boolean; detail: string; account?: string }> {
  const provider = await activeEmailProvider();
  if (provider === "none") {
    return {
      ok: false,
      detail: "No mailbox is connected. Connect Gmail or Microsoft 365, or use the forwarding endpoint.",
    };
  }
  if (provider === "gmail") {
    const token = await getAccessToken("gmail");
    if (!token) return { ok: false, detail: "Gmail is not connected or its authorisation expired." };
    const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { ok: false, detail: `Gmail returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}.` };
    }
    const profile = (await response.json()) as { emailAddress?: string };
    return { ok: true, detail: `Connected to ${profile.emailAddress ?? "the mailbox"}.`, account: profile.emailAddress };
  }
  if (provider === "zoho") {
    return testZohoConnection();
  }
  const token = await getAccessToken("microsoft");
  if (!token) return { ok: false, detail: "Microsoft 365 is not connected or its authorisation expired." };
  const response = await fetch("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return { ok: false, detail: `Microsoft Graph returned HTTP ${response.status}.` };
  const profile = (await response.json()) as { mail?: string; userPrincipalName?: string };
  const account = profile.mail ?? profile.userPrincipalName ?? null;
  const sending = await microsoftSendingEnabled();
  return {
    ok: true,
    detail: `Connected to ${account ?? "the mailbox"}. ${
      sending ? "Email sending is enabled." : "Email sending is not enabled (read-only connection)."
    }`,
    account: account ?? undefined,
  };
}
