import { MAX_UPLOAD_MB } from "../env";

/**
 * Minimal Microsoft Graph client.
 *
 * Continuation URLs (`@odata.nextLink`, `@odata.deltaLink`) are opaque: callers
 * must use them exactly as returned. This module only adds bounded retries for
 * throttling and transient failures, a request timeout and safe error text.
 */

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

export const GRAPH_MAX_ATTACHMENTS = 10;
export const GRAPH_MAX_ATTACHMENT_PAGES = 4;
/** Combined attachment budget per message, never above the per-file upload cap times four. */
export const GRAPH_MAX_TOTAL_ATTACHMENT_BYTES = Math.min(MAX_UPLOAD_MB * 4, 40) * 1024 * 1024;

export function graphMessageUrl(path: string): string {
  return `${GRAPH_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Delay for a throttled/transient Graph response. `Retry-After` wins. */
export function graphRetryDelayMs(response: Pick<Response, "headers">, attempt: number): number {
  const retryAfter = response.headers.get("Retry-After");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(60_000, Math.round(seconds * 1000));
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.min(60_000, Math.max(1_000, date - Date.now()));
  }
  return Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt));
}

export function isRetryableGraphStatus(status: number): boolean {
  return status === 429 || status === 503 || status === 504;
}

/** Sanitised Graph error text. Never includes request headers or tokens. */
export async function graphErrorDetail(response: Response): Promise<string> {
  try {
    const data = (await response.clone().json()) as { error?: { code?: string; message?: string } };
    const code = data.error?.code ? `${data.error.code}: ` : "";
    return `${code}${(data.error?.message ?? "").slice(0, 200)}`.trim();
  } catch {
    return "";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type GraphFetchOptions = { attempts?: number; timeoutMs?: number };

/**
 * Fetches a Graph URL with bounded retries. Network errors and HTTP 429/503/504
 * are retried with exponential backoff (or `Retry-After`); other statuses are
 * returned to the caller unchanged so it can handle 401/403/410 precisely.
 */
export async function graphFetch(
  url: string,
  token: string,
  init: RequestInit = {},
  options: GraphFetchOptions = {},
): Promise<Response> {
  const attempts = Math.max(1, Math.min(5, options.attempts ?? 3));
  const timeoutMs = options.timeoutMs ?? 30_000;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.headers ?? {}),
        },
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!isRetryableGraphStatus(response.status) || attempt === attempts - 1) return response;
      await sleep(graphRetryDelayMs(response, attempt));
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) break;
      await sleep(Math.min(30_000, 1_000 * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Microsoft Graph could not be reached.");
}

export type GraphMailboxProfile = {
  id: string;
  displayName: string | null;
  mailboxEmail: string;
  userPrincipalName: string | null;
};

/** The authenticated mailbox identity, as reported by Graph (never user input). */
export async function graphMailboxProfile(token: string): Promise<GraphMailboxProfile> {
  const response = await graphFetch(
    graphMessageUrl("/me?$select=id,displayName,mail,userPrincipalName"),
    token,
  );
  if (!response.ok) {
    throw new Error(`Microsoft Graph identity request failed (HTTP ${response.status}).`);
  }
  const data = (await response.json()) as {
    id?: string;
    displayName?: string;
    mail?: string;
    userPrincipalName?: string;
  };
  const mailboxEmail = (data.mail ?? data.userPrincipalName ?? "").trim();
  if (!data.id || !mailboxEmail) {
    throw new Error("Microsoft Graph returned no mailbox address for this account.");
  }
  return {
    id: data.id,
    displayName: data.displayName ?? null,
    mailboxEmail,
    userPrincipalName: data.userPrincipalName ?? null,
  };
}

export type GraphAttachmentRecord = {
  "@odata.type"?: string;
  id?: string;
  name?: string;
  contentType?: string;
  size?: number;
  isInline?: boolean;
  contentId?: string;
  contentBytes?: string;
};

export type GraphAttachmentResult = {
  attachments: Array<{ filename: string; buffer: Buffer; mimeType: string }>;
  failures: string[];
  unsupported: string[];
  skippedInline: number;
  pages: number;
  rawTransportComplete: boolean;
};

function attachmentSize(attachment: GraphAttachmentRecord): number {
  if (typeof attachment.size === "number" && attachment.size >= 0) return attachment.size;
  const length = attachment.contentBytes?.length ?? 0;
  return Math.ceil((length * 3) / 4);
}

const MAX_BODY_SCAN = 2 * 1024 * 1024;

export function normalizedContentId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const id = raw.trim().replace(/^<([^<>]+)>$/, "$1");
  return id.length > 0 && id.length <= 255 && !/[\s<>\u0000-\u001f\u007f]/.test(id) ? id : null;
}

const BODY_TOKENS = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<([a-z][\w:-]*)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
const QUOTED_CONTAINER = /^(?:gmail_quote|gmail_quote_container|gmail_attr|yahoo_quoted|protonmail_quote|(?:x_)*divrplyfwdmsg|(?:x_)*outlookmessageheader|moz-cite-prefix|appleoriginalcontents)$/i;

/** Only authored CID image sources trigger Graph reads by default. Gmail can
 * request a second scan of all sources to prove a named MIME part is quoted-only. */
export function graphInlineImageReferences(html: string, options: { includeQuoted?: boolean } = {}): { contentIds: string[]; limited: boolean; malformed: boolean } {
  const ids = new Set<string>();
  const scan = html.slice(0, MAX_BODY_SCAN);
  let malformed = false;
  for (const token of scan.matchAll(BODY_TOKENS)) {
    const tag = token[2]?.toLowerCase();
    if (!tag) continue;
    const attributes = [...token[3].matchAll(/(?:^|\s)([^\s="'<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)];
    if (!options.includeQuoted && (tag === "blockquote" || attributes.some((attr) =>
      /^(?:class|id)$/i.test(attr[1]) &&
      (attr[2] ?? attr[3] ?? attr[4] ?? "").split(/\s+/).some((value) => QUOTED_CONTAINER.test(value))))) break;
    if (tag !== "img") continue;
    const source = attributes.find((attr) => attr[1].toLowerCase() === "src");
    const encoded = source?.[2] ?? source?.[3] ?? source?.[4] ?? "";
    if (!/^cid:/i.test(encoded.trim())) continue;
    let decoded: string;
    try { decoded = decodeURIComponent(encoded.trim().slice(4)); } catch { malformed = true; continue; }
    const id = normalizedContentId(decoded);
    if (!id) { malformed = true; continue; }
    if (ids.has(id)) continue;
    if (ids.size >= GRAPH_MAX_ATTACHMENTS) return { contentIds: [...ids], limited: true, malformed };
    ids.add(id);
  }
  return { contentIds: [...ids], limited: html.length > MAX_BODY_SCAN, malformed };
}

/**
 * Downloads file attachments for one message with pagination and hard limits.
 * Item and reference attachments are reported, never silently treated as files.
 * Only inline files referenced by authored CID image tags are read. Returning
 * failures lets the caller retain the email while holding incomplete intake.
 */
export async function downloadGraphAttachments(
  token: string,
  messageId: string,
  referencedContentIds: readonly string[] = [],
): Promise<GraphAttachmentResult> {
  const result: GraphAttachmentResult = {
    attachments: [],
    failures: [],
    unsupported: [],
    skippedInline: 0,
    pages: 0,
    rawTransportComplete: true,
  };

  let url: string | null = graphMessageUrl(
    `/me/messages/${encodeURIComponent(messageId)}/attachments?$top=50`,
  );
  let totalBytes = 0;
  const referenced = new Set(referencedContentIds);
  const seen = new Map<string, GraphAttachmentResult["attachments"][number] | null>();

  while (url && result.pages < GRAPH_MAX_ATTACHMENT_PAGES) {
    let response: Response;
    try {
      const page = new URL(url);
      if (page.origin !== new URL(GRAPH_BASE).origin || page.username || page.password || page.hash) {
        result.failures.push("The attachment list contained an untrusted continuation.");
        break;
      }
      response = await graphFetch(url, token, { redirect: "error" });
    } catch (error) {
      result.failures.push(
        error instanceof Error ? `Attachment list failed: ${error.message}` : "Attachment list failed.",
      );
      break;
    }
    if (!response.ok) {
      result.failures.push(`Attachment list failed (HTTP ${response.status}).`);
      break;
    }
    result.pages += 1;
    const data = await response.json().catch(() => null) as {
      value?: GraphAttachmentRecord[];
      "@odata.nextLink"?: string;
    } | null;
    if (!Array.isArray(data?.value)) {
      result.failures.push("The attachment list was not readable.");
      break;
    }

    let exceededCount = false;
    for (const attachment of data.value) {
      if (!attachment || typeof attachment !== "object") {
        result.failures.push("The attachment list contained an unreadable record.");
        continue;
      }
      const type = attachment["@odata.type"] ?? "";
      const unsupportedType = type === "#microsoft.graph.itemAttachment" || type === "#microsoft.graph.referenceAttachment";
      const cid = normalizedContentId(attachment.contentId);
      const isReferenced = Boolean(cid && referenced.has(cid));
      if (attachment.isInline && !isReferenced && !unsupportedType) {
        result.skippedInline += 1;
        continue;
      }
      if (isReferenced && cid) {
        // Never choose a candidate arbitrarily when the same CID has more than
        // one Graph record, even across pages.
        if (seen.has(cid)) {
          const previous = seen.get(cid);
          if (previous) result.attachments = result.attachments.filter((file) => file !== previous);
          seen.set(cid, null);
          result.failures.push("An inline image matched more than one attachment; no candidate was used.");
          continue;
        }
        seen.set(cid, null);
      }
      if (unsupportedType || (isReferenced && !/^image\//i.test(attachment.contentType ?? ""))) {
        result.unsupported.push(attachment.name ?? (isReferenced ? "Referenced inline image" :
          type.replace("#microsoft.graph.", "").replace("Attachment", " attachment")));
        continue;
      }
      if (typeof attachment.name !== "string" || !attachment.name || typeof attachment.contentBytes !== "string" || !attachment.contentBytes) {
        if (attachment.name || isReferenced) result.failures.push(`${attachment.name ?? "Inline image"}: not a readable file attachment.`);
        continue;
      }
      if (result.attachments.length >= GRAPH_MAX_ATTACHMENTS) {
        if (!exceededCount) result.failures.push(
          `Only the first ${GRAPH_MAX_ATTACHMENTS} attachments of this email were read. Check the remaining files in the original email.`,
        );
        exceededCount = true;
        continue;
      }
      const size = Math.max(attachmentSize(attachment), Math.floor(attachment.contentBytes.length * 3 / 4) -
        (attachment.contentBytes.endsWith("==") ? 2 : attachment.contentBytes.endsWith("=") ? 1 : 0));
      if (size > MAX_UPLOAD_MB * 1024 * 1024) {
        result.failures.push(`${attachment.name}: larger than the ${MAX_UPLOAD_MB} MB limit.`);
        continue;
      }
      if (totalBytes + size > GRAPH_MAX_TOTAL_ATTACHMENT_BYTES) {
        result.failures.push(`${attachment.name}: attachment size limit for one email reached.`);
        continue;
      }
      let buffer: Buffer;
      try {
        buffer = Buffer.from(attachment.contentBytes, "base64");
      } catch {
        result.failures.push(`${attachment.name}: the file content could not be decoded.`);
        continue;
      }
      // Reset-only inert proof requires exact transport bytes even when the
      // normal attachment path accepts a file.
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(attachment.contentBytes) ||
          buffer.toString("base64").replace(/=+$/,"")!==attachment.contentBytes.replace(/=+$/,"") ||
          typeof attachment.size!=="number" || attachment.size!==buffer.length) {
        result.rawTransportComplete=false;
      }
      if (buffer.length === 0 || buffer.length > MAX_UPLOAD_MB * 1024 * 1024) {
        result.failures.push(`${attachment.name}: the file content is empty or too large.`);
        continue;
      }
      if (totalBytes + buffer.length > GRAPH_MAX_TOTAL_ATTACHMENT_BYTES) {
        result.failures.push(`${attachment.name}: attachment size limit for one email reached.`);
        continue;
      }
      totalBytes += buffer.length;
      const file = { filename: attachment.name, buffer, mimeType: attachment.contentType ?? "application/octet-stream" };
      result.attachments.push(file);
      if (isReferenced && cid) seen.set(cid, file);
    }

    url = data["@odata.nextLink"] ?? null;
  }

  if (url && result.pages >= GRAPH_MAX_ATTACHMENT_PAGES) {
    result.failures.push("The attachment list was too long to read completely. Open the email to check it.");
  }

  const missing = [...referenced].filter((id) => !seen.has(id)).length;
  if (missing) result.failures.push(`${missing} referenced inline image(s) were missing from the accessible attachment list.`);
  return result;
}
