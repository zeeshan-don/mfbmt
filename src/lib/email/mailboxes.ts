import { env } from "../env";
import { db } from "../db";
import { encryptSecret, tryDecryptSecret } from "../crypto";
import { parseJson, stringifyJson } from "../json";
import { requireTenantId } from "../tenant";
import { getIntegration } from "../integrations/store";

export type MailboxRole = "SALES" | "PROCUREMENT";
export type MailboxProvider = "MICROSOFT365" | "GMAIL" | "ZOHO_MAIL";

export const MAILBOX_ROLES: MailboxRole[] = ["SALES", "PROCUREMENT"];

export type MailboxConfig = {
  /** Gmail incremental history id. */
  historyId?: string;
  /** Graph delta cursor for the inbox folder. */
  deltaLink?: string;
  /** Graph delta cursor for the Sent Items folder. */
  sentDeltaLink?: string;
  subscriptionId?: string;
  subscriptionExpiresAt?: number;
  folder?: string;
  sentFolder?: string;
  accountEmail?: string;
  googleSubject?: string;
  displayName?: string | null;
  grantedScopes?: string[];
  sendingEnabled?: boolean;
  syncStatus?: string;
  initialSyncCompleted?: boolean;
  initialSyncDays?: number;
  lastSyncAt?: string;
  lastSuccessAt?: string;
  lastAttemptedSyncAt?: string;
  lastError?: string | null;
  processedCount?: number;
  mode?: "push" | "poll";
  stats?: Record<string, number>;
  [key: string]: unknown;
};

export type MailboxRow = {
  id: string;
  organizationId: string;
  role: string;
  provider: string;
  address: string;
  displayName: string | null;
  status: string;
  configJson: string;
  secretsJson: string;
  lastError: string | null;
  lastSyncAt: Date | null;
  lastSuccessAt: Date | null;
  updatedAt: Date;
};

export function normalizeMailboxRole(value: string | null | undefined): MailboxRole | null {
  const upper = (value ?? "").trim().toUpperCase();
  return MAILBOX_ROLES.includes(upper as MailboxRole) ? (upper as MailboxRole) : null;
}

export async function listMailboxConnections(): Promise<MailboxRow[]> {
  return db.mailboxConnection.findMany({ orderBy: { role: "asc" } });
}

/** Split mode is enabled as soon as the tenant has any mailbox row. */
export async function isSplitMailboxMode(): Promise<boolean> {
  return (await db.mailboxConnection.count()) > 0;
}

export async function getMailboxConnection(role: MailboxRole): Promise<MailboxRow | null> {
  return db.mailboxConnection.findFirst({ where: { role } });
}

export async function getMailboxConfig(row: Pick<MailboxRow, "configJson">): Promise<MailboxConfig> {
  return parseJson<MailboxConfig>(row.configJson, {});
}

export async function readMailboxSecrets(row: Pick<MailboxRow, "secretsJson">): Promise<Record<string, string>> {
  const encrypted = parseJson<Record<string, string>>(row.secretsJson, {});
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(encrypted)) {
    if (!value) continue;
    const decrypted = tryDecryptSecret(value);
    if (decrypted.ok) secrets[name] = decrypted.value;
  }
  return secrets;
}

type SaveMailboxConnectionInput = {
  role: MailboxRole;
  provider?: MailboxProvider;
  address: string;
  displayName?: string | null;
  status?: string;
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
  lastError?: string | null;
  markSuccess?: boolean;
};

function mailboxConnectionData(input: SaveMailboxConnectionInput, existing: MailboxRow | null) {
  const existingSecrets = parseJson<Record<string, string>>(existing?.secretsJson ?? "{}", {});
  const mergedSecrets = { ...existingSecrets };
  for (const [name, value] of Object.entries(input.secrets ?? {})) {
    if (value) mergedSecrets[name] = encryptSecret(value);
    else delete mergedSecrets[name];
  }
  const mergedConfig = {
    ...parseJson<Record<string, unknown>>(existing?.configJson ?? "{}", {}),
    ...(input.config ?? {}),
  };
  const now = new Date();
  return {
    provider: input.provider ?? existing?.provider ?? "MICROSOFT365",
    address: input.address.trim().toLowerCase(),
    displayName: input.displayName === undefined ? (existing?.displayName ?? null) : input.displayName,
    status: input.status ?? existing?.status ?? "DISCONNECTED",
    configJson: stringifyJson(mergedConfig),
    secretsJson: stringifyJson(mergedSecrets),
    lastError: input.lastError === undefined ? (existing?.lastError ?? null) : input.lastError,
    lastSyncAt: input.status ? now : (existing?.lastSyncAt ?? null),
    lastSuccessAt: input.markSuccess ? now : (existing?.lastSuccessAt ?? null),
  };
}

export async function saveMailboxConnection(input: SaveMailboxConnectionInput): Promise<MailboxRow> {
  const organizationId = await requireTenantId();
  const existing = await db.mailboxConnection.findFirst({ where: { role: input.role } });
  const data = mailboxConnectionData(input, existing);
  if (existing) {
    return db.mailboxConnection.update({ where: { id: existing.id }, data });
  }
  return db.mailboxConnection.create({
    data: { organizationId, role: input.role, ...data },
  });
}

/**
 * A single tenant-wide lock makes the verified Gmail account unique across
 * roles even when two browsers complete OAuth concurrently. The revision guard
 * avoids undoing an owner disconnect or overwriting rotated credentials.
 */
export async function saveGmailOAuthMailboxConnection(input: SaveMailboxConnectionInput & {
  googleSubject: string;
  previous: MailboxRow | null;
}): Promise<"saved" | "changed" | "duplicate"> {
  const organizationId = await requireTenantId();
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`argus:gmail-oauth:${organizationId}`}))`;
    const [existing, other] = await Promise.all([
      tx.mailboxConnection.findFirst({ where: { role: input.role } }),
      tx.mailboxConnection.findFirst({ where: { role: input.role === "SALES" ? "PROCUREMENT" : "SALES" } }),
    ]);
    if (other && (other.address.trim().toLowerCase() === input.address ||
        (other.provider === "GMAIL" &&
         parseJson<MailboxConfig>(other.configJson, {}).googleSubject === input.googleSubject))) {
      return "duplicate";
    }
    const previous = input.previous;
    if (existing?.id !== previous?.id ||
        existing?.provider !== previous?.provider ||
        existing?.status !== previous?.status ||
        existing?.address !== previous?.address ||
        existing?.secretsJson !== previous?.secretsJson ||
        parseJson<MailboxConfig>(existing?.configJson ?? "{}", {}).googleSubject !==
          parseJson<MailboxConfig>(previous?.configJson ?? "{}", {}).googleSubject) {
      return "changed";
    }

    const data = mailboxConnectionData({ ...input, provider: "GMAIL" }, existing);
    if (!existing) {
      await tx.mailboxConnection.create({ data: { organizationId, role: input.role, ...data } });
      return "saved";
    }
    const change = await tx.mailboxConnection.updateMany({
      where: {
        id: existing.id,
        organizationId,
        role: input.role,
        provider: existing.provider,
        address: existing.address,
        status: existing.status,
        updatedAt: existing.updatedAt,
        configJson: existing.configJson,
        secretsJson: existing.secretsJson,
      },
      data: { ...data, updatedAt: new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1)) },
    });
    return change.count === 1 ? "saved" : "changed";
  });
}

type MailboxWorkerPatch = Partial<Pick<MailboxRow, "status" | "configJson" | "secretsJson" | "lastError" | "lastSyncAt" | "lastSuccessAt">>;

/**
 * Background workers can update only the exact role revision they loaded.
 * Explicit owner settings and OAuth use saveMailboxConnection, not this path.
 */
async function updateMailboxWorkerSnapshot(row: MailboxRow, patch: MailboxWorkerPatch): Promise<boolean> {
  if ((row.status !== "CONNECTED" && row.status !== "NEEDS_ATTENTION") ||
      row.organizationId !== await requireTenantId()) return false;
  const updatedAt = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
  const data = { ...patch, updatedAt };
  const result = await db.mailboxConnection.updateMany({
    where: {
      id: row.id,
      organizationId: row.organizationId,
      role: row.role,
      provider: row.provider,
      address: row.address,
      status: row.status,
      updatedAt: row.updatedAt,
      configJson: row.configJson,
      secretsJson: row.secretsJson,
    },
    data,
  });
  if (result.count !== 1) return false;

  // Carry forward only our own successful write. A poll that refreshed its own
  // token can still save the cursor, without adopting somebody else's revision.
  Object.assign(row, data);
  return true;
}

async function saveRefreshedMailboxSecrets(row: MailboxRow, changes: Record<string, string>): Promise<boolean> {
  const encrypted = parseJson<Record<string, string>>(row.secretsJson, {});
  for (const [name, value] of Object.entries(changes)) {
    if (value) encrypted[name] = encryptSecret(value);
  }
  return updateMailboxWorkerSnapshot(row, {
    status: "CONNECTED",
    secretsJson: stringifyJson(encrypted),
  });
}

export async function updateMailboxPollState(input: {
  row: MailboxRow;
  status: string;
  config: Record<string, unknown>;
  lastError?: string | null;
  markSuccess?: boolean;
}): Promise<boolean> {
  const now = new Date();
  return updateMailboxWorkerSnapshot(input.row, {
    status: input.status,
    configJson: stringifyJson({
      ...parseJson<Record<string, unknown>>(input.row.configJson, {}),
      ...input.config,
    }),
    lastError: input.lastError === undefined ? input.row.lastError : input.lastError,
    lastSyncAt: now,
    lastSuccessAt: input.markSuccess ? now : input.row.lastSuccessAt,
  });
}

function providerToSendProvider(provider: string): "gmail" | "microsoft365" | "zoho" | null {
  if (provider === "MICROSOFT365") return "microsoft365";
  if (provider === "GMAIL") return "gmail";
  if (provider === "ZOHO_MAIL") return "zoho";
  return null;
}

async function refreshMicrosoftMailboxToken(
  row: MailboxRow,
  secrets: Record<string, string>,
  force: boolean,
): Promise<{ token: string | null; secrets?: Record<string, string> }> {
  const expiresAt = Number(secrets.EXPIRES_AT ?? 0);
  if (!force && secrets.ACCESS_TOKEN && expiresAt > Date.now() + 60_000) {
    return { token: secrets.ACCESS_TOKEN };
  }
  if (!secrets.REFRESH_TOKEN || !env.MICROSOFT_CLIENT_ID || !env.MICROSOFT_CLIENT_SECRET) {
    return { token: secrets.ACCESS_TOKEN || null };
  }
  const body = new URLSearchParams({
    client_id: env.MICROSOFT_CLIENT_ID,
    client_secret: env.MICROSOFT_CLIENT_SECRET,
    refresh_token: secrets.REFRESH_TOKEN,
    grant_type: "refresh_token",
  });
  const scopes = (secrets.GRANTED_SCOPES ?? parseJson<MailboxConfig>(row.configJson, {}).grantedScopes?.join(" ") ?? "").trim();
  if (scopes) body.set("scope", scopes);
  const response = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(env.MICROSOFT_TENANT_ID || "common")}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      cache: "no-store",
    },
  );
  const tokens = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokens.access_token) {
    await updateMailboxWorkerSnapshot(row, {
      status: "NEEDS_ATTENTION",
      lastError: "Microsoft mailbox authorisation expired. Reconnect this mailbox in Settings.",
    });
    return { token: null };
  }
  const nextSecrets = {
    ACCESS_TOKEN: tokens.access_token,
    REFRESH_TOKEN: tokens.refresh_token ?? secrets.REFRESH_TOKEN,
    EXPIRES_AT: String(Date.now() + (tokens.expires_in ?? 3600) * 1000),
  };
  if (!await saveRefreshedMailboxSecrets(row, nextSecrets)) return { token: null };
  return { token: tokens.access_token, secrets: nextSecrets };
}

/** Returns a valid access token for one mailbox using only its own credentials. */
export async function getMailboxAccessToken(
  row: MailboxRow,
  options: { force?: boolean } = {},
): Promise<string | null> {
  if (row.status !== "CONNECTED" && row.status !== "NEEDS_ATTENTION") return null;
  const secrets = await readMailboxSecrets(row);
  if (row.provider === "MICROSOFT365") {
    const refreshed = await refreshMicrosoftMailboxToken(row, secrets, Boolean(options.force));
    return refreshed.token;
  }
  if (row.provider === "GMAIL") {
    const expiresAt = Number(secrets.EXPIRES_AT ?? 0);
    if (!options.force && secrets.ACCESS_TOKEN && expiresAt > Date.now() + 60_000) return secrets.ACCESS_TOKEN;
    if (!secrets.REFRESH_TOKEN || !env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
      return secrets.ACCESS_TOKEN || null;
    }
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GMAIL_CLIENT_ID,
        client_secret: env.GMAIL_CLIENT_SECRET,
        refresh_token: secrets.REFRESH_TOKEN,
        grant_type: "refresh_token",
      }),
      cache: "no-store",
    });
    const tokens = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!tokens.access_token) return null;
    const updated = await saveRefreshedMailboxSecrets(row, {
      ACCESS_TOKEN: tokens.access_token,
      REFRESH_TOKEN: tokens.refresh_token ?? secrets.REFRESH_TOKEN,
      EXPIRES_AT: String(Date.now() + (tokens.expires_in ?? 3600) * 1000),
    });
    return updated ? tokens.access_token : null;
  }
  return secrets.ACCESS_TOKEN || null;
}

export type ResolvedSendMailbox =
  | { mode: "LEGACY" }
  | {
      mode: "SPLIT";
      ok: true;
      role: MailboxRole;
      provider: "gmail" | "microsoft365" | "zoho";
      providerKey: MailboxProvider;
      address: string;
      token: string;
      sendingEnabled: boolean;
      row: MailboxRow;
    }
  | { mode: "SPLIT"; ok: false; reason: string };

/**
 * Resolves the mailbox that must send one message.
 *
 * In split mode a missing, disconnected or unauthorised role blocks the send
 * with an explicit reason. It never falls back to the other mailbox.
 */
export async function resolveSendMailbox(role?: MailboxRole | null): Promise<ResolvedSendMailbox> {
  const split = await isSplitMailboxMode();
  if (!split) return { mode: "LEGACY" };
  if (!role) {
    return {
      mode: "SPLIT",
      ok: false,
      reason: "This tenant uses split Sales and Procurement mailboxes, but this send has no mailbox role.",
    };
  }
  const row = await getMailboxConnection(role);
  if (!row) {
    return { mode: "SPLIT", ok: false, reason: `The ${role.toLowerCase()} mailbox is not configured. Sending is blocked.` };
  }
  if (row.status !== "CONNECTED") {
    return {
      mode: "SPLIT",
      ok: false,
      reason: `The ${role.toLowerCase()} mailbox (${row.address}) is ${row.status.toLowerCase().replaceAll("_", " ")}. Sending is blocked until it is reconnected.`,
    };
  }
  const provider = providerToSendProvider(row.provider);
  if (!provider) {
    return { mode: "SPLIT", ok: false, reason: `The ${role.toLowerCase()} mailbox has an unsupported provider.` };
  }
  if (!row.address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.address)) {
    return { mode: "SPLIT", ok: false, reason: `The ${role.toLowerCase()} mailbox has no verified address.` };
  }
  if (provider === "gmail") {
    const config = await getMailboxConfig(row);
    if (config?.sendingEnabled !== true || !Array.isArray(config.grantedScopes) ||
      !config.grantedScopes.includes("https://www.googleapis.com/auth/gmail.send") ||
      config.accountEmail?.trim().toLowerCase() !== row.address.trim().toLowerCase()) {
      return {
        mode: "SPLIT",
        ok: false,
        reason: `Email sending is not enabled for the verified ${role.toLowerCase()} Gmail mailbox. Grant Gmail sending for this mailbox in Settings.`,
      };
    }
  }
  // Split Outlook mailboxes have no legacy grant. Validate this role before
  // refreshing credentials or letting either real or recording transport send.
  if (provider === "microsoft365") {
    const config = await getMailboxConfig(row);
    if (config?.sendingEnabled !== true || !Array.isArray(config.grantedScopes) || !config.grantedScopes.includes("Mail.Send")) {
      return {
        mode: "SPLIT",
        ok: false,
        reason: `Email sending is not enabled for the ${role.toLowerCase()} Outlook mailbox. Grant Mail.Send for this mailbox in Settings.`,
      };
    }
  }
  const token = await getMailboxAccessToken(row);
  if (!token) {
    return { mode: "SPLIT", ok: false, reason: `The ${role.toLowerCase()} mailbox needs to be reconnected before sending.` };
  }
  return {
    mode: "SPLIT",
    ok: true,
    role,
    provider,
    providerKey: row.provider as MailboxProvider,
    address: row.address,
    token,
    sendingEnabled: true,
    row,
  };
}

/**
 * Picks the mailbox that owns an inbound reply.
 * In split mode supplier traffic belongs to Procurement and customer traffic
 * to Sales. Unknown senders on a mailbox keep that mailbox identity so a
 * later ambiguous record can be reviewed with its true source.
 */
export function mailboxRoleForMessageKind(kind: "SUPPLIER" | "CUSTOMER"): MailboxRole {
  return kind === "SUPPLIER" ? "PROCUREMENT" : "SALES";
}

/** Routes each outbound document/notification kind to its owning mailbox. */
export function mailboxRoleForOutboundKind(kind: string): MailboxRole {
  const upper = (kind ?? "").toUpperCase();
  if (upper === "CUSTOMER_QUOTE" || upper === "CUSTOMER_INVOICE" || upper === "NOTIFICATION") {
    return "SALES";
  }
  // RFQ_INITIAL, RFQ_AMENDMENT, CLARIFICATION, REMINDER, NEGOTIATION,
  // CUSTOMER_PO (supplier purchase orders) and supplier replies all belong to
  // Procurement.
  return "PROCUREMENT";
}

/** Resolves the sender address for a role, or null in legacy mode. */
export async function mailboxSenderForRole(role: MailboxRole): Promise<string | null> {
  const resolved = await resolveSendMailbox(role);
  return resolved.mode === "SPLIT" && resolved.ok ? resolved.address : null;
}

/** Shows the legacy integration address when split mode has not been enabled. */
export async function legacyMailboxSummary(): Promise<{ provider: string; address: string | null; status: string; lastError: string | null; lastSuccessAt: Date | null } | null> {
  const integrations = await Promise.all([
    getIntegration("MICROSOFT365"),
    getIntegration("GMAIL"),
    getIntegration("ZOHO_MAIL"),
  ]);
  const connected = integrations.find((row) => row?.status === "CONNECTED");
  const row = connected ?? integrations.find((row) => row && row.status !== "NOT_CONFIGURED") ?? null;
  if (!row) return null;
  const config = parseJson<{ accountEmail?: string }>(row.configJson ?? "{}", {});
  return {
    provider: row.key,
    address: config.accountEmail ?? row.accountLabel ?? null,
    status: row.status,
    lastError: row.lastError ?? null,
    lastSuccessAt: row.lastSuccessAt ?? null,
  };
}

/** Returns the tenant's configured address for an approval's mailbox role. */
export async function mailboxAddressForRole(role: MailboxRole): Promise<string | null> {
  if (!(await isSplitMailboxMode())) return null;
  const row = await getMailboxConnection(role);
  return row?.address ?? null;
}

export function mailboxRoleForApprovalType(type: string): MailboxRole {
  return type === "SUPPLIER_PO" ? "PROCUREMENT" : "SALES";
}
