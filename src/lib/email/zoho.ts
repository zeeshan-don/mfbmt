import { env } from "../env";
import { getIntegration, saveIntegration, readSecretsDetailed } from "../integrations/store";
import { parseJson } from "../json";
import { requireTenantId } from "../tenant";
import { parseEmailAddress, parseEmailDisplayName } from "../intake/identity";
import { ingestInboundMessage } from "../workflow/enquiry";
import { db } from "../db";
import { retainParkedProcurementMail, retainedSourceDigest } from "../procurement/retiredInbound";
import { createHash } from "node:crypto";

export function zohoConfigured(): boolean {
  return Boolean(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET);
}

function accountsUrl(): string {
  return env.ZOHO_ACCOUNTS_URL.replace(/\/$/, "");
}

function apiUrl(): string {
  return env.ZOHO_API_URL.replace(/\/$/, "");
}

export function zohoRedirectUri(): string {
  const configured = (env.ZOHO_REDIRECT_URI ?? "").trim();
  if (configured) return configured;
  return `${(env.APP_URL ?? "").replace(/\/+$/, "")}/api/integrations/zoho/callback`;
}

export function zohoAuthorizeUrl(input: { state: string; loginHint?: string | null }): string {
  const url = new URL(`${accountsUrl()}/oauth/v2/auth`);
  url.searchParams.set("client_id", env.ZOHO_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", zohoRedirectUri());
  url.searchParams.set("scope", "ZohoMail.messages.ALL,ZohoMail.accounts.READ");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", input.state);
  const hint = (input.loginHint ?? "").trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hint)) url.searchParams.set("login_hint", hint);
  return url.toString();
}

type ZohoTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  api_domain?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};

async function requestZohoToken(body: Record<string, string>): Promise<ZohoTokenResponse> {
  const response = await fetch(`${accountsUrl()}/oauth/v2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
    cache: "no-store",
  });
  return (await response.json()) as ZohoTokenResponse;
}

export async function exchangeZohoCode(code: string): Promise<
  | { ok: true; accountEmail: string; accountId: string; displayName: string | null }
  | { ok: false; error: string }
> {
  const tokens = await requestZohoToken({
    code,
    client_id: env.ZOHO_CLIENT_ID,
    client_secret: env.ZOHO_CLIENT_SECRET,
    redirect_uri: zohoRedirectUri(),
    grant_type: "authorization_code",
  });
  if (!tokens.access_token) {
    return { ok: false, error: tokens.error_description ?? tokens.error ?? "Token exchange failed." };
  }

  // Fetch account list to get accountId + email.
  const accounts = await zohoAccounts(tokens.access_token);
  if (!accounts.ok || accounts.accounts.length === 0) {
    return { ok: false, error: accounts.ok ? "No Zoho Mail account found." : accounts.error };
  }
  const account = accounts.accounts[0];

  await saveIntegration({
    key: "ZOHO_MAIL",
    status: "CONNECTED",
    accountLabel: account.emailAddress,
    lastError: null,
    markSuccess: true,
    secrets: {
      ACCESS_TOKEN: tokens.access_token,
      REFRESH_TOKEN: tokens.refresh_token ?? "",
      EXPIRES_AT: String(Date.now() + (tokens.expires_in ?? 3600) * 1000),
    },
    config: {
      provider: "zoho",
      accountEmail: account.emailAddress,
      accountId: account.accountId,
      displayName: account.displayName ?? null,
      apiDomain: tokens.api_domain ?? apiUrl(),
    },
  });

  return { ok: true, accountEmail: account.emailAddress, accountId: account.accountId, displayName: account.displayName ?? null };
}

type ZohoAccount = { accountId: string; emailAddress: string; displayName?: string | null };

async function zohoAccounts(token: string): Promise<{ ok: true; accounts: ZohoAccount[] } | { ok: false; error: string }> {
  try {
    const response = await fetch(`${apiUrl()}/api/accounts`, {
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
      cache: "no-store",
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { ok: false, error: `Zoho accounts request failed (HTTP ${response.status})${body ? `: ${body.slice(0, 300)}` : ""}.` };
    }
    const data = (await response.json()) as { data?: Array<{ accountId?: string | number; emailAddress?: string; displayName?: string }> };
    const accounts: ZohoAccount[] = (data.data ?? [])
      .filter((a) => a.accountId && a.emailAddress)
      .map((a) => ({ accountId: String(a.accountId), emailAddress: a.emailAddress!, displayName: a.displayName ?? null }));
    return { ok: true, accounts };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Zoho accounts request failed." };
  }
}

export async function getZohoAccessToken(): Promise<string | null> {
  const detailed = await readSecretsDetailed("ZOHO_MAIL");
  if (detailed.failed.length > 0) {
    await saveIntegration({ key: "ZOHO_MAIL", status: "NEEDS_ATTENTION", lastError: "Stored Zoho credentials could not be decrypted." });
    return null;
  }
  const secrets = detailed.secrets;
  const expiresAt = Number(secrets.EXPIRES_AT ?? 0);
  if (secrets.ACCESS_TOKEN && expiresAt > Date.now() + 60_000) return secrets.ACCESS_TOKEN;
  if (!secrets.REFRESH_TOKEN) {
    if (secrets.ACCESS_TOKEN) return secrets.ACCESS_TOKEN;
    await saveIntegration({ key: "ZOHO_MAIL", status: "NEEDS_ATTENTION", lastError: "Zoho authorisation is missing. Reconnect Zoho Mail in Settings." });
    return null;
  }
  const tokens = await requestZohoToken({
    refresh_token: secrets.REFRESH_TOKEN,
    client_id: env.ZOHO_CLIENT_ID,
    client_secret: env.ZOHO_CLIENT_SECRET,
    grant_type: "refresh_token",
  });
  if (!tokens.access_token) {
    await saveIntegration({ key: "ZOHO_MAIL", status: "NEEDS_ATTENTION", lastError: "Zoho session expired. Reconnect Zoho Mail in Settings." });
    return null;
  }
  await saveIntegration({
    key: "ZOHO_MAIL",
    status: "CONNECTED",
    secrets: {
      ACCESS_TOKEN: tokens.access_token,
      REFRESH_TOKEN: tokens.refresh_token ?? secrets.REFRESH_TOKEN,
      EXPIRES_AT: String(Date.now() + (tokens.expires_in ?? 3600) * 1000),
    },
  });
  return tokens.access_token;
}

type ZohoIdentity = { accountId: string; accountEmail: string };
export type ZohoMailboxScope = { connectionId: string; role: "SALES" | "PROCUREMENT"; address: string };
export type ZohoRetentionReceipt = { v:1; accountDigest:string; connectionId:string|null; nativeId:string; packetDigest:string; complete:boolean };
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const providerId = (value: unknown): string | null => {
  const v = typeof value === "string" ? value : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : null;
  return v && /^[A-Za-z0-9_-]{1,256}$/.test(v) ? v : null;
};
const configuredIdentity = (config: Record<string, unknown>): ZohoIdentity | null => {
  const accountId = providerId(config.accountId);
  const accountEmail = typeof config.accountEmail === "string" ? parseEmailAddress(config.accountEmail) : "";
  return accountId && accountEmail ? { accountId, accountEmail } : null;
};

async function currentZohoIdentity(scope?: ZohoMailboxScope): Promise<ZohoIdentity | null> {
  const org = await requireTenantId();
  if (scope) {
    const row = await db.mailboxConnection.findFirst({ where: {
      organizationId: org, id: scope.connectionId, role: scope.role, provider: "ZOHO_MAIL",
      address: { equals: scope.address, mode: "insensitive" }, status: { in: ["CONNECTED", "NEEDS_ATTENTION"] },
    }, select: { configJson: true, address: true } });
    const identity = configuredIdentity(parseJson<Record<string, unknown>>(row?.configJson, {}));
    return identity && row && identity.accountEmail === parseEmailAddress(row.address) ? identity : null;
  }
  const integration = await getIntegration("ZOHO_MAIL");
  if (!integration || !["CONNECTED", "NEEDS_ATTENTION"].includes(integration.status)) return null;
  return configuredIdentity(parseJson<Record<string, unknown>>(integration.configJson, {}));
}

export async function zohoMailboxProfile(token: string, scope?: ZohoMailboxScope): Promise<{ mailboxEmail: string; accountId: string; displayName: string | null } | null> {
  const expected = await currentZohoIdentity(scope);
  if (!expected) return null; // Do not select an arbitrary provider account.
  const accounts = await zohoAccounts(token);
  if (!accounts.ok) return null;
  const matches = accounts.accounts.filter(a => a.accountId === expected.accountId && parseEmailAddress(a.emailAddress) === expected.accountEmail);
  if (matches.length !== 1 || accounts.accounts.filter(a => a.accountId === expected.accountId || parseEmailAddress(a.emailAddress) === expected.accountEmail).length !== 1) return null;
  return { mailboxEmail: expected.accountEmail, accountId: expected.accountId, displayName: matches[0].displayName ?? null };
}

export type ZohoSendResult = { ok: true; messageId?: string } | { ok: false; error: string; uncertain?: boolean };

export async function zohoSendEmail(input: {
  token: string;
  accountId: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
}): Promise<ZohoSendResult> {
  try {
    const response = await fetch(`${apiUrl()}/api/accounts/${input.accountId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Zoho-oauthtoken ${input.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        fromAddress: input.from,
        toAddress: input.to,
        subject: input.subject,
        content: input.text,
        mailFormat: "plaintext",
      }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return {
        ok: false,
        error: body ? body.slice(0, 300) : `Zoho returned HTTP ${response.status}.`,
        uncertain: response.status >= 500 || response.status === 408,
      };
    }
    const data = (await response.json().catch(() => ({}))) as { data?: { messageId?: string } };
    return { ok: true, messageId: data.data?.messageId };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Zoho send failed.", uncertain: true };
  }
}

/** Inbox retention for the existing Zoho connector. No native case authority
 * is inferred from a legacy account or Zoho's numeric message/thread IDs.
 * The adapter has no original-attachment download or RFC parent proof.
 */
export async function syncZohoInbox(input: {
  token: string;
  accountId: string;
  config: Record<string, unknown>;
  maxMessages: number;
  scope?: ZohoMailboxScope;
}): Promise<{ processed: number; skipped: number; failed: number; failures: string[]; accountEmail: string; scanned: number }> {
  const out = { processed: 0, skipped: 0, failed: 0, failures: [] as string[], accountEmail: "", scanned: 0 };
  const fail = (reason: string) => { out.failed++; out.failures.push(reason); };
  const profile = await zohoMailboxProfile(input.token, input.scope);
  const declared = configuredIdentity(input.config);
  if (!profile || !declared || profile.accountId !== input.accountId || declared.accountId !== profile.accountId || declared.accountEmail !== profile.mailboxEmail) {
    fail("Zoho mailbox identity is not verified for this connection."); return out;
  }
  out.accountEmail = profile.mailboxEmail;
  const root = `${apiUrl()}/api/accounts/${encodeURIComponent(profile.accountId)}`;
  const get = (url: string | URL) => fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${input.token}` }, cache: "no-store", redirect: "error" });
  let folderId: string | null = null;
  try {
    const res = await get(root + "/folders");
    if (!res.ok) { fail(`Zoho Inbox lookup failed (HTTP ${res.status}).`); return out; }
    const data = await res.json() as { data?: Array<{ folderId?: unknown; folderName?: string; path?: string }> };
    const inbox = (data.data ?? []).filter(f => (f.folderName ?? f.path ?? "").toLowerCase() === "inbox");
    if (inbox.length === 1) folderId = providerId(inbox[0].folderId);
  } catch { fail("Zoho Inbox lookup failed."); return out; }
  if (!folderId) { fail("Zoho did not return one verified Inbox folder."); return out; }
  const listUrl = new URL(root + "/messages/view");
  listUrl.searchParams.set("folderId", folderId);
  listUrl.searchParams.set("limit", String(Math.max(1, Math.min(200, Math.floor(input.maxMessages)))));
  listUrl.searchParams.set("start", "1");
  type ZohoMessage = { messageId?: unknown; subject?: string; fromAddress?: string; toAddress?: string; receivedTime?: unknown; threadId?: unknown; hasAttachment?: unknown; folderId?: unknown };
  let messages: ZohoMessage[];
  try {
    const res = await get(listUrl);
    if (!res.ok) { fail(`Zoho message list failed (HTTP ${res.status}).`); return out; }
    const data = await res.json() as { data?: ZohoMessage[] };
    if (!Array.isArray(data.data)) { fail("Zoho message list was incomplete."); return out; }
    messages = data.data;
  } catch { fail("Zoho message list could not be read."); return out; }
  out.scanned = messages.length;
  for (const m of messages.slice(0, input.maxMessages)) {
    const nativeId = providerId(m.messageId), from = parseEmailAddress(m.fromAddress);
    const stamp = typeof m.receivedTime === "string" && /^\d+$/.test(m.receivedTime) ? Number(m.receivedTime) : m.receivedTime;
    if (!nativeId || !from || typeof stamp !== "number" || !Number.isSafeInteger(stamp) || stamp<=0 || stamp>Date.now() ||
        (m.folderId!=null&&providerId(m.folderId)!==folderId) || (m.threadId!=null&&!providerId(m.threadId))) {
      fail("Zoho message has no verified native identity, sender, folder or receipt time."); continue;
    }
    const receivedAt = new Date(stamp);
    if (!Number.isFinite(receivedAt.getTime())) { fail("Zoho message receipt time is invalid."); continue; }
    try {
      const { isSenderExcluded } = await import("../workflow/enquiry");
      if ((await isSenderExcluded({ channel:"EMAIL", from })).excluded) { out.skipped++; continue; }
      const res = await get(root+`/folders/${encodeURIComponent(folderId)}/messages/${encodeURIComponent(nativeId)}/content`);
      if (!res.ok) { fail(`Zoho message content unavailable (HTTP ${res.status}); receipt not acknowledged.`); continue; }
      const response = await res.json() as { data?: { messageId?: unknown; content?: unknown; htmlContent?: unknown; textContent?: unknown } };
      const data = response.data;
      if (!data || (data.messageId!=null&&providerId(data.messageId)!==nativeId) ||
          ![data.textContent,data.htmlContent,data.content].some(v=>typeof v==="string")) {
        fail("Zoho message content was incomplete; receipt not acknowledged."); continue;
      }
      const body = typeof data.textContent==="string" ? data.textContent : "";
      const html = typeof data.htmlContent==="string" ? data.htmlContent : typeof data.content==="string" ? data.content : null;
      // Only an explicit provider statement of no attachments can establish a text-only packet.
      // This adapter has no file transfer endpoint; do not silently assert an empty manifest.
      const noFiles = m.hasAttachment===false || m.hasAttachment===0 || m.hasAttachment==="0" || m.hasAttachment==="false";
      // The connector cannot retain a lossless rich original. Its parsed
      // body is useful correspondence, but is not a complete native packet.
      const incomplete = !noFiles || html!==null || body.length>20_000;
      const binding = await currentZohoIdentity(input.scope);
      if (!binding || binding.accountId!==profile.accountId || binding.accountEmail!==profile.mailboxEmail) {
        fail("Zoho mailbox connection changed during sync; receipt not acknowledged."); continue;
      }
      const thread = providerId(m.threadId);
      const envelope = { provider:"ZOHO_MAIL" as const, externalMessageId:nativeId, providerNativeReplyId:nativeId,
        nativeConnectionId:input.scope?.connectionId??null, providerThreadId:thread,
        internetMessageId:null, inReplyTo:null, references:null, from,
        fromName:parseEmailDisplayName(m.fromAddress??""), subject:m.subject??null, body, bodyHtml:html,
        receivedAt, providerReceivedAt:receivedAt, attachments:[], attachmentFetchIncomplete:incomplete,
        sourcePacketComplete:!incomplete, mailboxRole:input.scope?.role??null, mailboxAddress:profile.mailboxEmail };
      const receipt:ZohoRetentionReceipt={v:1,accountDigest:hash(JSON.stringify([profile.accountId,profile.mailboxEmail])),
        connectionId:input.scope?.connectionId??null,nativeId,packetDigest:hash(JSON.stringify([retainedSourceDigest(envelope),parseEmailAddress(m.toAddress)])),complete:!incomplete};
      // Procurement-only correspondence is retained but never submitted to the
      // historical matcher. Sales/new single-account mail takes ordinary intake:
      // Argus's V2 reader will hold Zoho until a supported native origin exists.
      const result = input.scope?.role==="PROCUREMENT"
        ? await retainParkedProcurementMail({...envelope,zohoRetentionReceipt:receipt},null,"Zoho correspondence retained; native RFQ reply and original-file verification are not available for this connector.")
        : await ingestInboundMessage({channel:"EMAIL",externalMessageId:nativeId,from,fromName:envelope.fromName,
            to:parseEmailAddress(m.toAddress)||null,subject:envelope.subject,body,bodyHtml:html,receivedAt,
            conversationExternalId:thread,attachments:[],attachmentFetchIncomplete:incomplete,zohoRetentionReceipt:receipt});
      if (incomplete) { fail("Zoho original attachment manifest or body is incomplete; the available source is retained and the receipt is not acknowledged as complete."); continue; }
      if (result.ignored) { out.skipped++; continue; }
      // Existing old native IDs are not evidence that the same account/body
      // was retained, especially in a split mailbox workspace. Preserve the
      // first stored packet and fail affected re-deliveries rather than swap
      // origins or claim a successful receipt for a different account.
      const stored=await db.message.findFirst({where:{organizationId:await requireTenantId(),id:result.messageId,channel:"EMAIL",externalMessageId:nativeId},select:{
        body:true,bodyHash:true,bodyRetained:true,receivedAt:true,fromAddress:true,subject:true,rawMeta:true,conversation:{select:{externalId:true}},attachments:{select:{id:true}},
      }});
      const old=parseJson<{zohoRetentionReceipt?:ZohoRetentionReceipt}>(stored?.rawMeta,{}).zohoRetentionReceipt;
      if(!stored?.bodyRetained||stored.body!==body||stored.bodyHash!==hash(body)||stored.receivedAt.valueOf()!==receivedAt.valueOf()||
          stored.fromAddress!==from||stored.subject!==envelope.subject||stored.conversation.externalId!==(thread??from)||
          stored.attachments.length!==0||!old||JSON.stringify(old)!==JSON.stringify(receipt)) {
        fail("Zoho receipt differs from the retained account or original; no acknowledgment was recorded.");continue;
      }
      if (result.duplicate) out.skipped++; else out.processed++;
    } catch { fail("Zoho message retention failed; receipt not acknowledged."); }
  }
  return out;
}

export async function testZohoConnection(): Promise<{ ok: boolean; detail: string; account?: string }> {
  const token = await getZohoAccessToken();
  if (!token) return { ok: false, detail: "Zoho Mail is not connected or its authorisation expired." };
  const profile = await zohoMailboxProfile(token);
  if (!profile) return { ok: false, detail: "Zoho Mail did not return the mailbox identity." };
  return { ok: true, detail: `Connected to ${profile.mailboxEmail}.`, account: profile.mailboxEmail };
}

export async function disconnectZoho(): Promise<void> {
  await saveIntegration({
    key: "ZOHO_MAIL",
    status: "DISCONNECTED",
    accountLabel: null,
    lastError: null,
    markSuccess: false,
    secrets: { ACCESS_TOKEN: "", REFRESH_TOKEN: "", EXPIRES_AT: "" },
    config: { accountEmail: null, accountId: null, displayName: null },
  });
}
