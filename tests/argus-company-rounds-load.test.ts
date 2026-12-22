import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { ingestUnattendedSupplierReply } from "../src/lib/unattended/replies";
import { processSourcingRound, runCompanySourcingTick } from "../src/lib/unattended/rounds";
import { getRecordedTransportMessages, resetRecordedTransportMessages } from "../src/lib/unattended/transport";

// Opt in on a dedicated localhost cluster. Never use the application database.
const enabled = process.env.ARGUS_LOAD_ACCEPTANCE === "1";

it.skipIf(!enabled)("consolidates 100 enquiries / 1,000 lines into 400 groups and sends each supplier one recorded RFQ", async () => {
  const database = new URL(process.env.TEST_DATABASE_URL ?? "invalid://missing");
  if (database.protocol !== "postgresql:" || database.hostname !== "127.0.0.1" ||
      database.pathname !== "/argus_load_100_e2e" || process.env.ARGUS_TRANSPORT !== "recording" ||
      process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL) {
    throw new Error("Load acceptance requires the isolated argus_load_100_e2e loopback database and recording transport.");
  }
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("HTTP is prohibited in synthetic load acceptance.");
  });
  const started = performance.now();
  const now = new Date("2026-12-21T06:00:00.000Z");
  const seededAt = new Date("2026-12-20T09:00:00.000Z");
  const run = randomUUID().slice(0, 8);
  const organizationId = "org-load-100-" + run;
  resetRecordedTransportMessages();
  setSourcingClock(now);

  try {
    await rawDb.organization.create({
      data: {
        id: organizationId, slug: "load-100-" + run, name: "Synthetic load", email: "procurement@load-100.example",
        country: "AE", timezone: "Asia/Dubai", defaultCurrency: "AED", quotationPrefix: "SYN", status: "ACTIVE",
      },
    });
    await runWithTenant({ organizationId, source: "test" }, async () => {
      await db.sourcingPolicy.create({
        data: {
          organizationId, outreachEnabled: true, sourcingMode: "COMPANY_ROUNDS", commercialWorkflow: "OWNER_APPROVAL",
          businessTimezone: "Asia/Dubai", roundTimesJson: '["10:00"]', businessDaysJson: "[1,2,3,4,5,6,7]",
          holidaysJson: "[]", maxLinesPerRound: 2000, batchAttachmentThreshold: 25,
        },
      });
      await db.sourcingRound.create({
        data: {
          organizationId, roundKey: "PRIOR-" + run, scheduledFor: new Date("2026-12-20T06:00:00.000Z"),
          cutoffAt: new Date("2026-12-20T06:00:00.000Z"), timezone: "Asia/Dubai", status: "CLOSED",
        },
      });
      const suppliers = Array.from({ length: 9 }, (_, index) => ({
        id: "load-supplier-" + run + "-" + index,
        name: "Synthetic Supplier " + index,
        email: "supplier-" + index + "@load-100.example",
        start: index < 2 ? 0 : (index - 1) * 50,
        end: index === 1 ? 20 : index < 2 ? 50 : index * 50,
      }));
      await db.supplier.createMany({
        data: suppliers.map(({ id, name, email }) => ({ id, name, email, organizationId, status: "ACTIVE" })),
      });
      const enquiries = Array.from({ length: 100 }, (_, index) => ({
        id: "load-enquiry-" + run + "-" + index,
        organizationId, publicRef: "LOAD-" + run + "-" + index,
        channel: "EMAIL" as const, customerName: "Synthetic Buyer " + index,
        customerEmail: "buyer-" + index + "@customers.load-100.example",
        rawText: "Synthetic RFQ " + index, currency: "AED", status: "READY", createdAt: seededAt,
      }));
      await db.enquiry.createMany({ data: enquiries });
      const items = Array.from({ length: 1000 }, (_, index) => {
        const productIndex = index % 400;
        const size = (productIndex + 1) + " inch";
        const quantity = 1 + index % 4;
        return {
          productIndex,
          id: "load-line-" + run + "-" + index,
          organizationId, enquiryId: enquiries[Math.floor(index / 10)].id, lineNo: 1 + index % 10,
          description: "SS316 Ball Valve " + size + " PN16 Flanged", category: "Valves", material: "SS316",
          size, pressureRating: "PN16", unit: "pcs", quantity,
          reviewStatus: "CONFIRMED", inventoryStatus: "NONE", quantityFromStock: 0, quantityToSource: quantity,
          // Historical fixture: the completed discovery follows the last item edit. Never use today’s DB time for an earlier simulated round.
          createdAt:new Date(seededAt.getTime()-1800000),updatedAt:new Date(seededAt.getTime()-1800000),
          sourcingStatus: "NOT_STARTED",
        };
      });
      await db.enquiryItem.createMany({ data: items.map(({ productIndex: _productIndex, ...item }) => item) });
      await db.sourcingDiscoveryLine.createMany({
        data: items.map((item) => ({
          organizationId, enquiryId: item.enquiryId, enquiryItemId: item.id, status: "DONE", completedAt: seededAt,
          resultJson: JSON.stringify({
            action: "DISCOVER", stockQty: 0, toSource: item.quantity,
            qualified: suppliers.filter(({ start, end }) => item.productIndex >= start && item.productIndex < end)
              .map(({ id, name, email }) => ({
                supplierId: id, supplierName: name, supplierEmail: email, vendorType: "PROSPECT", score: 0.9,
                sources: ["INTERNAL_CATALOG"], evidence: [],
              })),
          }),
        })),
      });

      await db.sourcingCandidateEvidence.createMany({ data: items.flatMap(item =>
        suppliers.filter(s => item.productIndex >= s.start && item.productIndex < s.end).map(s => ({
          organizationId, enquiryId: item.enquiryId, enquiryItemId: item.id, supplierId: s.id, supplierName: s.name,
          source: "INTERNAL_CATALOG", qualified: true, evidenceJson: JSON.stringify({ capabilityText: item.description }),
        }))) });
      const roundStarted = performance.now();
      const tick = await runCompanySourcingTick();
      const roundMs = performance.now() - roundStarted;
      expect(tick.roundsProcessed).toBe(1);
      expect(tick.discovery.lines).toBe(0);
      const round = tick.results[0];
      expect(round).toMatchObject({ status: "DISPATCHED", demands: { created: 1000 }, batches: { created: 9, dispatched: 9, lines: 420, unresolved: 0 } });

      const demands = await db.sourcingDemand.findMany({
        where: { organizationId, roundId: round.roundId },
        select: { id: true, enquiryId: true, enquiryItemId: true, canonicalKey: true, quantity: true, status: true },
      });
      expect(demands).toHaveLength(1000);
      expect(new Set(demands.map((row) => row.enquiryId)).size).toBe(100);
      expect(new Set(demands.map((row) => row.canonicalKey)).size).toBe(400);
      expect(demands.every((row) => row.status === "BATCHED")).toBe(true);
      const demandByItem = new Map(demands.map((row) => [row.enquiryItemId, row]));

      const batches = await db.sourcingBatch.findMany({
        where: { organizationId, roundId: round.roundId },
        include: { lines: { include: { allocations: true }, orderBy: { lineNo: "asc" } } },
      });
      expect(batches).toHaveLength(9);
      for (const supplier of suppliers) {
        const batch = batches.find((entry) => entry.supplierId === supplier.id)!;
        expect(batch).toBeDefined();
        expect(batch.status).toBe("SENT");
        expect(batch.lines).toHaveLength(supplier.end - supplier.start);
        expect(new Set(batch.lines.map((line) => line.canonicalKey)).size).toBe(batch.lines.length);
        const expectedAllocations = items.filter((item) => item.productIndex >= supplier.start && item.productIndex < supplier.end);
        const actualAllocations = batch.lines.flatMap((line) => line.allocations);
        expect(actualAllocations).toHaveLength(expectedAllocations.length);
        expect(actualAllocations.map((entry) => entry.demandId).sort()).toEqual(
          expectedAllocations.map((item) => demandByItem.get(item.id)!.id).sort(),
        );
        const expectedQuantity = expectedAllocations.reduce((sum, item) => sum + item.quantity, 0);
        expect(actualAllocations.reduce((sum, entry) => sum + Number(entry.quantity), 0)).toBe(expectedQuantity);
        for (const line of batch.lines) {
          expect(line.allocations.length).toBeGreaterThan(1);
          expect(Number(line.quantity)).toBe(line.allocations.reduce((sum, entry) => sum + Number(entry.quantity), 0));
        }
      }
      const initialMessages = await db.sourcingMessage.count({ where: { organizationId, kind: "RFQ_INITIAL" } });
      expect(initialMessages).toBe(9);
      const recorded = getRecordedTransportMessages();
      expect(recorded).toHaveLength(9);
      expect(new Set(recorded.flatMap((message) => message.to)).size).toBe(9);
      expect(recorded.every((message) => !JSON.stringify(message).includes("@customers.load-100.example"))).toBe(true);

      const replayStarted = performance.now();
      const tickReplay = await runCompanySourcingTick();
      expect(tickReplay.roundsProcessed).toBe(0);
      expect((await processSourcingRound(round.roundId))?.skipped).toBe(true);
      expect(await db.sourcingMessage.count({ where: { organizationId, kind: "RFQ_INITIAL" } })).toBe(9);
      expect(getRecordedTransportMessages()).toHaveLength(9);
      const replayMs = performance.now() - replayStarted;

      // One representative partial reply at this round size, not a 200-email or provider benchmark.
      const first = batches.find((batch) => batch.supplierId === suppliers[0].id)!;
      const reply = {
        provider: "GMAIL" as const, externalMessageId: "load-reply-" + run, from: suppliers[0].email,
        subject: "Re: RFQ [ARGUS-RFQ:" + first.correlationToken + "]",
        body: first.lines.slice(0, 3).map((line) =>
          ["Line " + line.lineNo, "SKU " + line.lineRef, line.description, "10 pcs", "AED 91.50 per pc delivered",
            "available 100 pcs", "lead time: 2 days", "valid until 2026-12-31"].join(" | "),
        ).join("\n"),
        attachments: [],
      };
      const replyStarted = performance.now();
      const response = await ingestUnattendedSupplierReply(reply);
      const replyMs = performance.now() - replyStarted;
      expect(response).toMatchObject({ handled: true, status: "MATCHED", quotedLines: 3 });
      const expectedOfferedItems = first.lines.slice(0, 3).flatMap((line) => line.allocations.map((allocation) => allocation.enquiryItemId)).sort();
      async function offeredItems() {
        return (await db.sourcingOfferVersion.findMany({ where: { batchId: first.id }, select: { enquiryItemId: true } }))
          .map((version) => version.enquiryItemId).sort();
      }
      expect(await offeredItems()).toEqual(expectedOfferedItems);
      expect((await ingestUnattendedSupplierReply(reply))?.duplicate).toBe(true);
      expect(await offeredItems()).toEqual(expectedOfferedItems);
      expect(network).not.toHaveBeenCalled();
      console.info("[argus-load]", JSON.stringify({
        enquiries: enquiries.length, enquiryLines: items.length, groups: 400,
        supplierBatches: batches.length, supplierLines: round.batches.lines, initialRfqs: initialMessages,
        roundMs: Math.round(roundMs), replayMs: Math.round(replayMs), replyMs: Math.round(replyMs),
        totalMs: Math.round(performance.now() - started), transport: "recording", providerRequests: 0,
      }));
    });
  } finally {
    setSourcingClock(null);
    resetRecordedTransportMessages();
    network.mockRestore();
  }
}, 180_000);
