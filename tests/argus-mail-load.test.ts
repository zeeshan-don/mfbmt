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

const enabled = process.env.ARGUS_MAIL_LOAD_ACCEPTANCE === "1";
const deltaPath = "/v1.0/me/mailFolders/inbox/messages/delta";
const origin = "https://graph.microsoft.com";
const urlFor = (cursor: string) => origin + deltaPath + "?argus-synthetic-cursor=" + cursor;
const json = (value: unknown, status = 200) => Response.json(value, { status });

it.skipIf(!enabled)("drains 200 synthetic Outlook messages across capped polls without replay loss, then processes the real intake queue", async () => {
  const target = new URL(process.env.TEST_DATABASE_URL ?? "invalid://missing");
  if (target.protocol !== "postgresql:" || target.hostname !== "127.0.0.1" ||
      target.pathname !== "/argus_mail_load_e2e" || process.env.ARGUS_TRANSPORT !== "recording" ||
      process.env.EMAIL_MAX_MESSAGES_PER_RUN !== "50" || process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL) {
    throw new Error("Mail load acceptance requires argus_mail_load_e2e on loopback, recording transport, and a 50-message poll cap.");
  }
  const run = randomUUID().slice(0, 8);
  const organizationId = "org-mail-load-" + run;
  const receivedAt = new Date().toISOString();
  const sales = Array.from({ length: 190 }, (_, index) => {
    const html = index >= 150;
    const line = "Please quote " + (5 + index % 20) + " pcs SS316 Ball Valve " + (1 + index % 12) + " inch PN16 Flanged.";
    return {
      id: "mail-" + run + "-" + index, conversationId: "conv-" + run + "-" + index,
      internetMessageId: "<mail-" + run + "-" + index + "@customer.example>",
      from: { emailAddress: { address: "buyer-" + index + "@customer.example", name: "Synthetic Buyer " + index } },
      subject: "RFQ: " + String(index).padStart(3, "0") + " Ball Valves",
      receivedDateTime: receivedAt, hasAttachments: false, internetMessageHeaders: [],
      body: { contentType: html ? "html" : "text", content: html ? "<div><p>" + line + "</p><p>Delivery to Dubai.</p></div>" : line + "\nDelivery to Dubai." },
    };
  });
  const wrongMailbox = Array.from({ length: 10 }, (_, index) => ({
    ...sales[index],
    id: "misrouted-" + run + "-" + index, conversationId: "misrouted-conv-" + run + "-" + index,
    internetMessageId: "<misrouted-" + run + "-" + index + "@customer.example>",
  }));
  const salesStarts: string[] = [];
  const blocked: string[] = [];
  let mode: "primary" | "transient" | "replay" | "bad-cursor" = "primary";
  const mockGraph = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    const headers = new Headers(init?.headers);
    if (url.origin !== origin || url.pathname !== deltaPath || (init?.method && init.method !== "GET")) {
      blocked.push(url.origin + url.pathname);
      throw new Error("Only mocked Microsoft Graph inbox reads are allowed in this synthetic test.");
    }
    const cursor = url.searchParams.get("argus-synthetic-cursor");
    const bearer = headers.get("Authorization");
    if (bearer === "Bearer fake-procurement-token") {
      return json({ value: cursor ? [] : wrongMailbox, "@odata.deltaLink": urlFor("procurement-delta") });
    }
    if (bearer !== "Bearer fake-sales-token") throw new Error("Unrecognized synthetic mailbox bearer.");
    salesStarts.push(cursor ?? "initial");
    if (mode === "bad-cursor") {
      return json({ value: [], "@odata.nextLink": "https://example.invalid/not-graph" });
    }
    if (mode === "transient" && cursor === "page2") return json({ error: { message: "Synthetic transient page error" } }, 500);
    if (cursor === "sales-delta" && mode !== "replay") {
      return json({ value: [], "@odata.deltaLink": urlFor("sales-delta") });
    }
    const offset = { page2: 50, page3: 100, page4: 150 }[cursor as "page2" | "page3" | "page4"] ?? 0;
    const next = { 0: "page2", 50: "page3", 100: "page4" }[offset as 0 | 50 | 100];
    return json(next
      ? { value: sales.slice(offset, offset + 50), "@odata.nextLink": urlFor(next) }
      : { value: sales.slice(offset), "@odata.deltaLink": urlFor("sales-delta") });
  });

  resetRecordedTransportMessages();
  try {
    await rawDb.organization.create({
      data: {
        id: organizationId, slug: "mail-load-" + run, name: "Synthetic mailbox load",
        country: "AE", timezone: "Asia/Dubai", defaultCurrency: "AED", quotationPrefix: "SYN", status: "ACTIVE",
      },
    });
    await runWithTenant({ organizationId, source: "test" }, async () => {
      for (const [role, name] of [["SALES", "sales"], ["PROCUREMENT", "procurement"]] as const) {
        const address = name + "@mail-load.example";
        await saveMailboxConnection({
          role, provider: "MICROSOFT365", address, status: "CONNECTED",
          config: { accountEmail: address, folder: "inbox", autoSyncEnabled: true, sendingEnabled: false, grantedScopes: ["Mail.Read"] },
          secrets: { ACCESS_TOKEN: "fake-" + name + "-token", EXPIRES_AT: String(Date.now() + 3600_000) },
        });
      }

      const pollDurations: number[] = [];
      const start = performance.now();
      let simulatedFailureMs = 0;
      for (const [index, expected] of [50, 50, 50, 40].entries()) {
        if (index === 1) {
          const failureStart = performance.now();
          mode = "transient";
          const failedPage = await syncEmailIntake({ trigger: "poll" });
          expect(failedPage.ok).toBe(false);
          expect(failedPage.processed).toBe(0);
          expect(JSON.parse((await getMailboxConnection("SALES"))?.configJson ?? "{}").graphInboxContinuation.url).toBe(urlFor("page2"));
          mode = "primary";
          simulatedFailureMs = performance.now() - failureStart;
        }
        const pollStart = performance.now();
        const result = await syncEmailIntake({ trigger: "poll" });
        pollDurations.push(Math.round(performance.now() - pollStart));
        expect(result.ok, result.detail).toBe(true);
        expect(result.failed).toBe(0);
        expect(result.processed, "the next capped poll must resume on the next page").toBe(expected);
      }
      const syncMs = performance.now() - start - simulatedFailureMs;
      expect(salesStarts).toEqual(["initial", "page2", "page2", "page3", "page4"]);
      expect(await db.message.count({ where: { channel: "EMAIL", direction: "INBOUND" } })).toBe(190);
      expect(await db.auditLog.count({ where: { action: "email.wrong_inbox_quarantined" } })).toBe(10);
      expect(await db.backgroundJob.count({ where: { type: JOB_TYPES.INGEST_MESSAGE } })).toBe(190);
      const salesMailbox = await getMailboxConnection("SALES");
      expect(JSON.parse(salesMailbox?.configJson ?? "{}").deltaLink).toBe(urlFor("sales-delta"));

      const queueStart = performance.now();
      const outcomes = { completed: 0, failed: 0, retry: 0, lost: 0, parked: 0 };
      let admitted = 0;
      for (let batch = 0; batch < 200; batch++) {
        const jobs = await Promise.all(Array.from({ length: 4 }, (_, slot) =>
          runNextJob("argus-local-mail-" + run + "-" + slot, {
            organizationId,
            types: [JOB_TYPES.INGEST_MESSAGE, JOB_TYPES.EXTRACT_ENQUIRY, JOB_TYPES.CHECK_INVENTORY, JOB_TYPES.CHECK_INVENTORY_BATCH],
          }),
        ));
        for (const job of jobs) {
          if (!job.ran || job.outcome === "none") continue;
          admitted++;
          outcomes[job.outcome]++;
        }
        if (jobs.every((job) => !job.ran)) break;
      }
      const queueMs = performance.now() - queueStart;
      expect(outcomes).toEqual({ completed: admitted, failed: 0, retry: 0, lost: 0 });
      const enquiries = await db.enquiry.count();
      const extractedLines = await db.enquiryItem.count();
      expect(enquiries).toBe(190);
      expect(extractedLines).toBeGreaterThanOrEqual(190);

      // Replayed Graph events must not recreate the 190 messages or queue work.
      mode = "replay";
      const replayStart = performance.now();
      for (const skipped of [50, 50, 50, 40]) {
        const replay = await syncEmailIntake({ trigger: "poll" });
        expect(replay).toMatchObject({ ok: true, processed: 0, failed: 0, skipped });
      }
      const replayMs = performance.now() - replayStart;
      expect(await db.message.count({ where: { channel: "EMAIL", direction: "INBOUND" } })).toBe(190);
      expect(await db.backgroundJob.count({ where: { type: JOB_TYPES.INGEST_MESSAGE } })).toBe(190);
      expect(await db.enquiry.count()).toBe(190);

      // Untrusted/off-origin provider continuation must not receive auth or replace a good cursor.
      mode = "bad-cursor";
      const invalid = await syncEmailIntake({ trigger: "poll" });
      expect(invalid.ok).toBe(false);
      expect(JSON.parse((await getMailboxConnection("SALES"))?.configJson ?? "{}").deltaLink).toBe(urlFor("sales-delta"));
      expect(blocked).toEqual([]);
      expect(getRecordedTransportMessages()).toHaveLength(0);
      console.info("[argus-mail-load]", JSON.stringify({
        syntheticMessages: 200, salesPlainText: 150, salesHtml: 40, procurementQuarantined: 10,
        storedMessages: 190, enquiries, extractedLines, workerConcurrency: 4, outcomes,
        pollDurationsMs: pollDurations, recoveredInjectedHttpFailures: 1, syncMs: Math.round(syncMs), queueMs: Math.round(queueMs), replayMs: Math.round(replayMs),
        salesMessagesPerSecond: Math.round(190 / (syncMs + queueMs) * 100000) / 100,
        graphMockCalls: mockGraph.mock.calls.length, realProviderCalls: 0, recordedOutbound: 0,
      }));
    });
  } finally {
    mockGraph.mockRestore();
    resetRecordedTransportMessages();
  }
}, 180_000);
