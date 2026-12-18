import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { buildPlanPayload, createOrUpdateCollectionPlan, freezeOutreachPlan, queuePlanAmendments } from "../src/lib/unattended/planning";

it("ranks, groups, and reserves at most three automatic RFQ contacts per line under concurrent retries", async () => {
  const id = "shortlist-" + randomUUID();
  await rawDb.organization.create({ data: { id, slug: id, name: "Test RFQ shortlist" } });
  try {
    await runWithTenant({ organizationId: id, source: "test" }, async () => {
      await db.sourcingPolicy.create({ data: { organizationId: id, outreachEnabled: true, commercialWorkflow: "OWNER_APPROVAL" } });
      const enquiry = await db.enquiry.create({
        data: { publicRef: id, rawText: "Two different sizes", channel: "MANUAL", status: "SOURCING" },
      });
      const makeItem = (lineNo: number, size: string) => db.enquiryItem.create({
        data: { enquiryId: enquiry.id, lineNo, description: "Gate valve " + size, size,
          material: "SS316", standard: "API 600", quantity: 10, unit: "pcs" },
      });
      const item1 = await makeItem(1, "DN25");
      const item2 = await makeItem(2, "DN50");
      const addSupplier = (name: string) => db.supplier.create({
        data: { name: "RFQ Vendor " + name, email: "sales@" + name + ".example", website: "https://" + name + ".example",
          status: "ACTIVE", identityStatus: "VERIFIED" },
      });
      const names = ["weak", "strong", "mid", "exact", "other", "placeholder", "unchecked"];
      const [weak, strong, mid, exact, other, placeholder, unchecked] = await Promise.all(names.map(addSupplier));
      async function saveCandidate(item: typeof item1, supplier: typeof weak, capabilityText: string, source = "INTERNAL_CATALOG", contactProvenance?: object) {
        await db.sourcingCandidateEvidence.create({
          data: { enquiryId: enquiry.id, enquiryItemId: item.id, supplierId: supplier.id, supplierName: supplier.name,
            qualified: true, score: 1, source, evidenceJson: JSON.stringify({ capabilityText, contactProvenance, sourceUrl: supplier.website }) },
        });
        return { supplierId: supplier.id, supplierName: supplier.name, supplierEmail: supplier.email, vendorType: "APPROVED", score: 1, sources: [source] };
      }
      async function snapshot(item: typeof item1, qualified: object[]) {
        const resultJson = JSON.stringify({ action: "DISCOVER", toSource: 10, qualified });
        await db.sourcingDiscoveryLine.upsert({
          where: { enquiryId_enquiryItemId: { enquiryId: enquiry.id, enquiryItemId: item.id } },
          create: { enquiryId: enquiry.id, enquiryItemId: item.id, resultJson, status: "DONE" },
          update: { resultJson },
        });
      }
      const comparison = item1.description + " SS316 API 600";
      await db.supplierQuote.create({
        data: { supplierId: placeholder.id, enquiryId: enquiry.id, token: randomUUID(), status: "REQUESTED", expiresAt: new Date(),
          items: { create: { organizationId: id, description: comparison, quantity: 10, unitPrice: 50 } } },
      });
      const first = [
        await saveCandidate(item1, weak, "Gate valves"),
        await saveCandidate(item1, unchecked, comparison, "SEARCH", { hasPublishedEmail: true, hasPublicEmail: false }),
        await saveCandidate(item1, placeholder, comparison, "PRIOR_QUOTE"),
        await saveCandidate(item1, other, "Gate valves"),
        await saveCandidate(item1, mid, "Gate valve SS316"),
        await saveCandidate(item1, strong, "Gate valve DN25 SS316"),
        await saveCandidate(item1, exact, comparison),
      ];
      await snapshot(item1, first);
      await snapshot(item2, [
        await saveCandidate(item2, strong, "Gate valve DN50 SS316"),
        await saveCandidate(item2, exact, "Gate valve DN50 SS316 API 600"),
      ]);
      expect((await buildPlanPayload(enquiry.id)).lines.map((line) => line.supplierIds)).toEqual([
        [exact.id, strong.id, mid.id], [exact.id, strong.id],
      ]);
      const freezes = await Promise.all([freezeOutreachPlan(enquiry.id), freezeOutreachPlan(enquiry.id)]);
      expect(freezes.map((row) => row.createdMessages).sort()).toEqual([0, 3]);
      expect(new Set(freezes.map((row) => row.planId)).size).toBe(1);
      const staleCollector = await createOrUpdateCollectionPlan(enquiry.id);
      expect(staleCollector.plan.id).toBe(freezes[0].planId);
      expect(staleCollector.plan.status).toBe("FROZEN");
      const initial = await db.sourcingMessage.findMany({
        where: { enquiryId: enquiry.id, kind: "RFQ_INITIAL" }, orderBy: { recipient: "asc" },
      });
      expect(initial.map((message) => message.recipient)).toEqual([exact.email, mid.email, strong.email]);
      expect(initial.find((x) => x.recipient === exact.email)?.body).toMatch(/DN25[\s\S]*DN50/);
      expect(initial.find((x) => x.recipient === mid.email)?.body).not.toMatch(/DN50/);
      expect(initial.every((message) => message.status === "QUEUED")).toBe(true);

      // Losing old evidence doesn't rotate already-reserved slots or cancel pending bids.
      const late = await addSupplier("late");
      const lateLine1 = await saveCandidate(item1, late, comparison);
      await snapshot(item1, [lateLine1, ...first.slice(0, 4)]);
      const item3 = await makeItem(3, "DN80");
      await snapshot(item3, [
        await saveCandidate(item3, exact, "Gate valve DN80 SS316 API 600"),
        await saveCandidate(item3, late, "Gate valve DN80 SS316 API 600"),
      ]);
      const amendments = await Promise.all([queuePlanAmendments(enquiry.id), queuePlanAmendments(enquiry.id)]);
      expect(amendments.map((row) => row.createdMessages).sort()).toEqual([0, 2]);
      expect(amendments.every((row) => row.removedLines === 0)).toBe(true);
      expect(await db.supplierThreadLine.count({ where: { enquiryItemId: item1.id, state: "ACTIVE" } })).toBe(3);
      expect(await db.supplierThreadLine.count({ where: { enquiryItemId: item3.id, state: "ACTIVE" } })).toBe(2);
      const history = await db.sourcingMessage.findMany({ where: { enquiryId: enquiry.id } });
      expect(history.filter((row) => row.kind === "RFQ_INITIAL")).toHaveLength(4);
      expect(history.filter((row) => row.kind === "RFQ_AMENDMENT").map((row) => row.recipient)).toEqual([exact.email]);
      expect(history.every((row) => row.status === "QUEUED")).toBe(true);
    });
  } finally {
    await rawDb.organization.delete({ where: { id } });
  }
}, 60_000);
