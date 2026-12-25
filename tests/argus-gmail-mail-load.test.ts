import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { db, rawDb } from "../src/lib/db";
import { getMailboxConnection, saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runWithTenant } from "../src/lib/tenant";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { runNextJob } from "../src/lib/workflow/process";

const enabled = process.env.ARGUS_GMAIL_LOAD_ACCEPTANCE === "1";
const now = Date.now();
const root = "https://gmail.googleapis.com/gmail/v1/users/me/";
const sales = "sales@gmail-load.example";
const procurement = "procurement@gmail-load.example";
const messageCount = 100;

it.skipIf(!enabled)("ingests, extracts and stock-checks 100 synthetic split Gmail enquiries, with separate roles and no replayed work", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "invalid://missing");
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" ||
      url.pathname !== "/argus_gmail_load_e2e" || process.env.ARGUS_TRANSPORT !== "recording" ||
      process.env.EMAIL_MAX_MESSAGES_PER_RUN !== "50" || process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL) {
    throw new Error("Gmail load acceptance requires a dedicated loopback argus_gmail_load_e2e database, recording transport and a 50-message cap.");
  }
  const run = randomUUID().slice(0, 8);
  const organizationId = "gmail-load-" + run;
  const eligible = Array.from({ length: messageCount }, (_, n) => ({ id: "sales-" + n }));
  const wrongMailbox = Array.from({ length: 5 }, (_, n) => ({ id: "wrong-" + n }));
  let replay = false;
  let providerMutations = 0;
  const blocked: string[] = [];
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    if (!request.href.startsWith(root) || init?.method?.toUpperCase() === "POST") {
      if (init?.method) providerMutations += 1;
      blocked.push(request.origin + request.pathname);
      throw new Error("Synthetic Gmail test blocks real network and mutations.");
    }
    const bearer = new Headers(init?.headers).get("Authorization");
    const role = bearer === "Bearer fake-sales-gmail-token" ? "sales" : bearer === "Bearer fake-procurement-gmail-token" ? "procurement" : null;
    if (!role) throw new Error("Unexpected synthetic Gmail token");
    const path = request.pathname.replace("/gmail/v1/users/me/", "");
    if (path === "profile") return Response.json({ emailAddress: role === "sales" ? sales : procurement, historyId: role === "sales" ? (replay ? "1100" : "1000") : "2000" });
    if (["history", "messages"].includes(path)) {
      const page = request.searchParams.get("pageToken");
      if (role === "procurement") return path === "history"
        ? Response.json({ history: [] }) : Response.json({ messages: wrongMailbox });
      const offset = page === "sales-second" ? 60 : 0;
      const listed = eligible.slice(offset, offset + 60);
      const nextPageToken = offset === 0 ? "sales-second" : undefined;
      return path === "history"
        ? Response.json({ history: replay ? [{ messagesAdded: listed.map(message => ({ message })) }] : [], ...(replay && nextPageToken ? { nextPageToken } : {}) })
        : Response.json({ messages: listed, ...(nextPageToken ? { nextPageToken } : {}) });
    }
    const match = /^messages\/(sales|wrong)-(\d+)$/.exec(path);
    if (!match || (role === "sales" ? match[1] !== "sales" : match[1] !== "wrong")) {
      throw new Error("Unexpected synthetic Gmail message");
    }
    const n = Number(match[2]);
    const id = match[1] + "-" + n;
    const line = "Please quote " + (5+n%20) + " pcs SS316 Ball Valve " + (1+n%12) + " inch PN16 Flanged. Delivery to Dubai.";
    const html = n >= 80;
    return Response.json({
      id, threadId: "thread-" + run + "-" + id,
      internalDate: String(now), labelIds: ["INBOX"], payload: {
        mimeType: html ? "text/html" : "text/plain", headers: [
          { name: "From", value: "Synthetic Buyer " + n + " <buyer-" + n + "@company.example>" },
          { name: "Subject", value: "RFQ " + run + " " + id + " Ball Valves" },
          { name: "Message-ID", value: "<" + run + "-" + id + "@company.example>" },
        ],
        body: { data: Buffer.from(html ? "<p>" + line + "</p>" : line).toString("base64url") },
      },
    });
  });
  resetRecordedTransportMessages();
  try {
    await rawDb.organization.create({
      data: { id: organizationId, slug: organizationId, name: "Isolated Gmail load", country: "AE", timezone: "Asia/Dubai", defaultCurrency: "AED", quotationPrefix: "GML", status: "ACTIVE" },
    });
    await runWithTenant({ organizationId, source: "test" }, async () => {
      for (const [role, address, name] of [["SALES", sales, "sales"], ["PROCUREMENT", procurement, "procurement"]] as const) {
        await saveMailboxConnection({
          role, provider: "GMAIL", address, status: "CONNECTED",
          config: { accountEmail: address, googleSubject: "synthetic-" + role, grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
          secrets: { ACCESS_TOKEN: "fake-" + name + "-gmail-token", EXPIRES_AT: String(now + 3_600_000) },
        });
      }
      const started = performance.now();
      expect(await syncEmailIntake({ trigger: "poll" })).toMatchObject({ ok: true, processed: 50, skipped: 5 });
      const suspended = JSON.parse((await getMailboxConnection("SALES"))?.configJson ?? "{}");
      expect(suspended).toMatchObject({ gmailSplitContinuation: { pending: eligible.slice(50, 60).map(row => row.id), next: "sales-second" } });
      expect(suspended.historyId).toBeUndefined();
      expect(await syncEmailIntake({ trigger: "poll" })).toMatchObject({ ok: true, processed: 50, skipped: 0 });
      expect(JSON.parse((await getMailboxConnection("SALES"))?.configJson ?? "{}")).toMatchObject({ historyId: "1000", gmailSplitContinuation: null });
      expect(JSON.parse((await getMailboxConnection("PROCUREMENT"))?.configJson ?? "{}")).toMatchObject({ historyId: "2000" });
      expect(await db.auditLog.count({ where: { action: "email.wrong_inbox_quarantined" } })).toBe(5);
      const pollingMs = performance.now() - started;
      expect(await db.message.count({ where: { channel: "EMAIL", direction: "INBOUND" } })).toBe(messageCount);

      const queueStart = performance.now();
      const outcomes = { completed: 0, failed: 0, retry: 0, lost: 0, parked: 0 };
      const types = [JOB_TYPES.INGEST_MESSAGE, JOB_TYPES.EXTRACT_ENQUIRY, JOB_TYPES.CHECK_INVENTORY, JOB_TYPES.CHECK_INVENTORY_BATCH] as const;
      for (let round = 0; round < 150; round++) {
        const jobs = await Promise.all(Array.from({ length: 4 }, (_, i) => runNextJob("gmail-load-" + run + "-" + i, { organizationId, types })));
        for (const job of jobs) if (job.outcome !== "none") outcomes[job.outcome] += 1;
        if (jobs.every(job => !job.ran)) break;
      }
      const queueMs = performance.now() - queueStart;
      expect(outcomes).toEqual({ completed: 200, failed: 0, retry: 0, lost: 0 });
      expect(await db.enquiry.count()).toBe(messageCount);
      expect(await db.enquiryItem.count({ where: { quantity: { gt: 0 }, quantityToSource: { gt: 0 } } })).toBe(messageCount);
      replay = true;
      for (const amount of [50, 50]) expect(await syncEmailIntake({ trigger: "poll" })).toMatchObject({ ok: true, processed: 0, skipped: amount });
      expect(await db.enquiry.count()).toBe(messageCount);
      expect(await db.message.count({ where: { channel: "EMAIL", direction: "INBOUND" } })).toBe(messageCount);
      expect(await db.backgroundJob.count({ where: { type: JOB_TYPES.INGEST_MESSAGE } })).toBe(messageCount);
      expect(blocked).toEqual([]);
      expect(providerMutations).toBe(0);
      expect(getRecordedTransportMessages()).toHaveLength(0);
      console.info("[argus-gmail-load]", JSON.stringify({ enquiries: messageCount, wrongMailbox: 5, extractedAndStockChecked: messageCount, pollingMs: Math.round(pollingMs), queueMs: Math.round(queueMs), outcomes, mockedReads: fetchMock.mock.calls.length, realProviderCalls: 0, outbound: 0 }));
    });
  } finally {
    fetchMock.mockRestore();
    await rawDb.$disconnect();
  }
}, 180_000);
