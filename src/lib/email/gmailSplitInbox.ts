export type GmailSplitContinuation = {
  account: string;
  subject: string | null;
  query: string;
  base: string | null;
  upper: string;
  mode: "list" | "history";
  token: string | null;
  pending: string[];
  next: string | null;
  seenTokens: string[];
  loaded: boolean;
};

export type GmailInboxPoll = {
  ok: boolean;
  processed: number;
  skipped: number;
  failed: number;
  detail: string;
  nextConfig: {
    historyId?: string;
    gmailSplitContinuation?: GmailSplitContinuation | null;
    accountEmail?: string;
  };
  initialCompleted?: boolean;
};

const GMAIL_ROOT = "https://gmail.googleapis.com/gmail/v1/users/me/";
const HISTORY = /^[0-9]{1,30}$/;
const MESSAGE = /^[a-zA-Z0-9_-]{1,160}$/;
const tokenValid = (value: string | null) =>
  value === null || (typeof value === "string" && value.length > 0 && value.length <= 8192);

export async function pollSplitGmailInbox(input: {
  token: string;
  account: string;
  configAccount?: string;
  subject?: string;
  historyId?: string;
  continuation?: GmailSplitContinuation | null;
  query: string;
  maxMessages: number;
  pace?: () => Promise<void>;
  ingest: (id: string) => Promise<{ ok: true; ingested: boolean } | { ok: false; error: string }>;
}): Promise<GmailInboxPoll> {
  const normalized = (value?: string) => value?.trim().toLowerCase() || "";
  const account = normalized(input.account);
  const subject = input.subject || null;
  const request = (url: string | URL) => fetch(url, {
    cache: "no-store", redirect: "error", headers: { Authorization: "Bearer " + input.token },
  });
  let state: GmailSplitContinuation | null = null;
  const base = normalized(input.configAccount) === account && HISTORY.test(input.historyId ?? "")
    ? input.historyId! : null;
  let processed = 0;
  let skipped = 0;
  let failed = 0;
  const finish = (ok: boolean, detail: string, complete = false): GmailInboxPoll => ({
    ok, processed, skipped, failed, detail,
    nextConfig: {
      ...(base ? { historyId: base } : { historyId: undefined }),
      ...(complete && state ? { historyId: state.upper } : {}),
      gmailSplitContinuation: complete ? null : (state ?? input.continuation),
      ...(state ? { accountEmail: account } : {}),
    },
    ...(complete ? { initialCompleted: true } : {}),
  });

  try {
    const profile = await request(GMAIL_ROOT + "profile");
    if (!profile.ok) return finish(false, "Gmail profile check failed (HTTP " + profile.status + ").");
    const identity = (await profile.json()) as { emailAddress?: string; historyId?: string };
    if (!account || normalized(identity.emailAddress) !== account) {
      return finish(false, "Gmail returned a different account. Reconnect this mailbox in Settings.");
    }
    if (!HISTORY.test(identity.historyId ?? "")) return finish(false, "Gmail returned no valid history cursor.");
    const fresh = (mode: GmailSplitContinuation["mode"]): GmailSplitContinuation => ({
      account, subject, query: input.query, base, upper: identity.historyId!, mode,
      token: null, pending: [], next: null, loaded: false, seenTokens: [],
    });
    const previous = input.continuation;
    if (previous && previous.account === account && previous.subject === subject &&
        previous.query === input.query && previous.base === base) {
      if (!["list", "history"].includes(previous.mode) || (previous.mode === "history" && !base) ||
          !HISTORY.test(previous.upper) || !tokenValid(previous.token) || !tokenValid(previous.next) ||
          !Array.isArray(previous.pending) || previous.pending.length > 20_000 ||
          !previous.pending.every(id => MESSAGE.test(id)) || !Array.isArray(previous.seenTokens) ||
          previous.seenTokens.length > 50 || !previous.seenTokens.every(tokenValid) ||
          typeof previous.loaded !== "boolean" ||
          (!previous.loaded && (previous.pending.length > 0 || previous.next !== null))) {
        return finish(false, "Invalid Gmail mailbox checkpoint. Kept the last completed cursor.");
      }
      state = { ...previous, pending: [...previous.pending], seenTokens: [...previous.seenTokens] };
    } else {
      state = fresh(base ? "history" : "list");
    }

    const maximum = Math.max(1, Math.min(500, input.maxMessages));
    let attempts = 0;
    let pages = 0;
    while (true) {
      if (state.loaded && state.pending.length === 0) {
        if (state.next === null) return finish(true, "Gmail mailbox caught up.", true);
        state.token = state.next;
        state.next = null;
        state.loaded = false;
      }
      if (attempts >= maximum || pages >= 50) return finish(true, "Gmail inbox checkpoint saved; the next poll will continue.");
      if (!state.loaded) {
        const url = new URL(GMAIL_ROOT + (state.mode === "history" ? "history" : "messages"));
        url.searchParams.set("maxResults", String(Math.min(100, maximum)));
        if (state.mode === "history") {
          url.searchParams.set("startHistoryId", state.base!);
          url.searchParams.set("historyTypes", "messageAdded");
          url.searchParams.set("labelId", "INBOX");
        } else {
          url.searchParams.set("labelIds", "INBOX");
          if (input.query) url.searchParams.set("q", input.query);
        }
        if (state.token) url.searchParams.set("pageToken", state.token);
        const response = await request(url);
        pages += 1;
        if (response.status === 404 && state.mode === "history") {
          // Gmail expires old history IDs. Re-scan the inbox, using durable message dedupe.
          state = fresh("list");
          continue;
        }
        if (!response.ok) return finish(false, "Gmail mailbox page failed (HTTP " + response.status + ").");
        const data = (await response.json()) as {
          nextPageToken?: string;
          messages?: { id?: string }[];
          history?: { messagesAdded?: { message?: { id?: string } }[] }[];
        };
        const ids = state.mode === "history"
          ? (data.history ?? []).flatMap(row => (row.messagesAdded ?? []).map(item => item.message?.id))
          : (data.messages ?? []).map(item => item.id);
        if (ids.length > 20_000 || ids.some(id => typeof id !== "string" || !MESSAGE.test(id))) {
          return finish(false, "Gmail returned invalid message identifiers; the cursor was not advanced.");
        }
        const next = data.nextPageToken ?? null;
        if (!tokenValid(next) || (next && (next === state.token || state.seenTokens.includes(next)))) {
          return finish(false, "Gmail returned an invalid or repeated page token.");
        }
        state.pending = [...new Set(ids as string[])];
        state.next = next;
        if (next) state.seenTokens = [...state.seenTokens, next].slice(-50);
        state.loaded = true;
      }
      if (!state.pending.length) continue;
      const outcome = await input.ingest(state.pending[0]);
      attempts += 1;
      if (!outcome.ok) {
        failed += 1;
        return finish(false, outcome.error);
      }
      state.pending.shift();
      if (outcome.ingested) processed += 1;
      else skipped += 1;
      if (attempts < maximum && state.pending.length > 0 && input.pace) await input.pace();
    }
  } catch {
    return finish(false, "Gmail mailbox polling was interrupted. Kept the last completed cursor.");
  }
}
