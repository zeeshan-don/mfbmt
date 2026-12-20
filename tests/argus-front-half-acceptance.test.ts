import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { db, rawDb } from "../src/lib/db";
import { env } from "../src/lib/env";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { setPublicPageFetcherForTests } from "../src/lib/sourcing/pages";
import { runWithTenant } from "../src/lib/tenant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { runCompanySourcingTick } from "../src/lib/unattended/rounds";
import { runUnattendedForEnquiry } from "../src/lib/unattended/orchestrator";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";
import { runNextJob } from "../src/lib/workflow/process";

const enabled = process.env.ARGUS_FRONT_HALF_ACCEPTANCE === "1";
const negotiate = process.env.ARGUS_FRONT_HALF_NEGOTIATE === "1";
const allDrafts = process.env.ARGUS_FRONT_HALF_DRAFT_ALL === "1";
const includeDraft = process.env.ARGUS_FRONT_HALF_DRAFT === "1" || allDrafts || negotiate;
const graph = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta";
const spec = "SS316 Ball Valve 2 inch PN16 Flanged";
const suppliers = ["synthetic-alpha.example", "synthetic-beta.example"];

it.skipIf(!enabled)("takes 100 Sales enquiries through extraction, stock check, supplier discovery and grouped Procurement RFQs", async () => {
  const database = new URL(process.env.TEST_DATABASE_URL ?? "invalid://missing");
  if (database.protocol !== "postgresql:" || database.hostname !== "127.0.0.1" || database.pathname !== "/argus_front_half_e2e" ||
      process.env.TEST_DATABASE_URL !== process.env.DATABASE_URL || process.env.ARGUS_TRANSPORT !== "recording" ||
      process.env.TAVILY_API_KEY !== "argus-fixture-only") {
    throw new Error("Requires the dedicated loopback front-half DB, recording transport and a fake Tavily token.");
  }
  const run = randomUUID().slice(0, 8);
  const organizationId = "org-front-half-" + run;
  const current = new Date();
  const roundAt = new Date(Math.ceil((Date.now() + 3_600_000) / 3_600_000) * 3_600_000);
  const roundTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(roundAt);
  let searchCalls = 0;
  let pageCalls = 0; const visitedPages = new Set<string>();
  let graphCalls = 0;
  let procurementInbox: Array<Record<string, unknown>> = [];
  const forbiddenCalls: string[] = [];
  const messages = Array.from({ length: 100 }, (_, index) => ({
    id: "enquiry-" + run + "-" + index, conversationId: "thread-" + run + "-" + index,
    internetMessageId: "<enquiry-" + run + "-" + index + "@front-buyer.example>",
    subject: "RFQ for " + spec + " [" + index + "]",
    from: { emailAddress: { address: "buyer-" + index + "@front-buyer.example", name: "Synthetic buyer " + index } },
    body: { contentType: "text", content: "Please quote 10 pcs " + spec + ".\nDelivery to Dubai." },
    receivedDateTime: current.toISOString(), hasAttachments: false,
  }));
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const raw = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    if (url.origin + url.pathname === graph && (!init?.method || init.method === "GET")) {
      graphCalls++;
      const token = new Headers(init?.headers).get("Authorization");
      if (token === "Bearer fake-procurement-token") {
        const value = procurementInbox;
        procurementInbox = [];
        return Response.json({ value, "@odata.deltaLink": graph + "?fixture=proc-delta" });
      }
      if (token !== "Bearer fake-sales-token") throw new Error("Unexpected fixture token");
      switch (url.searchParams.get("fixture")) {
        case "sales-delta": return Response.json({ value: [], "@odata.deltaLink": graph + "?fixture=sales-delta" });
        case "next": return Response.json({ value: messages.slice(50), "@odata.deltaLink": graph + "?fixture=sales-delta" });
        default: return Response.json({ value: messages.slice(0, 50), "@odata.nextLink": graph + "?fixture=next" });
      }
    }
    if (url.href === "https://api.tavily.com/search" && init?.method === "POST") {
      searchCalls++;
      const body = JSON.parse(String(init.body));
      if (body.api_key !== "argus-fixture-only") throw new Error("Expected only the fixture search token");
      expect(body.query).toMatch(/ball valve/i);
      return Response.json({ results: suppliers.map((host) => ({
        title: spec + " | " + host.split(".")[0],
        url: "https://" + host + "/ball-valve",
        content: spec + ". Request quotation for the stainless steel ball valve. Dubai delivery.",
      })) });
    }
    forbiddenCalls.push(url.origin + url.pathname);
    throw new Error("External network is disabled in the synthetic front-half test.");
  });
  setPublicPageFetcherForTests(async (raw) => {
    const url = new URL(raw);
    if (!suppliers.includes(url.hostname)) {
      forbiddenCalls.push(url.origin);
      throw new Error("Only fixture supplier pages are allowed.");
    }
    pageCalls++; visitedPages.add(url.href);
    const contact = url.origin + "/contact";
    if (url.pathname === "/contact") {
      const email = "sales@" + url.hostname;
      return {
        ok: true, finalUrl: raw, status: "OK", text: "Public supplier sales contact " + email,
        links: ["mailto:" + email], html: '<a href="mailto:' + email + '">Email sales</a>',
      };
    }
    return {
      ok: true, finalUrl: raw, status: "OK", text: spec + " Request a quotation on our contact page.",
      links: [contact], html: '<a href="' + contact + '">Contact sales</a>',
    };
  });
  const previousSearchMode = env.WEB_SEARCH_PROVIDER;
  const previousSearchKey = env.TAVILY_API_KEY;
  env.WEB_SEARCH_PROVIDER = "tavily";
  env.TAVILY_API_KEY = "argus-fixture-only";
  setSourcingClock(roundAt);
  resetRecordedTransportMessages();
  try {
    await rawDb.organization.create({
      data: { id: organizationId, slug: "front-half-" + run, name: "Synthetic front half",
        email: "procurement@front-half.example", country: "AE", timezone: "Asia/Dubai",
        defaultCurrency: "AED", quotationPrefix: "SYN", status: "ACTIVE" },
    });
    await runWithTenant({ organizationId, source: "test" }, async () => {
      for (const [role, name] of [["SALES", "sales"], ["PROCUREMENT", "procurement"]] as const) {
        const address = name + "@front-half.example";
        await saveMailboxConnection({
          role, provider: "MICROSOFT365", address, status: "CONNECTED",
          config: { accountEmail: address, folder: "inbox", autoSyncEnabled: true, sendingEnabled: role === "PROCUREMENT" || includeDraft, grantedScopes: ["Mail.Read", "Mail.Send"] },
          secrets: { ACCESS_TOKEN: "fake-" + name + "-token", EXPIRES_AT: String(Date.now() + 3_600_000) },
        });
      }
      await db.sourcingPolicy.create({
        data: {
          organizationId, outreachEnabled: true, sourcingMode: "COMPANY_ROUNDS", commercialWorkflow: "OWNER_APPROVAL",
          resaleMode: includeDraft, customerQuotingEnabled: includeDraft, followUpEnabled: negotiate, negotiationEnabled: negotiate,
          maxNegotiationRounds: negotiate ? 1 : 0, purchasingEnabled: false,
          businessTimezone: "Asia/Dubai", roundTimesJson: JSON.stringify([roundTime]), businessDaysJson: "[1,2,3,4,5,6,7]",
          holidaysJson: "[]", maxLinesPerRound: 2000, escalationJson: JSON.stringify({
            competitionTarget: 2, maxContactsPerLine: 2, maxSearchQueries: 1, allowFreshSearch: true,
          }),
        },
      });
      const inventoryItem = await db.product.create({
        data: {
          organizationId, sku: "SYN-VALVE-" + run, name: spec,
          category: "Valves", material: "SS316", size: "2in", pressureRating: "PN16", unit: "pcs",
        },
      });
      const warehouse = await db.inventoryLocation.create({
        data: { organizationId, code: "SYN", name: "Synthetic Warehouse" },
      });
      await db.inventoryStock.create({ data: {
        organizationId, productId: inventoryItem.id, locationId: warehouse.id,
        quantityOnHand: 0, lastUpdatedAt: current, source: "IMPORT",
      } });
      if (includeDraft) {
        await db.user.create({ data: {
          organizationId, email: "synthetic-owner-" + run + "@front-half.example",
          name: "Synthetic owner", role: "OWNER", passwordHash: "fixture-not-for-login",
        } });
        await db.pricingRule.create({ data: { scope: "GLOBAL", type: "TARGET_MARGIN", value: 20, priority: 1, isActive: true } });
      }
      const prior = new Date(roundAt.getTime() - 24 * 60 * 60 * 1000);
      await db.sourcingRound.create({ data: {
        organizationId, roundKey: "prior-" + run, scheduledFor: prior, cutoffAt: prior, timezone: "Asia/Dubai", status: "CLOSED",
      } });

      const started = performance.now();
      for (let page = 0; page < 2; page++) {
        const poll = await syncEmailIntake({ trigger: "poll" });
        expect(poll.ok, poll.detail).toBe(true);
        expect(poll.processed).toBe(50);
      }
      const pollMs = performance.now() - started;
      const queueStart = performance.now();
      let completed = 0;
      for (let i = 0; i < 120; i++) {
        const wave = await Promise.all(Array.from({ length: 4 }, (_, slot) => runNextJob("front-half-" + run + "-" + slot, {
          organizationId, types: [JOB_TYPES.INGEST_MESSAGE, JOB_TYPES.EXTRACT_ENQUIRY, JOB_TYPES.CHECK_INVENTORY, JOB_TYPES.CHECK_INVENTORY_BATCH],
        })));
        expect(wave.every((job) => job.outcome === "none" || job.outcome === "completed")).toBe(true);
        completed += wave.filter((job) => job.outcome === "completed").length;
        if (wave.every((job) => !job.ran)) break;
      }
      const queueMs = performance.now() - queueStart;
      expect(await db.message.count({ where: { direction: "INBOUND", channel: "EMAIL" } })).toBe(100);
      expect(await db.enquiry.count()).toBe(100);
      const items = await db.enquiryItem.findMany({ where: { retiredAt: null } });
      expect(items).toHaveLength(100);
      expect(items.every((item) =>
        item.unit === "pcs" && item.quantity === 10 && Number(item.quantityToSource) === 10 &&
        item.inventoryCheckedAt != null && item.inventoryStatus === "NONE" && !item.stockIsStale,
      )).toBe(true);
      expect(await db.supplier.count()).toBe(0);
      expect(await db.inventoryStock.count()).toBe(1);
      expect(await db.sourcingDiscoveryLine.count({ where: { status: "DONE" } })).toBe(0);
      expect(getRecordedTransportMessages()).toHaveLength(0);

      const sourcingStart = performance.now();
      const tick = await runCompanySourcingTick();
      const sourcingMs = performance.now() - sourcingStart;
      expect(tick.discovery).toEqual({ enquiries: 100, lines: 100 });
      expect(await db.sourcingDiscoveryLine.count({ where: { status: "DONE" } })).toBe(100);
      expect(searchCalls).toBe(1);
      for (const host of suppliers) { expect(visitedPages).toContain("https://" + host + "/ball-valve"); expect(visitedPages).toContain("https://" + host + "/contact"); }
      const contacts = await db.supplierContact.findMany({ select: { email: true, sourceUrl: true } });
      expect(contacts.map((c) => c.email).sort()).toEqual(suppliers.map((host) => "sales@" + host).sort());
      expect(contacts.every((c) => typeof c.sourceUrl === "string" && c.sourceUrl.startsWith("https://synthetic-"))).toBe(true);
      const accepted = await db.sourcingCandidateEvidence.findMany({ where: { source: "SEARCH", qualified: true } });
      expect(new Set(accepted.map((row) => row.enquiryId)).size).toBe(100);
      expect(accepted.some((row) => row.evidenceJson.includes("/contact"))).toBe(true);

      const batches = await db.sourcingBatch.findMany({ include: { lines: { include: { allocations: true } } } });
      expect(batches).toHaveLength(2);
      for (const batch of batches) {
        expect(batch.status).toBe("SENT");
        expect(batch.lines).toHaveLength(1);
        expect(batch.lines[0].quantity).toBe(1000);
        expect(new Set(batch.lines[0].allocations.map((row) => row.enquiryId)).size).toBe(100);
      }
      const recorded = getRecordedTransportMessages();
      expect(recorded).toHaveLength(2);
      expect(recorded.every((mail) => mail.kind === "RFQ_INITIAL" && mail.from === "procurement@front-half.example" && mail.mailboxRole === "PROCUREMENT")).toBe(true);
      expect(recorded.map((mail) => mail.to).sort()).toEqual(suppliers.map((host) => "sales@" + host).sort());
      expect(recorded.every((mail) => !JSON.stringify(mail).includes("@front-buyer.example"))).toBe(true);
      await runCompanySourcingTick();
      expect(getRecordedTransportMessages()).toHaveLength(2);
      expect(forbiddenCalls).toEqual([]);
      console.info("[argus-front-half]", JSON.stringify({
        enquiries: 100, linesExtractedAndStockChecked: items.length, jobsCompleted: completed,
        discoveryLines: tick.discovery.lines, supplierContactsQualified: contacts.length, qualifiedSearchRows: accepted.length,
        batches: batches.length, recordedProcurementRFQs: recorded.length, sharedProductGroups: 1,
        pollMs: Math.round(pollMs), queueMs: Math.round(queueMs), sourcingMs: Math.round(sourcingMs), totalMs: Math.round(performance.now() - started),
        fixtureGraphCalls: graphCalls, fixtureSearchCalls: searchCalls, fixturePageCalls: pageCalls, realProviderCalls: 0,
      }));

      if (!includeDraft) return;
      const replyStart = performance.now();
      const validity = new Date(roundAt.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const makeReplies = (revision: "initial" | "revised", replyTime: Date) => batches.map((batch, index) => {
        const line = batch.lines[0];
        const lowest = batch.supplierEmail.includes("synthetic-alpha");
        const price = (lowest ? 84 : 96) - (revision === "revised" ? 6 : 0);
        return {
          id: "supplier-response-" + revision + "-" + run + "-" + index,
          internetMessageId: "<verified-supplier-" + revision + "-" + run + "-" + index + "@front-half.example>",
          conversationId: "supplier-thread-" + run + "-" + index,
          from: { emailAddress: { address: batch.supplierEmail, name: batch.supplierName } },
          subject: "Re: RFQ [ARGUS-RFQ:" + batch.correlationToken + "]",
          body: { contentType: "text", content: [
            "Line " + line.lineNo, "SKU " + line.lineRef, line.description, "1000 pcs", "AED " + price.toFixed(2) + " per pc delivered",
            "available 1200 pcs", "lead time: " + (lowest ? 5 : 2) + " days", "valid until " + validity,
          ].join(" | ") },
          receivedDateTime: replyTime.toISOString(),
          hasAttachments: false,
        };
      });
      const firstReplyAt = new Date(roundAt.getTime() + 1000);
      procurementInbox = makeReplies("initial", firstReplyAt);
      setSourcingClock(new Date(roundAt.getTime() + 10_000));
      const polledReplies = await syncEmailIntake({ trigger: "poll" });
      expect(polledReplies.ok, polledReplies.detail).toBe(true);
      expect(polledReplies.processed).toBe(2);
      const offered = await db.sourcingOfferVersion.findMany({
        where: { batchId: { in: batches.map((batch) => batch.id) } },
      });
      expect(offered).toHaveLength(200);
      expect(new Set(offered.map((offer) => offer.enquiryId)).size).toBe(100);
      expect(offered.every((offer) => offer.status === "VALID" && offer.eligible)).toBe(true);
      const enquiryId = items[0].enquiryId;
      expect(offered.filter((offer) => offer.enquiryId === enquiryId).map((offer) => ({
        price: Number(offer.unitPrice), days: offer.leadTimeDays,
      })).sort((a, b) => a.price - b.price)).toEqual([{ price: 84, days: 5 }, { price: 96, days: 2 }]);

      let revisedSupplierReplies = 0;
      if (negotiate) {
        const awaiting = await runUnattendedForEnquiry(enquiryId);
        expect(awaiting.customerQuote).toBeUndefined();
        expect(await db.customerQuotation.count()).toBe(0);
        const requests = getRecordedTransportMessages().filter((mail) => mail.kind === "NEGOTIATION");
        expect(requests).toHaveLength(2);
        expect(requests.every((mail) => mail.mailboxRole === "PROCUREMENT" &&
          mail.from === "procurement@front-half.example" && /^<verified-supplier-initial-/.test(mail.inReplyTo ?? ""))).toBe(true);
        const revisedAt = new Date(roundAt.getTime() + 20_000);
        procurementInbox = makeReplies("revised", revisedAt);
        setSourcingClock(new Date(roundAt.getTime() + 30_000));
        const revised = await syncEmailIntake({ trigger: "poll" });
        expect(revised.ok, revised.detail).toBe(true);
        expect(revised.processed).toBe(2);
        revisedSupplierReplies = revised.processed;
        const revisedOffers = await db.sourcingOfferVersion.findMany({
          where: { batchId: { in: batches.map((batch) => batch.id) }, receivedAt: revisedAt, status: "VALID", eligible: true },
        });
        expect(revisedOffers).toHaveLength(200);
        expect(new Set(revisedOffers.map((offer) => offer.enquiryId)).size).toBe(100);
        expect(revisedOffers.filter((offer) => offer.enquiryId === enquiryId).map((offer) => Number(offer.unitPrice)).sort((a, b) => a - b)).toEqual([78, 90]);
      }

      // Run the same settlement entry point as the company worker for one
      // representative enquiry; do not issue any customer or supplier commitment.
      // Ensure this is the actual extracted row, without any synthetic owner
      // confirmation or direct database status override.
      expect((await db.enquiryItem.findUniqueOrThrow({ where: { id: items[0].id } })).reviewStatus).toBe("PENDING");

      const settlement = await runUnattendedForEnquiry(enquiryId);
      expect(settlement.allocation, settlement.blockedReason ?? settlement.allocation.releaseReason).toMatchObject({
        coverageComplete: true, standardTotal: negotiate ? 780 : 840, fasterTotal: null,
      });
      expect(settlement.customerQuote, settlement.customerQuote?.reason).toMatchObject({ attempted: true, messageStatus: "AWAITING_APPROVAL" });
      const draft = await db.customerQuotation.findUniqueOrThrow({
        where: { id: settlement.customerQuote!.quotationId! }, include: { items: true },
      });
      expect(draft.enquiryId).toBe(enquiryId);
      expect(draft.status).not.toMatch(/APPROVED|SENT/);
      expect(draft.items).toHaveLength(1);
      expect(draft.total).toBe(negotiate ? 975 : 1050);
      const approval = await db.approval.findFirst({
        where: { entityId: draft.id, enquiryId, type: "CUSTOMER_QUOTATION", status: "PENDING" },
      });
      expect(approval).not.toBeNull();
      expect(await db.salesOrder.count()).toBe(0);
      expect(await db.purchaseOrder.count()).toBe(0);
      expect(getRecordedTransportMessages()).toHaveLength(negotiate ? 4 : 2);
      expect(getRecordedTransportMessages().every((mail) => ["RFQ_INITIAL", "NEGOTIATION"].includes(mail.kind))).toBe(true);
      expect(forbiddenCalls).toEqual([]);
      console.info("[argus-front-draft]", JSON.stringify({
        supplierReplies: polledReplies.processed, validOffers: offered.length,
        groupedNegotiationRequests: negotiate ? 2 : 0, revisedSupplierReplies,
        enquiriesWithTwoOffers: 100, draftedEnquiriesVerified: 1,
        landedStandardAed: settlement.allocation.standardTotal,
        landedFasterAed: settlement.allocation.fasterTotal, quoteDraftAed: draft.total,
        customerQuoteStatus: settlement.customerQuote?.messageStatus,
        replyAndDraftMs: Math.round(performance.now() - replyStart), commercialSends: 0,
      }));

      if (!allDrafts) return;
      const bulkStart = performance.now();
      const boundedEnd = started + 210_000;
      const remaining = items.map((item) => item.enquiryId).filter((id) => id !== enquiryId);
      const attempted = [{ id: enquiryId, ok: true, reason: "" }];
      for (let offset = 0; offset < remaining.length && performance.now() < boundedEnd; offset += 4) {
        const tranche = remaining.slice(offset, offset + 4);
        attempted.push(...await Promise.all(tranche.map(async (id) => {
          try {
            const result = await runUnattendedForEnquiry(id);
            return {
              id,
              ok: result.allocation.coverageComplete === true &&
                result.customerQuote?.messageStatus === "AWAITING_APPROVAL" &&
                Boolean(result.customerQuote.quotationId),
              reason: result.blockedReason ?? result.customerQuote?.reason ?? result.allocation.releaseReason ?? "Unknown",
            };
          } catch (error) {
            return { id, ok: false, reason: error instanceof Error ? error.message : String(error) };
          }
        })));
      }
      const drafts = await db.customerQuotation.findMany({
        select: { id: true, enquiryId: true, status: true, total: true, sentAt: true },
      });
      const draftApprovals = await db.approval.count({
        where: { entityId: { in: drafts.map((row) => row.id) }, type: "CUSTOMER_QUOTATION", status: "PENDING" },
      });
      const failures = attempted.filter((row) => !row.ok).map((row) => row.reason);
      console.info("[argus-front-draft-load]", JSON.stringify({
        comparableEnquiries: 100, attempted: attempted.length,
        drafted: drafts.length, pendingOwnerApprovals: draftApprovals,
        failures: Object.fromEntries([...new Set(failures)].map((reason) => [reason, failures.filter((entry) => entry === reason).length])),
        noCustomerOrPurchaseSend: getRecordedTransportMessages().every((mail) => ["RFQ_INITIAL", "NEGOTIATION"].includes(mail.kind)),
        bulkDraftMs: Math.round(performance.now() - bulkStart), totalMs: Math.round(performance.now() - started),
      }));
      expect(attempted).toHaveLength(100);
      expect(failures).toEqual([]);
      expect(drafts).toHaveLength(100);
      expect(new Set(drafts.map((row) => row.enquiryId)).size).toBe(100);
      expect(draftApprovals).toBe(100);
      expect(drafts.every((row) => !row.sentAt && !["APPROVED", "SENT"].includes(row.status) && row.total > 0)).toBe(true);
      expect(await db.salesOrder.count()).toBe(0);
      expect(await db.purchaseOrder.count()).toBe(0);
      expect(getRecordedTransportMessages()).toHaveLength(negotiate ? 4 : 2);
      expect(getRecordedTransportMessages().every((mail) => ["RFQ_INITIAL", "NEGOTIATION"].includes(mail.kind))).toBe(true);
      expect(forbiddenCalls).toEqual([]);
    });
  } finally {
    env.WEB_SEARCH_PROVIDER = previousSearchMode;
    env.TAVILY_API_KEY = previousSearchKey;
    network.mockRestore();
    setPublicPageFetcherForTests(null);
    setSourcingClock(null);
    resetRecordedTransportMessages();
  }
}, allDrafts ? 240_000 : 180_000);
