import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { rawDb, db } from "../src/lib/db";
import { runWithTenant, getTenantId } from "../src/lib/tenant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { saveSourcingPolicy } from "../src/lib/unattended/policy";
import { processJob as _processJob } from "../src/lib/workflow/process";
import { drainScheduledWork, newScheduledInvocationId } from "../src/lib/workflow/scheduled";
import { ensureRecurringJobs } from "../src/lib/workflow/recurring";
import { syncEmailIntake } from "../src/lib/email/sync";
import { sendEmail } from "../src/lib/email/send";
import { ingestCustomerCounterofferReply as _ingestCustomerCounterofferReply } from "../src/lib/orders/customerCounteroffer";
import { saveIntegration } from "../src/lib/integrations/store";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { getRecordedTransportMessages, resetRecordedTransportMessages, deliverThroughTransport } from "../src/lib/unattended/transport";
import { ingestSupplierReply as _ingestSupplierReply } from "../src/lib/workflow/supplierReply";
import { recordCustomerAcceptanceReview as _recordCustomerAcceptanceReview } from "../src/lib/orders/customerAcceptance";
import * as fixtures from "./fixtures/argus-unattended";

// Mock AI customer PO extraction to avoid live model calls
vi.mock("../src/lib/ai/customerPo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/ai/customerPo")>();
  return {
    ...actual,
    extractCustomerPurchaseOrder: vi.fn(async (input: any) => {
      const fn = (global as any).__extractCustomerPo;
      if (fn) return fn(input);
      return { status: "NOT_CONFIGURED", error: "no mock" };
    }),
  };
});

// Mock email send + provider
vi.mock("../src/lib/email/send", () => ({
  activeEmailProvider: vi.fn().mockResolvedValue("microsoft365"),
  sendEmail: vi.fn().mockResolvedValue({ ok: true }),
}));

// Mutable mailbox state
let graphBatches: Array<Array<Record<string, unknown>>> = [];
let graphBatchIndex = 0;
// Consumed batch counter (separate from enqueue index)
let graphConsumed = 0;
let graphAttachmentMap: Map<string, Array<{ name: string; contentBytes: string; contentType: string; size: number; "@odata.type": string }>> = new Map();
const graphProfileEmail = "mailbox@argus.example";

function makeGraphMessage(opts: {
  id: string;
  internetMessageId: string;
  from: string;
  fromName: string;
  subject: string;
  body: string;
  receivedAt: string;
  hasAttachments?: boolean;
  conversationId?: string;
  inReplyTo?: string;
  references?: string;
}): Record<string, unknown> {
  return {
    id: opts.id,
    conversationId: opts.conversationId ?? `conv-${opts.id}`,
    internetMessageId: opts.internetMessageId,
    subject: opts.subject,
    from: { emailAddress: { address: opts.from, name: opts.fromName } },
    receivedDateTime: opts.receivedAt,
    body: { contentType: "text", content: opts.body },
    hasAttachments: opts.hasAttachments ?? false,
    internetMessageHeaders: opts.inReplyTo
      ? [{ name: "In-Reply-To", value: opts.inReplyTo }]
      : [],
  };
}

type MailboxKey = "SALES" | "PROCUREMENT";
const mailboxQueues: Record<MailboxKey, Array<Array<Record<string, unknown>>>> = { SALES: [], PROCUREMENT: [] };
const mailboxAttachments: Record<MailboxKey, Map<string, Array<{ name: string; contentBytes: string; contentType: string; size: number; "@odata.type": string }>>> = {
  SALES: new Map(),
  PROCUREMENT: new Map(),
};
let graphConsumedByRole: Record<MailboxKey, number> = { SALES: 0, PROCUREMENT: 0 };
let failProcurementNext = false;

function roleFromRequest(init?: RequestInit): MailboxKey | null {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const auth = headers.Authorization ?? headers.authorization ?? "";
  if (auth.includes("sales-token")) return "SALES";
  if (auth.includes("proc-token")) return "PROCUREMENT";
  return null;
}

function setupGraphMock() {
  graphBatchIndex = 0;
  graphConsumed = 0;
  graphBatches = [];
  graphAttachmentMap = new Map();
  mailboxQueues.SALES = [];
  mailboxQueues.PROCUREMENT = [];
  mailboxAttachments.SALES = new Map();
  mailboxAttachments.PROCUREMENT = new Map();
  graphConsumedByRole = { SALES: 0, PROCUREMENT: 0 };
  failProcurementNext = false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const role = roleFromRequest(init) ?? "SALES";
    if (url.includes("/me?") || url.endsWith("/me")) {
      const email = role === "SALES" ? "sales@argus.example" : "procurement@argus.example";
      return new Response(JSON.stringify({ id: `user-${role}`, mail: email, userPrincipalName: email }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/attachments")) {
      const msgId = url.match(/messages\/([^/]+)\/attachments/)?.[1] ?? "";
      const attachments = mailboxAttachments[role].get(msgId) ?? [];
      return new Response(JSON.stringify({ value: attachments }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/subscriptions")) {
      return new Response(JSON.stringify({ id: `sub-${role}`, expirationDateTime: new Date(Date.now() + 3600_000).toISOString() }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/sendMail")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (!url.includes("messages") && !url.includes("delta") && !url.includes("mailFolders")) {
      return new Response(JSON.stringify({ value: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (role === "PROCUREMENT" && failProcurementNext) {
      failProcurementNext = false;
      return new Response(JSON.stringify({ error: { message: "Simulated procurement poll failure" } }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    const batch = mailboxQueues[role].shift() ?? [];
    const deltaLink = `https://graph.microsoft.com/v1.0/delta?role=${role}&batch=${graphConsumedByRole[role]++}`;
    return new Response(JSON.stringify({ value: batch, "@odata.deltaLink": deltaLink }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
}

function enqueueBatch(messages: Array<Record<string, unknown>>, mailbox: MailboxKey = "SALES") {
  mailboxQueues[mailbox].push(messages);
}

function enqueueAttachment(messageId: string, filename: string, buffer: Buffer, contentType: string, mailbox: MailboxKey = "SALES") {
  if (!mailboxAttachments[mailbox].has(messageId)) mailboxAttachments[mailbox].set(messageId, []);
  mailboxAttachments[mailbox].get(messageId)!.push({
    "@odata.type": "#microsoft.graph.fileAttachment",
    name: filename,
    contentType,
    size: buffer.length,
    contentBytes: buffer.toString("base64"),
  });
}

async function drainAll(maxJobs = 1000, nowFn?: () => number) {
  const { JOB_TYPES } = await import("../src/lib/constants");
  const resolvedNow = nowFn ?? (() => Date.now());
  const stats = await drainScheduledWork({
    invocationId: newScheduledInvocationId(),
    maxJobs,
    now: resolvedNow,
    scope: getTenantId() ? { organizationId: getTenantId()!, types: [JOB_TYPES.SYNC_EMAIL, JOB_TYPES.INGEST_MESSAGE, JOB_TYPES.EXTRACT_ENQUIRY, JOB_TYPES.CHECK_INVENTORY, JOB_TYPES.CHECK_INVENTORY_BATCH, JOB_TYPES.SOURCING_ENQUIRY, JOB_TYPES.SOURCING_TICK, JOB_TYPES.PROCESS_COUNTEROFFER] as any } : undefined,
    recurring: async () => {},
  });
  return stats;
}

async function _syncMailbox() {
  return syncEmailIntake({ trigger: "poll" });
}

// Controlled mailbox poll clock: every poll advances by one interval and is
// planned through the production recurring planner (never manual job injection).
let pollCursor = fixtures.FIXTURE_NOW.getTime();
const MAILBOX_INTERVAL_MS = 120_000;

async function pollMailboxProduction() {
  pollCursor += MAILBOX_INTERVAL_MS;
  const pollNow = pollCursor;
  await ensureRecurringJobs(pollNow);
  const result = await drainAll(200, () => pollNow + MAILBOX_INTERVAL_MS);
  expect(result.error).toBeNull();
  return result;
}

describe("Argus split mailbox acceptance", () => {
  let runId: string;
  let orgId: string;
  let enquiryId: string | null = null;
  let ownerEmail: string;
  let ownerPassword: string;

  beforeAll(async () => {
    process.env.MICROSOFT_CLIENT_ID = "test-client-id";
    process.env.MICROSOFT_CLIENT_SECRET = "test-client-secret";
    process.env.ARGUS_TRANSPORT = "recording";
    resetRecordedTransportMessages();
  });

  it("sets up mailbox integration and policy", async () => {
    const url = process.env.DATABASE_URL ?? "";
    const parsed = new URL(url);
    if (![ "127.0.0.1", "localhost" ].includes(parsed.hostname)) throw new Error("non-local db");
    if (!/e2e/i.test(parsed.pathname) && !/test/i.test(parsed.pathname)) throw new Error("non-test db");

    runId = randomUUID().slice(0, 8);
    const org = await rawDb.organization.create({
      data: { slug: `argus-mb-${runId}`, name: `Argus Mailbox ${runId}`, country: "AE", timezone: "Asia/Dubai", defaultCurrency: "AED", quotationPrefix: "QT", status: "ACTIVE", taxEnabled: false, minMarginPct: 0 },
    });
    orgId = org.id;

    await runWithTenant({ organizationId: org.id, source: "test" }, async () => {
      setSourcingClock(fixtures.FIXTURE_NOW);
      ownerEmail = `owner-${runId}@argus.example`;
      ownerPassword = `Argus-${runId}!`;
      const owner = await db.user.create({ data: { email: ownerEmail, name: "Mailbox Owner", passwordHash: await bcrypt.hash(ownerPassword, 10), role: "OWNER" } });
      const customer = await db.customer.create({ data: { name: fixtures.FIXTURE_CUSTOMER.name, email: fixtures.FIXTURE_CUSTOMER.email, phone: fixtures.FIXTURE_CUSTOMER.phone, tier: "STANDARD" } });
      await db.pricingRule.create({ data: { scope: "GLOBAL", type: "TARGET_MARGIN", value: 20, priority: 1, isActive: true } });
      await saveSourcingPolicy({ outreachEnabled: true, followUpEnabled: true, negotiationEnabled: true, customerQuotingEnabled: true, purchasingEnabled: true, resaleMode: true, maxItemsPerEnquiry: 50, maxNegotiationRounds: 1, maxOrderValueAed: null, maxEnquiryExposureAed: null, maxOrdersPerSupplier: 5, allowSplitFulfilment: true, allowSurplusPurchases: false, planningDeadlineHours: 4, quoteValidityDays: 30, markupPct: 20, marginFloorPct: 0, paused: false }, { id: owner.id, label: "Mailbox Owner" });

      // Create suppliers
      const suppliers: Record<string, { id: string }> = {};
      for (const key of [ "A", "B", "C" ] as const) {
        const f = fixtures.FIXTURE_SUPPLIERS[key];
        const s = await db.supplier.create({ data: { name: f.name, email: f.email, status: "ACTIVE", identityStatus: "VERIFIED", country: "AE" } });
        suppliers[key] = { id: s.id };
      }
      // Blocked/excluded suppliers
      await db.supplier.create({ data: { name: "Blocked", email: "blocked@valves.example", status: "BLOCKED", identityStatus: "VERIFIED" } });
      await db.excludedContact.create({ data: { identifier: "excluded@valves.example", category: "OTHER", label: "excl" } });

      // Mailbox integration
      await saveIntegration({ key: "MICROSOFT365", status: "CONNECTED", accountLabel: "sales@argus.example", secrets: { ACCESS_TOKEN: "sales-token", EXPIRES_AT: String(Date.now() + 3600_000) }, config: { accountEmail: "sales@argus.example", autoSyncEnabled: true, folder: "inbox" } });
      await saveMailboxConnection({
        role: "SALES",
        provider: "MICROSOFT365",
        address: "sales@argus.example",
        status: "CONNECTED",
        config: { accountEmail: "sales@argus.example", folder: "inbox", autoSyncEnabled: true, sendingEnabled: true, grantedScopes: ["Mail.Read", "Mail.Send"] },
        secrets: { ACCESS_TOKEN: "sales-token", EXPIRES_AT: String(Date.now() + 3600_000) },
      });
      await saveMailboxConnection({
        role: "PROCUREMENT",
        provider: "MICROSOFT365",
        address: "procurement@argus.example",
        status: "CONNECTED",
        config: { accountEmail: "procurement@argus.example", folder: "inbox", autoSyncEnabled: true, sendingEnabled: true, grantedScopes: ["Mail.Read", "Mail.Send"] },
        secrets: { ACCESS_TOKEN: "proc-token", EXPIRES_AT: String(Date.now() + 3600_000) },
      });

      // Catalog (set up before intake so sourcing finds suppliers on first run)
      const catalogFor = async (supplierId: string, from: number, to: number) => {
        for (let n = from; n <= to; n += 1) {
          const spec = fixtures.SPECS[(n - 1) % fixtures.SPECS.length];
          await db.supplierProduct.create({
            data: {
              supplierId,
              title: fixtures.fixtureLineDescription(n),
              description: `Catalog capability for ${fixtures.fixtureLineDescription(n)}`,
              sku: fixtures.fixtureSku(n),
              specs: JSON.stringify({ material: "SS316", grade: "CF8M", size: spec.size, standard: "API 600" }),
              currency: "AED",
              lastSeenAt: fixtures.FIXTURE_NOW,
            },
          });
        }
      };
      await catalogFor(suppliers.A.id, 1, 22);
      await catalogFor(suppliers.B.id, 1, 31);
      await catalogFor(suppliers.C.id, 17, 50);

      // Excluded suppliers catalog
      const blocked = await db.supplier.create({ data: { name: "Blocked Valves", email: "blocked@valves.example", status: "BLOCKED", identityStatus: "VERIFIED" } });
      await db.supplierProduct.create({ data: { supplierId: blocked.id, title: fixtures.fixtureLineDescription(1), specs: JSON.stringify({ material: "SS316", grade: "CF8M", size: fixtures.SPECS[0].size, standard: "API 600" }), currency: "AED", lastSeenAt: fixtures.FIXTURE_NOW } });
      const dnc = await db.supplier.create({ data: { name: "DNC Valves", email: "dnc@valves.example", status: "ACTIVE", identityStatus: "VERIFIED", doNotContact: true } });
      await db.supplierProduct.create({ data: { supplierId: dnc.id, title: fixtures.fixtureLineDescription(1), specs: JSON.stringify({ material: "SS316", grade: "CF8M", size: fixtures.SPECS[0].size, standard: "API 600" }), currency: "AED", lastSeenAt: fixtures.FIXTURE_NOW } });

      // Store org/customer/supplier info for later
      (global as any).__argusMb = { orgId: org.id, ownerId: owner.id, customerId: customer.id, suppliers };
    });

    setupGraphMock();
  }, 120_000);

  it("isolates split mailboxes and round data from single-mailbox tenants", async () => {
    const other = await rawDb.organization.create({
      data: { slug: "isolated-" + runId, name: "Isolated tenant" },
    });
    await runWithTenant({ organizationId: other.id, source: "test" }, async () => {
      const { isSplitMailboxMode, listMailboxConnections, getMailboxConnection } = await import("../src/lib/email/mailboxes");
      expect(await isSplitMailboxMode()).toBe(false);
      expect(await listMailboxConnections()).toEqual([]);
      expect(await getMailboxConnection("SALES")).toBeNull();
      expect(await db.sourcingBatch.count()).toBe(0);
    });
  });

  it("polls the actual adapter and holds unprovisioned new mail without legacy fallback", async () => {
    const g = (global as any).__argusMb;
    await runWithTenant({ organizationId: g.orgId, source: "test" }, async () => {
      setSourcingClock(fixtures.FIXTURE_NOW);
      const workbook = await fixtures.makeArgusWorkbook();
      const msgId = `graph-enquiry-${runId}`;
      const graphMsg = makeGraphMessage({
        id: msgId,
        internetMessageId: `msg-enquiry-${runId}@customer.example`,
        from: fixtures.FIXTURE_CUSTOMER.email,
        fromName: fixtures.FIXTURE_CUSTOMER.name,
        subject: "RFQ - 50 stainless steel gate valves - Jebel Ali",
        body: [
          "Dear Procurement,",
          "",
          "Please quote for the 50 lines in the attached workbook. Quantities are 10 pcs each.",
          "Delivery location: Jebel Ali, Dubai.",
          "Required delivery date: Thursday 17 December 2026.",
          "Please confirm your best delivered prices in AED.",
          "",
          "Regards,",
          fixtures.FIXTURE_CUSTOMER.name,
        ].join("\n"),
        receivedAt: fixtures.FIXTURE_NOW.toISOString(),
        hasAttachments: true,
        conversationId: `conv-enquiry-${runId}`,
      });
      enqueueBatch([graphMsg]);
      enqueueAttachment(msgId, "Customer-RFQ-50-Lines.xlsx", workbook, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");

      // Prove automatic mailbox polling via the recurring planner (production path)
      const pollNow = fixtures.FIXTURE_NOW.getTime();
      await ensureRecurringJobs(pollNow);
      // Verify the planner created a SYNC_EMAIL job for this slot
      const plannedJobs = await rawDb.backgroundJob.findMany({ where: { type: "SYNC_EMAIL", organizationId: g.orgId } });
      expect(plannedJobs.length).toBeGreaterThan(0);
      // Prove repeated scheduler invocations do not duplicate a poll within its slot
      const jobCountBefore = plannedJobs.length;
      await ensureRecurringJobs(pollNow);
      const plannedJobsAfter = await rawDb.backgroundJob.findMany({ where: { type: "SYNC_EMAIL", organizationId: g.orgId } });
      expect(plannedJobsAfter.length).toBe(jobCountBefore);
      // Advance time past runAfter so the job is due
      const drainAll1 = await drainAll(200, () => pollNow + 120_000);
      expect(drainAll1.error).toBeNull();
      expect(drainAll1.completed).toBeGreaterThanOrEqual(1);

      const fresh=await db.message.findFirstOrThrow({where:{organizationId:g.orgId,direction:"INBOUND",fromAddress:fixtures.FIXTURE_CUSTOMER.email,subject:graphMsg.subject as string}});
      expect(fresh.enquiryId).toBeNull();expect(fresh.processingStatus).toBe("NEEDS_REVIEW");
      expect(await db.enquiry.count({where:{organizationId:g.orgId}})).toBe(0);
    });
  }, 120_000);

  it("continues a separately modelled, already-classified pre-cutover mailbox enquiry",async()=>{
    const g=(global as typeof globalThis & {__argusMb:{orgId:string}}).__argusMb;
    await runWithTenant({organizationId:g.orgId,source:"test"},async()=>{
      // The following negotiation and split-routing fixtures model the historical contract,
      // NOT a native activation or a new enquiry that bypasses a missing tenant policy.
      const m=await db.message.findFirstOrThrow({where:{organizationId:g.orgId,direction:"INBOUND",fromAddress:fixtures.FIXTURE_CUSTOMER.email,enquiryId:null}});
      enquiryId=await seedPreCutoverClassifiedEnquiryForRegression(g.orgId,m.id);
      const resumed=await drainAll(200);expect(resumed.error).toBeNull();
    });
  }, 120_000);

  

  // Helper to feed a supplier reply through mailbox
  async function feedSupplierReply(label: string, key: "A" | "B" | "C", body: string) {
    const g = (global as any).__argusMb;
    await runWithTenant({ organizationId: g.orgId, source: "test" }, async () => {
      setSourcingClock(fixtures.FIXTURE_NOW);
      // Get the thread token
      const thread = await db.supplierThread.findFirst({ where: { enquiryId: enquiryId!, supplierId: g.suppliers[key].id } });
      const token = thread!.correlationToken;
      const msgId = `graph-reply-${runId}-${label}`;
      const graphMsg = makeGraphMessage({
        id: msgId,
        internetMessageId: `reply-${runId}-${label}@supplier.example`,
        from: fixtures.FIXTURE_SUPPLIERS[key].email,
        fromName: fixtures.FIXTURE_SUPPLIERS[key].name,
        subject: `Re: RFQ ${thread!.enquiryId} [ARGUS-RFQ:${token}]`,
        body,
        receivedAt: fixtures.FIXTURE_NOW.toISOString(),
        conversationId: `conv-reply-${runId}-${label}`,
      });
      enqueueBatch([graphMsg], "PROCUREMENT");
      await pollMailboxProduction();
      const syncResult = await drainAll(100);
      expect(syncResult.error).toBeNull();
      const drain = await drainAll(100);
      expect(drain.error).toBeNull();
    });
  }

  

  


  

  

  afterAll(async () => {
    // Cleanup not strictly needed for isolated db
  });
});
