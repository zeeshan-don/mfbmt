import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollSplitGmailInbox, type GmailSplitContinuation } from "../src/lib/email/gmailSplitInbox";

const scratch = { processed: new Set<string>(), seenUrls: [] as string[] };
const SALES = "sales@example.test";
const PROCUREMENT = "procurement@example.test";
let profileAddress = SALES;
let upper = "1000";
let fetchHandler: (url: URL) => Response;
let ingestProblem: string | null = null;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const ids = (a: number, b: number) => Array.from({ length: b - a }, (_, n) => "message" + (a + n));
const ingest = async (id: string) => {
  if (id === ingestProblem) return { ok: false as const, error: "Synthetic transient fetch failure" };
  const seen = scratch.processed.has(id);
  scratch.processed.add(id);
  return { ok: true as const, ingested: !seen };
};

function poll(cursor?: { historyId?: string; gmailSplitContinuation?: GmailSplitContinuation | null }, options?: { maxMessages?: number; account?: string; subject?: string }) {
  return pollSplitGmailInbox({
    token: "mock-role-token",
    account: options?.account ?? SALES,
    configAccount: options?.account ?? SALES,
    subject: options?.subject ?? "verified-google-id",
    query: "",
    historyId: cursor?.historyId,
    continuation: cursor?.gmailSplitContinuation,
    maxMessages: options?.maxMessages ?? 50,
    ingest,
  });
}

beforeEach(() => {
  scratch.processed.clear();
  scratch.seenUrls.length = 0;
  profileAddress = SALES;
  upper = "1000";
  ingestProblem = null;
  fetchHandler = () => { throw Error("Unmocked Gmail endpoint"); };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe("https://gmail.googleapis.com");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer mock-role-token");
    expect(init?.redirect).toBe("error");
    scratch.seenUrls.push(url.href);
    if (url.pathname.endsWith("/profile")) return json({ emailAddress: profileAddress, historyId: upper });
    return fetchHandler(url);
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("role-specific Gmail inbox checkpoints", () => {
  it("prioritizes fresh Gmail while backfill remains open and promotes only drained history", async () => {
    fetchHandler = (url) => {
      if (url.pathname.endsWith("/messages")) return json({ messages: ids(0, 12).map(id => ({ id })) });
      expect(url.searchParams.get("startHistoryId")).toBe("1000");
      return json({ history: [{ messagesAdded: ids(12, 18).map(id => ({ message: { id } })) }] });
    };
    const first = await poll(undefined, { maxMessages: 4 });
    upper = "2000";
    ingestProblem = "message14";
    const second = await poll(first.nextConfig, { maxMessages: 4 });
    expect([...scratch.processed]).toEqual(["message0", "message1", "message2", "message3", "message12", "message13", "message4", "message5"]);
    expect(second.nextConfig).toMatchObject({ historyId: undefined, gmailSplitContinuation: { mode: "list", live: { cursor: "1000", page: { pending: ids(14, 18) } } } });
    const third = await poll(second.nextConfig, { maxMessages: 4 });
    expect(third).toMatchObject({ ok: false, failed: 1, processed: 3, nextConfig: { gmailSplitContinuation: { pending: ids(9, 12), live: { cursor: "1000" } } } });
    const fourth = await poll(third.nextConfig, { maxMessages: 4 });
    expect(fourth).toMatchObject({ initialCompleted: true, nextConfig: { historyId: "1000", gmailSplitContinuation: { mode: "history", pending: ids(14, 18) } } });
    ingestProblem = null;
    const fifth = await poll(fourth.nextConfig, { maxMessages: 4 });
    expect(fifth.nextConfig).toMatchObject({ historyId: "2000", gmailSplitContinuation: null });
    expect(scratch.processed.size).toBe(18);
  });

  it("preserves backfill progress if live history expires before the older scan completes", async () => {
    fetchHandler = (url) => url.pathname.endsWith("/history")
      ? json({}, 404) : json({ messages: ids(0, 5).map(id => ({ id })) });
    const first = await poll(undefined, { maxMessages: 2 });
    upper = "2000";
    const second = await poll(first.nextConfig, { maxMessages: 2 });
    expect(second).toMatchObject({ ok: false, processed: 2, nextConfig: { gmailSplitContinuation: { mode: "list", pending: ["message4"] } } });
    const third = await poll(second.nextConfig, { maxMessages: 2 });
    expect(third).toMatchObject({ initialCompleted: true, nextConfig: { historyId: "1000", gmailSplitContinuation: { mode: "history", base: "1000" } } });
    expect(scratch.seenUrls.filter(url => url.includes("/messages?"))).toHaveLength(1);
  });

  it("alternates lanes when the configured shared budget is exactly one message", async () => {
    fetchHandler = (url) => url.pathname.endsWith("/history")
      ? json({ history: [{ messagesAdded: ids(4, 7).map(id => ({ message: { id } })) }] })
      : json({ messages: ids(0, 4).map(id => ({ id })) });
    let cursor = (await poll(undefined, { maxMessages: 1 })).nextConfig;
    upper = "2000";
    for (let i = 0; i < 6; i++) {
      const result = await poll(cursor, { maxMessages: 1 });
      expect(result.processed).toBe(1);
      cursor = result.nextConfig;
    }
    expect([...scratch.processed]).toEqual(["message0", "message4", "message1", "message5", "message2", "message6", "message3"]);
    expect(cursor).toMatchObject({ historyId: "2000", gmailSplitContinuation: null });
  });

  it("drains 125 initial or historical messages across capped polls without skipping page remainders", async () => {
    fetchHandler = (url) => {
      if (url.pathname.endsWith("/messages")) {
        expect(url.searchParams.get("labelIds")).toBe("INBOX");
        const page = url.searchParams.get("pageToken");
        return page === "list-page-2"
          ? json({ messages: ids(65, 125).map(id => ({ id })) })
          : json({ messages: ids(0, 65).map(id => ({ id })), nextPageToken: "list-page-2" });
      }
      expect(url.pathname).toMatch(/history$/);
      expect(url.searchParams.get("startHistoryId")).toBe("1000");
      expect(url.searchParams.get("labelId")).toBe("INBOX");
      const page = url.searchParams.get("pageToken");
      const pageIds = page ? ids(190, 250) : ids(125, 190);
      return json({ history: [{ messagesAdded: pageIds.map(id => ({ message: { id } })) }], ...(!page ? { nextPageToken: "history-page-2" } : {}) });
    };
    let cursor: Awaited<ReturnType<typeof poll>>["nextConfig"] | undefined;
    const counts: number[] = [];
    for (let n = 0; n < 3; n++) {
      const result = await poll(cursor);
      cursor = result.nextConfig;
      counts.push(result.processed);
      expect(result.ok).toBe(true);
      if (n < 2) expect(cursor.historyId).toBeUndefined();
    }
    expect(counts).toEqual([50, 50, 25]);
    expect(cursor?.historyId).toBe("1000");
    expect(cursor?.gmailSplitContinuation).toBeNull();
    upper = "2000";
    for (let n = 0; n < 3; n++) {
      const result = await poll(cursor);
      cursor = result.nextConfig;
      expect(result.processed).toBe([50, 50, 25][n]);
      expect(cursor.historyId).toBe(n < 2 ? "1000" : "2000");
    }
    expect(scratch.processed.size).toBe(250);
    expect(scratch.seenUrls.filter(url => !url.endsWith("/profile"))).toHaveLength(4);
  });

  it("retains the failed message and the old cursor until a retry succeeds", async () => {
    upper = "2000";
    ingestProblem = "message3";
    fetchHandler = () => json({ history: [{ messagesAdded: ids(0, 8).map(id => ({ message: { id } })) }] });
    const first = await poll({ historyId: "1000" });
    expect(first).toMatchObject({ ok: false, processed: 3, failed: 1, nextConfig: { historyId: "1000", gmailSplitContinuation: { pending: ids(3, 8) } } });
    ingestProblem = null;
    const retried = await poll(first.nextConfig);
    expect(retried).toMatchObject({ ok: true, processed: 5, nextConfig: { historyId: "2000", gmailSplitContinuation: null } });
    expect(scratch.seenUrls.filter(url => url.includes("/history"))).toHaveLength(1);
  });

  it("never uses the other role's page token or accepts the wrong profile", async () => {
    fetchHandler = () => json({ messages: ids(0, 3).map(id => ({ id })), nextPageToken: "sales-only-token" });
    const first = await poll(undefined, { maxMessages: 1 });
    profileAddress = SALES;
    const wrong = await poll(first.nextConfig, { account: PROCUREMENT });
    expect(wrong).toMatchObject({ ok: false, processed: 0 });
    profileAddress = PROCUREMENT;
    const independent = await poll(first.nextConfig, { account: PROCUREMENT, maxMessages: 1 });
    expect(independent.ok).toBe(true);
    expect(independent.nextConfig.gmailSplitContinuation?.account).toBe(PROCUREMENT);
    expect(scratch.seenUrls.some(url => url.includes("pageToken=sales-only-token"))).toBe(false);
  });

  it("recovers from expired history with an inbox scan and does not loop on a repeated page token", async () => {
    upper = "3000";
    fetchHandler = (url) => url.pathname.endsWith("/history")
      ? json({}, 404)
      : json({ messages: [{ id: "message1" }], nextPageToken: "repeat" });
    const result = await poll({ historyId: "1000" });
    expect(result).toMatchObject({ ok: false, processed: 1, nextConfig: { historyId: "1000" } });
    expect(result.detail).toMatch(/repeated page token/);
    expect(scratch.seenUrls).toHaveLength(4);
  });
});
