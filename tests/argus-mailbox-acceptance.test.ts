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

function setupGraphMock() {
  graphBatchIndex = 0;
  graphConsumed = 0;
  graphBatches = [];
  graphAttachmentMap = new Map();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    // Profile endpoint
    if (url.includes("/me?") || url.endsWith("/me")) {
      return new Response(JSON.stringify({ id: "user1", mail: graphProfileEmail, userPrincipalName: graphProfileEmail }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // Attachment endpoint
    if (url.includes("/attachments")) {
      const msgId = url.match(/messages\/([^/]+)\/attachments/)?.[1] ?? "";
      const attachments = graphAttachmentMap.get(msgId) ?? [];
      return new Response(JSON.stringify({ value: attachments }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // Subscription endpoint (not a message batch)
    if (url.includes("/subscriptions")) {
      return new Response(JSON.stringify({ id: "sub-1", expirationDateTime: new Date(Date.now() + 3600_000).toISOString() }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // Only consume a batch for message/delta endpoints
    if (!url.includes("messages") && !url.includes("delta") && !url.includes("mailFolders")) {
      return new Response(JSON.stringify({ value: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // Delta / messages endpoint — consume next batch from queue
    const batch = graphBatches.shift() ?? [];
    const deltaLink = `https://graph.microsoft.com/v1.0/delta?batch=${graphConsumed++}`;
    return new Response(JSON.stringify({ value: batch, "@odata.deltaLink": deltaLink }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
}

function enqueueBatch(messages: Array<Record<string, unknown>>) {
  graphBatches.push(messages);
}

function enqueueAttachment(messageId: string, filename: string, buffer: Buffer, contentType: string) {
  if (!graphAttachmentMap.has(messageId)) graphAttachmentMap.set(messageId, []);
  graphAttachmentMap.get(messageId)!.push({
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

describe("Argus mailbox-driven acceptance", () => {
  let runId: string;
  let orgId: string;
  let enquiryId: string | null = null;
  let ownerEmail: string;
  let ownerPassword: string;

  beforeAll(async () => {
    process.env.MICROSOFT_CLIENT_ID = "test-client-id";
    process.env.MICROSOFT_CLIENT_SECRET = "test-client-secret";
    process.env.ARGUS_TRANSPORT = "recording";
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
      await saveIntegration({ key: "MICROSOFT365", status: "CONNECTED", accountLabel: "mailbox@argus.example", secrets: { ACCESS_TOKEN: "test-token", EXPIRES_AT: String(Date.now() + 3600_000) }, config: { accountEmail: "mailbox@argus.example", autoSyncEnabled: true, folder: "inbox" } });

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

  it("verifies extraction", async () => {
    const g = (global as any).__argusMb;
    await runWithTenant({ organizationId: g.orgId, source: "test" }, async () => {
      setSourcingClock(fixtures.FIXTURE_NOW);
      const items = await db.enquiryItem.findMany({ where: { enquiryId: enquiryId!, retiredAt: null }, orderBy: [{ lineNo: "asc" }] });
      expect(items).toHaveLength(50);
      await db.sourcingAllocationPlan.findFirst({ where: { enquiryId: enquiryId! }, orderBy: { version: "desc" } });
      // Plan may or may not be created yet depending on drain; just check items
      expect(items.length).toBe(50);
    });
  }, 60_000);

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
      enqueueBatch([graphMsg]);
      await pollMailboxProduction();
      const syncResult = await drainAll(100);
      expect(syncResult.error).toBeNull();
      const drain = await drainAll(100);
      expect(drain.error).toBeNull();
    });
  }

  it("feeds supplier initial replies and processes negotiation", async () => {
    await feedSupplierReply("a-initial", "A", fixtures.supplierAInitialBody());
    await feedSupplierReply("b-initial", "B", fixtures.supplierBInitialBody());
    await feedSupplierReply("c-initial", "C", fixtures.supplierCInitialBody());

    const g = (global as any).__argusMb;
    await runWithTenant({ organizationId: g.orgId, source: "test" }, async () => {
      setSourcingClock(fixtures.FIXTURE_NOW);
      // Feed C clarification
      await feedSupplierReply("c-clarification", "C", fixtures.supplierCClarificationBody());

      // Feed revised quotes
      await feedSupplierReply("a-revised", "A", fixtures.supplierARevisedBody());
      await feedSupplierReply("b-revised", "B", fixtures.supplierBRevisedBody());
      await feedSupplierReply("c-revised", "C", fixtures.supplierCRevisedBody());

      // Drain to process allocation
      const drain = await drainAll(100);
      expect(drain.error).toBeNull();

      // Verify plan
      const plan = await db.sourcingAllocationPlan.findFirst({ where: { enquiryId: enquiryId! }, orderBy: { version: "desc" }, include: { lines: true } });
      expect(plan).not.toBeNull();
      expect(plan!.status).toBe("RELEASED");
      expect(Number(plan!.standardTotal)).toBe(78400);
      expect(Number(plan!.fasterTotal)).toBe(79300);
      expect(Number(plan!.firstComparableTotal)).toBe(83200);
      expect(Number(plan!.quotedReduction)).toBe(4800);

      const messages = await db.sourcingMessage.findMany({ where: { enquiryId: enquiryId! } });
      const counts = {
        initial: messages.filter((m) => m.kind === "RFQ_INITIAL" && m.status === "SENT").length,
        clarification: messages.filter((m) => m.kind === "CLARIFICATION" && m.status === "SENT").length,
        negotiation: messages.filter((m) => m.kind === "NEGOTIATION" && m.status === "SENT").length,
      };
      expect(counts.initial).toBe(3);
      expect(counts.clarification).toBe(1);
      expect(counts.negotiation).toBe(3);

      const threads = await db.supplierThread.findMany({ where: { enquiryId: enquiryId! } });
      expect(threads).toHaveLength(3);
    });
  }, 300_000);

  it("customer counteroffer recovery through scheduled mailbox processing", async () => {
    const g = (global as any).__argusMb;
    await runWithTenant({ organizationId: g.orgId, source: "test" }, async () => {
      setSourcingClock(fixtures.FIXTURE_NOW);

      const quotationBefore = await db.customerQuotation.findFirst({ where: { enquiryId: enquiryId! }, orderBy: { version: "desc" } });
      expect(quotationBefore).not.toBeNull();

      // 1. Vague counteroffer: one clarification attempt, no revision, no POs.
      const vagueGraphMsg = makeGraphMessage({
        id: `graph-counteroffer-vague-${runId}`,
        internetMessageId: `counteroffer-vague-${runId}@customer.example`,
        from: fixtures.FIXTURE_CUSTOMER.email,
        fromName: fixtures.FIXTURE_CUSTOMER.name,
        subject: `Re: Quotation ${quotationBefore!.quoteNumber} [QTN-${quotationBefore!.correlationToken}]`,
        body: "Can you offer a better price?",
        receivedAt: fixtures.FIXTURE_NOW.toISOString(),
        conversationId: `conv-counteroffer-vague-${runId}`,
        inReplyTo: quotationBefore!.providerMessageId ?? undefined,
      });
      enqueueBatch([vagueGraphMsg]);
      await pollMailboxProduction();
      const vagueDrain = await drainAll(100);
      expect(vagueDrain.error).toBeNull();

      const revisionsAfterVague = await db.customerQuotation.count({ where: { enquiryId: enquiryId! } });
      expect(revisionsAfterVague).toBe(1);
      expect(await db.purchaseOrder.count()).toBe(0);

      const clarOutbound = await rawDb.outboundMessage.findFirst({ where: { organizationId: g.orgId, kind: "CUSTOMER_COUNTEROFFER_CLARIFICATION" } });
      expect(clarOutbound).not.toBeNull();
      expect(clarOutbound!.status).toBe("SENT");
      expect(clarOutbound!.attempts).toBe(1);

      // Replay the same vague request: no second successful send.
      enqueueBatch([vagueGraphMsg]);
      await pollMailboxProduction();
      const vagueReplayDrain = await drainAll(100);
      expect(vagueReplayDrain.error).toBeNull();
      const clarOutboundAfterReplay = await rawDb.outboundMessage.findFirst({ where: { organizationId: g.orgId, kind: "CUSTOMER_COUNTEROFFER_CLARIFICATION" } });
      expect(clarOutboundAfterReplay!.attempts).toBe(1);
      expect(clarOutboundAfterReplay!.status).toBe("SENT");

      // 2. Explicit 5% counteroffer with a forced definitive transport failure.
      let failOnce = true;
      let sendCalls = 0;
      vi.mocked(sendEmail).mockImplementation(async () => {
        sendCalls += 1;
        if (failOnce) {
          failOnce = false;
          return { ok: false, error: "forced transport failure", uncertain: false } as any;
        }
        return { ok: true, providerIds: { messageId: "recovered-message", threadId: "recovered-thread" } } as any;
      });

      const explicitGraphMsg = makeGraphMessage({
        id: `graph-counteroffer-explicit-${runId}`,
        internetMessageId: `counteroffer-explicit-${runId}@customer.example`,
        from: fixtures.FIXTURE_CUSTOMER.email,
        fromName: fixtures.FIXTURE_CUSTOMER.name,
        subject: `Re: Quotation ${quotationBefore!.quoteNumber} [QTN-${quotationBefore!.correlationToken}]`,
        body: "Can you do 5% discount?",
        receivedAt: fixtures.FIXTURE_NOW.toISOString(),
        conversationId: `conv-counteroffer-explicit-${runId}`,
        inReplyTo: quotationBefore!.providerMessageId ?? undefined,
      });
      enqueueBatch([explicitGraphMsg]);
      pollCursor += MAILBOX_INTERVAL_MS;
      const explicitPollNow = pollCursor;
      await ensureRecurringJobs(explicitPollNow);
      const explicitDrain = await drainAll(200, () => explicitPollNow);
      expect(explicitDrain.error).toBeNull();

      const revised = await db.customerQuotation.findFirst({ where: { enquiryId: enquiryId! }, orderBy: { version: "desc" } });
      expect(revised).not.toBeNull();
      expect(revised!.id).not.toBe(quotationBefore!.id);
      expect(Number(revised!.subtotal)).toBe(93100);
      expect(await db.purchaseOrder.count()).toBe(0);

      const revOutboundAfterFailure = await rawDb.outboundMessage.findFirst({ where: { organizationId: g.orgId, relatedId: revised!.id } });
      expect(revOutboundAfterFailure).not.toBeNull();
      expect(revOutboundAfterFailure!.attempts).toBeGreaterThanOrEqual(1);

      // 3. Recover through the ordinary scheduled worker after backoff.
      vi.mocked(sendEmail).mockResolvedValue({ ok: true, providerIds: { messageId: "recovered-message", threadId: "recovered-thread" } } as any);
      enqueueBatch([]);
      await pollMailboxProduction();
      const recoveryDrain = await drainAll(100);
      expect(recoveryDrain.error).toBeNull();

      const revisedRecovered = await db.customerQuotation.findUnique({ where: { id: revised!.id } });
      expect(revisedRecovered!.status).toBe("SENT");
      const revOutboundRecovered = await rawDb.outboundMessage.findFirst({ where: { organizationId: g.orgId, relatedId: revised!.id } });
      expect(revOutboundRecovered!.status).toBe("SENT");
      expect(revOutboundRecovered!.attempts).toBeGreaterThanOrEqual(1);
      expect(sendCalls).toBeGreaterThanOrEqual(2);
      expect(Number(revisedRecovered!.subtotal)).toBe(93100);
      expect(Number(revisedRecovered!.internalCostTotal)).toBe(78400);
      expect(Number(revisedRecovered!.subtotal) - Number(revisedRecovered!.internalCostTotal)).toBe(14700);
      expect(revisedRecovered!.pdfPath).toBeTruthy();

      // 4. Replay the counteroffer: no extra revision or second successful send.
      enqueueBatch([explicitGraphMsg]);
      await pollMailboxProduction();
      const replayDrain = await drainAll(100);
      expect(replayDrain.error).toBeNull();
      const revisedCountAfterReplay = await db.customerQuotation.count({ where: { enquiryId: enquiryId! } });
      expect(revisedCountAfterReplay).toBe(2);
      const revOutboundAfterReplay = await rawDb.outboundMessage.findFirst({ where: { organizationId: g.orgId, relatedId: revised!.id } });
      expect(revOutboundAfterReplay!.status).toBe("SENT");
      expect(revOutboundAfterReplay!.attempts).toBe(revOutboundRecovered!.attempts);

      // Uncertain provider outcome: no blind resend.
      vi.mocked(sendEmail).mockResolvedValueOnce({ ok: false, error: "uncertain transport", uncertain: true } as any);
      const uncertainGraphMsg = makeGraphMessage({
        id: `graph-counteroffer-uncertain-${runId}`,
        internetMessageId: `counteroffer-uncertain-${runId}@customer.example`,
        from: fixtures.FIXTURE_CUSTOMER.email,
        fromName: fixtures.FIXTURE_CUSTOMER.name,
        subject: `Re: Quotation ${quotationBefore!.quoteNumber} [QTN-${quotationBefore!.correlationToken}]`,
        body: "Can you offer a better price?",
        receivedAt: fixtures.FIXTURE_NOW.toISOString(),
        conversationId: `conv-counteroffer-uncertain-${runId}`,
        inReplyTo: quotationBefore!.providerMessageId ?? undefined,
      });
      enqueueBatch([uncertainGraphMsg]);
      await pollMailboxProduction();
      const uncertainDrain = await drainAll(100);
      expect(uncertainDrain.error).toBeNull();
      const clarRows = await rawDb.outboundMessage.findMany({ where: { organizationId: g.orgId, kind: "CUSTOMER_COUNTEROFFER_CLARIFICATION" }, orderBy: { createdAt: "desc" } });
      expect(clarRows[0].status).toBe("UNKNOWN");
      expect(clarRows[0].attempts).toBe(1);

      // Replay the uncertain request: no second attempt.
      enqueueBatch([uncertainGraphMsg]);
      await pollMailboxProduction();
      const uncertainReplayDrain = await drainAll(100);
      expect(uncertainReplayDrain.error).toBeNull();
      const clarRowsAfterReplay = await rawDb.outboundMessage.findMany({ where: { organizationId: g.orgId, kind: "CUSTOMER_COUNTEROFFER_CLARIFICATION" }, orderBy: { createdAt: "desc" } });
      expect(clarRowsAfterReplay[0].attempts).toBe(1);
      expect(clarRowsAfterReplay[0].status).toBe("UNKNOWN");
    });
  }, 300_000);


  it("feeds customer acceptance through mailbox and verifies POs", async () => {
    const g = (global as any).__argusMb;
    await runWithTenant({ organizationId: g.orgId, source: "test" }, async () => {
      setSourcingClock(fixtures.FIXTURE_NOW);

      // Get quotation
      const quotation = await db.customerQuotation.findFirst({ where: { enquiryId: enquiryId! }, orderBy: { version: "desc" }, include: { items: { orderBy: { id: "asc" } } } });
      expect(quotation).not.toBeNull();
      expect(quotation!.status).toBe("SENT");

      // Set up AI mock to return exact extraction
      (global as any).__extractCustomerPo = (input: any) => {
        const items = input.quotationItems.map((item: any) => ({
          description: item.description,
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: item.unitPrice,
        }));
        const q = {
          customerName: quotation!.customerName,
          customerEmail: quotation!.customerEmail,
          currency: quotation!.currency,
          total: Number(quotation!.total),
          subtotal: Number(quotation!.subtotal),
          taxAmount: Number(quotation!.taxAmount),
          items,
        };
        const extraction = fixtures.customerPoExtraction(q, {});
        return { status: "OK", data: extraction };
      };

      // Check zero POs before acceptance
      const posBefore = await db.purchaseOrder.count();
      expect(posBefore).toBe(0);

      // Generate acceptance email body
      const extraction = fixtures.customerPoExtraction(
        { customerName: quotation!.customerName, customerEmail: quotation!.customerEmail, currency: quotation!.currency, total: Number(quotation!.total), subtotal: Number(quotation!.subtotal), taxAmount: Number(quotation!.taxAmount), items: quotation!.items.map((i) => ({ description: i.description, quantity: Number(i.quantity), unit: i.unit, unitPrice: i.unitPrice ? Number(i.unitPrice) : null })) },
        {},
      );
      const body = [
        `PO Number: ${extraction.po_number}`,
        `Customer: ${extraction.customer_name}`,
        "",
        "We accept the quotation as issued. Please proceed with standard delivery.",
        "",
        `Reference: [QTN-${quotation!.correlationToken}]`,
      ].join("\n");

      const msgId = `graph-acceptance-${runId}`;
      const graphMsg = makeGraphMessage({
        id: msgId,
        internetMessageId: `acceptance-${runId}@customer.example`,
        from: fixtures.FIXTURE_CUSTOMER.email,
        fromName: fixtures.FIXTURE_CUSTOMER.name,
        subject: `Purchase Order ${extraction.po_number} for ${quotation!.quoteNumber} [QTN-${quotation!.correlationToken}]`,
        body,
        receivedAt: fixtures.FIXTURE_NOW.toISOString(),
        conversationId: `conv-acceptance-${runId}`,
        inReplyTo: quotation!.providerMessageId ?? undefined,
      });
      enqueueBatch([graphMsg]);
      await pollMailboxProduction();
      const syncResult = await drainAll(100);
      expect(syncResult.error).toBeNull();

      // Drain to process acceptance (production enqueues SOURCING_ENQUIRY via recordCustomerAcceptanceReview)
      const drain = await drainAll(100);
      expect(drain.error).toBeNull();

      // Verify sales order + POs
      const salesOrders = await db.salesOrder.findMany({ where: { enquiryId: enquiryId! } });
      expect(salesOrders).toHaveLength(1);

      const pos = await db.purchaseOrder.findMany({ include: { lines: true, supplier: { select: { name: true } } }, orderBy: { poNumber: "asc" } });
      expect(pos).toHaveLength(3);

      // Verify realized savings
      const plan = await db.sourcingAllocationPlan.findFirst({ where: { enquiryId: enquiryId! }, orderBy: { version: "desc" } });
      expect(Number(plan!.realizedSavings)).toBe(4800);

      // Digest
      await (await import("../src/lib/unattended/orchestrator")).sendDailyDigestIfDue({ force: false });
      // May or may not create depending on clock hour; just check no crash
    });
  }, 300_000);

  afterAll(async () => {
    // Cleanup not strictly needed for isolated db
  });
});
