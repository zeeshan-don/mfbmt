import { env } from "../env";
import { getIntegration, saveIntegration, readSecrets, readSecretsDetailed } from "../integrations/store";
import { parseJson } from "../json";
import { requireTenantId } from "../tenant";
import { writeAudit } from "../audit";
import { parseEmailAddress, parseEmailDisplayName } from "../intake/identity";
import { ingestInboundMessage } from "../workflow/enquiry";
import { ingestSupplierReply } from "../workflow/supplierReply";
import { ingestCustomerAcceptanceReply } from "../orders/customerAcceptance";
import { htmlToText } from "../sourcing/pages";
import { assertAllowedUpload } from "../storage";
import { withMutex } from "../concurrency/mutex";
import { enqueueJob } from "../workflow/jobs";
import { JOB_TYPES } from "../constants";
// (no sync internals imported)
// (ingestAttachmentSet is not exported; reimplement minimal inline below.)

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

export async function zohoMailboxProfile(token: string): Promise<{ mailboxEmail: string; accountId: string; displayName: string | null } | null> {
  const integration = await getIntegration("ZOHO_MAIL");
  const config = parseJson<{ accountId?: string; accountEmail?: string; displayName?: string | null }>(integration?.configJson ?? "{}", {});
  if (config.accountId && config.accountEmail) {
    return { mailboxEmail: config.accountEmail, accountId: config.accountId, displayName: config.displayName ?? null };
  }
  const accounts = await zohoAccounts(token);
  if (!accounts.ok || accounts.accounts.length === 0) return null;
  const a = accounts.accounts[0];
  await saveIntegration({
    key: "ZOHO_MAIL",
    config: { accountId: a.accountId, accountEmail: a.emailAddress, displayName: a.displayName ?? null },
  });
  return { mailboxEmail: a.emailAddress, accountId: a.accountId, displayName: a.displayName ?? null };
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

// Minimal inbox sync: list recent messages from Inbox folder and ingest them.
export async function syncZohoInbox(input: {
  token: string;
  accountId: string;
  config: Record<string, unknown>;
  maxMessages: number;
}): Promise<{
  processed: number;
  skipped: number;
  failed: number;
  failures: string[];
  accountEmail: string;
  scanned: number;
}> {
  const out = { processed: 0, skipped: 0, failed: 0, failures: [] as string[], accountEmail: "", scanned: 0 };

  // Find inbox folder id.
  let folderId: string | null = null;
  try {
    const foldersRes = await fetch(`${apiUrl()}/api/accounts/${input.accountId}/folders`, {
      headers: { Authorization: `Zoho-oauthtoken ${input.token}` },
      cache: "no-store",
    });
    if (foldersRes.ok) {
      const fdata = (await foldersRes.json()) as { data?: Array<{ folderId?: string | number; folderName?: string; path?: string }> };
      const inbox = (fdata.data ?? []).find((f) => (f.folderName ?? f.path ?? "").toLowerCase() === "inbox");
      folderId = inbox?.folderId != null ? String(inbox.folderId) : null;
    }
  } catch {
    // fall through
  }

  const listUrl = new URL(`${apiUrl()}/api/accounts/${input.accountId}/messages/view`);
  if (folderId) listUrl.searchParams.set("folderId", folderId);
  listUrl.searchParams.set("limit", String(Math.min(200, input.maxMessages)));
  listUrl.searchParams.set("start", "1");

  let messages: Array<{ messageId?: string | number; subject?: string; fromAddress?: string; receivedTime?: string | number; threadId?: string | number }> = [];
  try {
    const listRes = await fetch(listUrl, {
      headers: { Authorization: `Zoho-oauthtoken ${input.token}` },
      cache: "no-store",
    });
    if (!listRes.ok) {
      const body = await listRes.text().catch(() => "");
      out.failures.push(`Zoho list failed (HTTP ${listRes.status})${body ? `: ${body.slice(0, 300)}` : ""}.`);
      return out;
    }
    const ldata = (await listRes.json()) as { data?: typeof messages };
    messages = ldata.data ?? [];
  } catch (error) {
    out.failures.push(error instanceof Error ? error.message : "Zoho list failed.");
    return out;
  }

  out.scanned = messages.length;

  for (const m of messages.slice(0, input.maxMessages)) {
    const messageId = m.messageId != null ? String(m.messageId) : null;
    if (!messageId) { out.skipped += 1; continue; }
    try {
      // Fetch content
      const contentUrl = folderId
        ? `${apiUrl()}/api/accounts/${input.accountId}/folders/${folderId}/messages/${messageId}/content`
        : `${apiUrl()}/api/accounts/${input.accountId}/messages/${messageId}/content`;
      const cRes = await fetch(contentUrl, {
        headers: { Authorization: `Zoho-oauthtoken ${input.token}` },
        cache: "no-store",
      });
      let bodyTextValue = "";
      let bodyHtml: string | null = null;
      if (cRes.ok) {
        const cdata = (await cRes.json()) as { data?: { content?: string; htmlContent?: string; textContent?: string } };
        bodyHtml = cdata.data?.htmlContent ?? cdata.data?.content ?? null;
        bodyTextValue = cdata.data?.textContent ?? (bodyHtml ? "" : "");
        if (!bodyTextValue && bodyHtml) bodyTextValue = htmlToText(bodyHtml);
      }

      const from = parseEmailAddress(m.fromAddress ?? "");
      if (!from) { out.skipped += 1; continue; }

      // Contact exclusion check
      const { isSenderExcluded } = await import("../workflow/enquiry");
      const exclusion = await isSenderExcluded({ channel: "EMAIL", from });
      if (exclusion.excluded) { out.skipped += 1; continue; }

      const receivedAt = m.receivedTime ? new Date(Number(m.receivedTime)) : new Date();
      const subject = m.subject ?? null;

      const supplierReply = await ingestSupplierReply({
        provider: "ZOHO_MAIL",
        externalMessageId: messageId,
        providerThreadId: m.threadId != null ? String(m.threadId) : null,
        internetMessageId: messageId,
        inReplyTo: null,
        references: null,
        from,
        fromName: parseEmailDisplayName(m.fromAddress ?? ""),
        subject,
        body: bodyTextValue,
        bodyHtml: bodyHtml ? bodyHtml.slice(0, 2 * 1024 * 1024) : null,
        receivedAt,
        attachments: [],
      });
      if (supplierReply.handled) {
        if (supplierReply.duplicate) out.skipped += 1; else out.processed += 1;
        continue;
      }

      const acceptance = await ingestCustomerAcceptanceReply({
        provider: "ZOHO_MAIL",
        externalMessageId: messageId,
        providerThreadId: m.threadId != null ? String(m.threadId) : null,
        internetMessageId: messageId,
        inReplyTo: null,
        references: null,
        from,
        fromName: parseEmailDisplayName(m.fromAddress ?? ""),
        subject,
        body: bodyTextValue,
        bodyHtml: bodyHtml ? bodyHtml.slice(0, 2 * 1024 * 1024) : null,
        receivedAt,
        attachments: [],
      });
      if (acceptance.handled) {
        if (acceptance.duplicate) out.skipped += 1; else out.processed += 1;
        continue;
      }

      const result = await ingestInboundMessage({
        channel: "EMAIL",
        externalMessageId: messageId,
        from,
        fromName: parseEmailDisplayName(m.fromAddress ?? ""),
        subject,
        body: bodyTextValue,
        bodyHtml: bodyHtml ? bodyHtml.slice(0, 2 * 1024 * 1024) : null,
        receivedAt,
        conversationExternalId: m.threadId != null ? String(m.threadId) : null,
        attachments: [],
      });
      if (result.duplicate) out.skipped += 1;
      else if (result.ignored) out.skipped += 1;
      else out.processed += 1;
    } catch (error) {
      out.failed += 1;
      out.failures.push(error instanceof Error ? error.message : "Message failed.");
    }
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
