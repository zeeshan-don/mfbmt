import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeEach } from "vitest";
import { db } from "@/lib/db";
import { recordLearningEvent } from "@/lib/learning/events";
import {
  upsertKnowledgeRecord,
  approveKnowledgeRecord,
  rejectKnowledgeRecord,
  deactivateKnowledgeRecord,
  revalidateKnowledgeRecord,
  findActiveKnowledge,
  knowledgeCounts,
  knowledgeRecordCountByStatus,
} from "@/lib/learning/knowledge";
import {
  retrieveBusinessContext,
  decideAutomation,
  processLearningEvent,
} from "@/lib/learning";
import { KNOWLEDGE_STATUS_WITH_RANK } from "@/lib/learning/types";

describe("Business learning engine", () => {
  const ORG = "org_mfbmt";

  beforeEach(async () => {
    await db.$transaction(async () => {
      await db.learningEvent.deleteMany();
      await db.knowledgeRecord.deleteMany();
    });
  });

  describe("event recording", () => {
    it("records a durable learning event for a product correction", async () => {
      const enquiry = await db.enquiry.create({
        data: {
          organizationId: ORG,
          publicRef: `LRN-${randomUUID().slice(0, 8)}`,
          channel: "MANUAL",
          status: "DRAFT",
          rawText: "10mm steel bolt",
        },
      });
      const item = await db.enquiryItem.create({
        data: {
          enquiryId: enquiry.id,
          description: "10mm steel bolt",
          category: "fasteners",
          quantity: 10,
          unit: "pcs",
        },
      });

      const event = await recordLearningEvent({
        type: "PRODUCT_CORRECTED",
        organizationId: ORG,
        sourceEnquiryId: enquiry.id,
        sourceEnquiryItemId: item.id,
        actorLabel: "owner",
        payloadJson: { oldDescription: "10mm steel bolt", material: "steel" },
      });

      const recorded = await db.learningEvent.findUnique({ where: { id: event.id } });
      expect(recorded).toBeTruthy();
      expect(recorded?.type).toBe("PRODUCT_CORRECTED");
      expect(recorded?.status).toBe("RECORDED");
      expect(JSON.parse(recorded?.payloadJson ?? "{}")).toMatchObject({ oldDescription: "10mm steel bolt" });
    });

    it("is idempotent: replaying the same dedupe key returns the existing event", async () => {
      const evt = await recordLearningEvent({
        type: "SUPPLIER_SELECTED",
        organizationId: ORG,
        sourceEnquiryId: "enq-dup",
        supplierId: "sup-dup",
        actorLabel: "owner",
        payloadJson: { reason: "preferred" },
      });

      const replay = await recordLearningEvent({
        type: "SUPPLIER_SELECTED",
        organizationId: ORG,
        sourceEnquiryId: "enq-dup",
        supplierId: "sup-dup",
        actorLabel: "owner",
        payloadJson: { reason: "preferred" },
      });

      expect(evt.id).toBe(replay.id);

      const count = await db.learningEvent.count({
        where: { organizationId: ORG, type: "SUPPLIER_SELECTED" },
      });
      expect(count).toBe(1);
    });

    it("supplies a supplier record when applicable", async () => {
      const supplier = await db.supplier.create({
        data: {
          organizationId: ORG,
          name: "Acme Fasteners",
          domain: "acme.example",
          status: "ACTIVE",
        },
      });

      const event = await recordLearningEvent({
        type: "SUPPLIER_DISCOVERED",
        organizationId: ORG,
        supplierId: supplier.id,
        actorLabel: "system",
        payloadJson: { source: "directory search" },
      });

      const recorded = await db.learningEvent.findUnique({ where: { id: event.id } });
      expect(recorded?.supplierId).toBe(supplier.id);
    });
  });

  describe("product alias + spec learning", () => {
    it("learns an alias from a product correction and retrieves it for the same description", async () => {
      const enquiry = await db.enquiry.create({
        data: {
          organizationId: ORG,
          publicRef: `LRN-${randomUUID().slice(0, 8)}`,
          channel: "MANUAL",
          status: "DRAFT",
          rawText: "LED panel 60x60 40W cool white",
        },
      });
      const item = await db.enquiryItem.create({
        data: {
          enquiryId: enquiry.id,
          description: "LED panel 60x60 40W cool white",
          category: null,
          quantity: 1,
          unit: "pcs",
        },
      });

      const correctionEvent = await recordLearningEvent({
        type: "PRODUCT_CORRECTED",
        organizationId: ORG,
        sourceEnquiryId: enquiry.id,
        sourceEnquiryItemId: item.id,
        actorLabel: "owner",
        payloadJson: {
          oldDescription: "LED panel 60x60 40W cool white",
          description: "LED panel 600x600 40W cool white",
          material: "aluminium",
        },
      });

      await processLearningEvent(correctionEvent.id, { organizationId: ORG, tenantId: ORG });

      const ctx = await retrieveBusinessContext({
        tenantId: ORG,
        enquiryId: enquiry.id,
        itemDescriptions: ["LED panel 600x600 40W cool white"],
        itemCategories: [null],
      });

      const first = ctx.products[0];
      expect(first.alias).toMatchObject({
        from: "LED panel 600x600 40W cool white",
        to: "LED panel 60x60 40W cool white",
      });
      expect(ctx.products).toHaveLength(1);
    });

    it("applies a learned alias when the enquiry uses the alias wording", async () => {
      const item = await db.enquiryItem.create({
        data: {
          enquiryId: (await db.enquiry.create({
            data: { organizationId: ORG, publicRef: `LRN-${randomUUID().slice(0, 8)}`, channel: "MANUAL", status: "DRAFT", rawText: "fluorescent tube" },
          })).id,
          description: "fluorescent tube",
          category: null,
          quantity: 1,
          unit: "pcs",
        },
      });

      const aliasSeedEvent = await recordLearningEvent({
        type: "PRODUCT_CORRECTED",
        organizationId: ORG,
        sourceEnquiryId: item.enquiryId,
        sourceEnquiryItemId: item.id,
        actorLabel: "owner",
        payloadJson: {
          oldDescription: "fluorescent tube",
          description: "LED tube T8 18W",
        },
      });
      await processLearningEvent(aliasSeedEvent.id, { organizationId: ORG, tenantId: ORG });

      const ctx = await retrieveBusinessContext({
        tenantId: ORG,
        itemDescriptions: ["fluorescent tube"],
        itemCategories: [null],
      });

      expect(ctx.products[0].alias).toMatchObject({
        from: "fluorescent tube",
        to: "LED tube T8 18W",
      });
    });

    it("learns a spec correction and makes it retrievable under the corrected description", async () => {
      const enquiry = await db.enquiry.create({
        data: {
          organizationId: ORG,
          publicRef: `LRN-${randomUUID().slice(0, 8)}`,
          channel: "MANUAL",
          status: "DRAFT",
          rawText: "stainless steel bolt",
        },
      });
      const item = await db.enquiryItem.create({
        data: {
          enquiryId: enquiry.id,
          description: "stainless steel bolt",
          category: "fasteners",
          quantity: 1,
          unit: "pcs",
        },
      });

      await recordLearningEvent({
        type: "PRODUCT_CORRECTED",
        organizationId: ORG,
        sourceEnquiryId: enquiry.id,
        sourceEnquiryItemId: item.id,
        actorLabel: "owner",
        payloadJson: {
          oldDescription: "stainless steel bolt",
          description: "stainless steel bolt",
          material: "SS304",
        },
      });
      await processLearningEvent(await eventIdFromLast(ORG), { organizationId: ORG, tenantId: ORG });

      const ctx = await retrieveBusinessContext({
        tenantId: ORG,
        enquiryId: enquiry.id,
        itemDescriptions: ["stainless steel bolt"],
        itemCategories: ["fasteners"],
      });

      expect(ctx.products[0].specCorrection.material).toBe("SS304");
    });
  });

  describe("supplier intelligence discipline", () => {
    it("records a supplier as DISCOVERED, not verified", async () => {
      const supplier = await db.supplier.create({
        data: {
          organizationId: ORG,
          name: "Acme Fasteners",
          domain: "acme.example",
          status: "ACTIVE",
        },
      });

      await recordLearningEvent({
        type: "SUPPLIER_DISCOVERED",
        organizationId: ORG,
        supplierId: supplier.id,
        actorLabel: "system",
        payloadJson: { source: "supplier directory search" },
      });

      await processLearningEvent(await eventIdFromLast(ORG), { organizationId: ORG, tenantId: ORG });

      const ctx = await retrieveBusinessContext({
        tenantId: ORG,
        itemDescriptions: [],
        itemCategories: [],
        supplierIds: [supplier.id],
      });

      expect(ctx.suppliers.discoveredIds.has(supplier.id)).toBe(true);
      expect(ctx.suppliers.deliveredIds.has(supplier.id)).toBe(false);
      expect(ctx.suppliers.selectedIds.has(supplier.id)).toBe(false);
    });

    it("records a supplier quotation but does not treat it as a confirmed outcome", async () => {
      const supplier = await db.supplier.create({
        data: {
          organizationId: ORG,
          name: "Torg Quoters",
          domain: "torg.example",
          status: "ACTIVE",
        },
      });

      await recordLearningEvent({
        type: "SUPPLIER_QUOTED",
        organizationId: ORG,
        sourceEnquiryId: "enq-quote",
        supplierId: supplier.id,
        actorLabel: "system",
        payloadJson: { quoteId: "q-1", unitPrice: 12.5, currency: "USD" },
      });
      await processLearningEvent(await eventIdFromLast(ORG), { organizationId: ORG, tenantId: ORG });

      const ctx = await retrieveBusinessContext({
        tenantId: ORG,
        itemDescriptions: [],
        itemCategories: [],
        supplierIds: [supplier.id],
      });

      expect(ctx.suppliers.quotedIds.has(supplier.id)).toBe(true);
      expect(ctx.suppliers.deliveredIds.has(supplier.id)).toBe(false);
    });

    it("records a supplier selection but does not claim delivery success", async () => {
      const offerSupplier = await db.supplier.create({
        data: {
          organizationId: ORG,
          name: "Selected Supply Co",
          domain: "selected.example",
          status: "ACTIVE",
        },
      });

      await recordLearningEvent({
        type: "SUPPLIER_SELECTED",
        organizationId: ORG,
        sourceEnquiryId: "enq-sel",
        supplierId: offerSupplier.id,
        actorLabel: "owner",
        payloadJson: { reason: "best price" },
      });
      await processLearningEvent(await eventIdFromLast(ORG), { organizationId: ORG, tenantId: ORG });

      const ctx = await retrieveBusinessContext({
        tenantId: ORG,
        itemDescriptions: [],
        itemCategories: [],
        supplierIds: [offerSupplier.id],
      });

      expect(ctx.suppliers.selectedIds.has(offerSupplier.id)).toBe(true);
      expect(ctx.suppliers.deliveredIds.has(offerSupplier.id)).toBe(false);
    });

    it("only records a CONFIRMED_OUTCOME when a delivery proof arrives, not when an order is created", async () => {
      const supplier = await db.supplier.create({
        data: {
          organizationId: ORG,
          name: "Delivery Test Supplier",
          domain: "delivery.example",
          status: "ACTIVE",
        },
      });

      await recordLearningEvent({
        type: "ORDER_CREATED",
        organizationId: ORG,
        sourceEnquiryId: "enq-po",
        supplierId: supplier.id,
        actorLabel: "owner",
        payloadJson: { purchaseOrderId: "po-1" },
      });
      await processLearningEvent(await eventIdFromLast(ORG), { organizationId: ORG, tenantId: ORG });

      let ctx = await retrieveBusinessContext({
        tenantId: ORG,
        itemDescriptions: [],
        itemCategories: [],
        supplierIds: [supplier.id],
      });

      expect(ctx.suppliers.deliveredIds.has(supplier.id)).toBe(false);

      await recordLearningEvent({
        type: "DELIVERY_PROVED",
        organizationId: ORG,
        sourceEnquiryId: "enq-po",
        supplierId: supplier.id,
        actorLabel: "owner",
        payloadJson: { deliveryId: "d-1", deliveredAt: new Date().toISOString() },
      });
      await processLearningEvent(await eventIdFromLast(ORG), { organizationId: ORG, tenantId: ORG });

      ctx = await retrieveBusinessContext({
        tenantId: ORG,
        itemDescriptions: [],
        itemCategories: [],
        supplierIds: [supplier.id],
      });

      expect(ctx.suppliers.deliveredIds.has(supplier.id)).toBe(true);
    });
  });

  describe("retrieval discipline", () => {
    it("retrieves only relevant knowledge, never the full history", async () => {
      await upsertKnowledgeRecord({
        kind: "PRODUCT_ALIAS",
        status: "HUMAN_CORRECTED",
        scope: "TENANT",
        subjectKey: "unrelated-product",
        attribute: "alias",
        valueJson: { from: "zzz", to: "zzz-corrected" },
        confidence: 0.8,
        evidenceJson: [{ source: "owner_correction" }],
        createdByLabel: "owner",
      });

      await upsertKnowledgeRecord({
        kind: "SUPPLIER_OBSERVATION",
        status: "CONFIRMED_OUTCOME",
        scope: "SUPPLIER",
        scopeRef: "sup-unrelated",
        subjectKey: "sup-unrelated",
        attribute: "delivered",
        valueJson: { claim: "DELIVERED", supplierId: "sup-unrelated" },
        confidence: 0.9,
        evidenceJson: [{ source: "delivery" }],
        createdByLabel: "system",
      });

      const ctx = await retrieveBusinessContext({
        tenantId: ORG,
        itemDescriptions: ["relevant item"],
        itemCategories: [null],
        supplierIds: [],
      });

      expect(ctx.products[0].alias).toBeNull();
      expect(ctx.suppliers.deliveredIds.size).toBe(0);
    });
  });

  describe("decision policy", () => {
    it("allows automatic execution for a verified, low-risk product match", () => {
      const result = decideAutomation({
        decisionType: "match_known_product",
        knowledgeStatus: "VERIFIED",
        evidenceCount: 3,
        hasOutcome: false,
        risk: "low",
        hasKnownConflict: false,
      });
      expect(result).toBe("AUTO_EXECUTE");
    });

    it("requires review for a human-corrected alias when the category is high risk", () => {
      const result = decideAutomation({
        decisionType: "apply_alias",
        knowledgeStatus: "HUMAN_CORRECTED",
        evidenceCount: 2,
        hasOutcome: false,
        risk: "high",
        hasKnownConflict: false,
      });
      expect(result).toBe("REQUIRE_REVIEW");
    });

    it("blocks an excluded supplier from being surfaced", () => {
      const result = decideAutomation({
        decisionType: "prioritise_supplier",
        knowledgeStatus: "HUMAN_CORRECTED",
        evidenceCount: 1,
        hasOutcome: false,
        risk: "medium",
        hasKnownConflict: false,
        supplierClaim: "EXCLUDED",
      });
      expect(result).toBe("BLOCK");
    });

    it("requires review for a discovered supplier", () => {
      const result = decideAutomation({
        decisionType: "prioritise_supplier",
        knowledgeStatus: "DISCOVERED",
        evidenceCount: 1,
        hasOutcome: false,
        risk: "low",
        hasKnownConflict: false,
        supplierClaim: null,
      });
      expect(result).toBe("REQUIRE_REVIEW");
    });
  });

  describe("conflict and supersession", () => {
    it("creates a new versioned record instead of overwriting an existing one with a different value", async () => {
      await upsertKnowledgeRecord({
        kind: "PRODUCT_SPEC",
        status: "HUMAN_CORRECTED",
        scope: "PRODUCT",
        scopeRef: "scope-1",
        subjectKey: "bolt",
        attribute: "material",
        valueJson: { field: "material", value: "SS304" },
        confidence: 0.85,
        evidenceJson: [{ source: "owner_correction" }],
        createdByLabel: "owner",
      });

      await upsertKnowledgeRecord({
        kind: "PRODUCT_SPEC",
        status: "HUMAN_CORRECTED",
        scope: "PRODUCT",
        scopeRef: "scope-1",
        subjectKey: "bolt",
        attribute: "material",
        valueJson: { field: "material", value: "SS316" },
        confidence: 0.85,
        evidenceJson: [{ source: "owner_correction" }],
        createdByLabel: "owner",
      });

      const active = await findActiveKnowledge(ORG, "PRODUCT_SPEC", "PRODUCT", "bolt", "material");
      expect(active).toBeTruthy();
      expect(JSON.parse(active!.valueJson).value).toBe("SS316");
    });

    it("preserves the original record for audit when a value is corrected", async () => {
      await upsertKnowledgeRecord({
        kind: "PRODUCT_SPEC",
        status: "HUMAN_CORRECTED",
        scope: "PRODUCT",
        scopeRef: "scope-a",
        subjectKey: "fastener",
        attribute: "grade",
        valueJson: { field: "grade", value: "8.8" },
        originalValueJson: { field: "grade", value: "unspecified" },
        confidence: 0.85,
        evidenceJson: [{ source: "owner_correction" }],
        createdByLabel: "owner",
      });

      await upsertKnowledgeRecord({
        kind: "PRODUCT_SPEC",
        status: "HUMAN_CORRECTED",
        scope: "PRODUCT",
        scopeRef: "scope-a",
        subjectKey: "fastener",
        attribute: "grade",
        valueJson: { field: "grade", value: "10.9" },
        originalValueJson: { field: "grade", value: "8.8" },
        confidence: 0.85,
        evidenceJson: [{ source: "owner_correction" }],
        createdByLabel: "owner",
      });

      const latest = await findActiveKnowledge(ORG, "PRODUCT_SPEC", "PRODUCT", "fastener", "grade");
      expect(latest).toBeTruthy();
      expect(JSON.parse(latest!.originalValueJson!).value).toBe("8.8");
      expect(JSON.parse(latest!.valueJson).value).toBe("10.9");
    });
  });

  describe("workflow rules and preferences", () => {
    it("approves a workflow rule so a deterministic decision engine may use it", async () => {
      const rule = await upsertKnowledgeRecord({
        kind: "WORKFLOW_RULE",
        status: "PROPOSED",
        scope: "CATEGORY",
        scopeRef: "fasteners",
        subjectKey: "mandatory-certification",
        attribute: "materialCertification",
        valueJson: { material: "SS316", certification: "mill_certification_required" },
        confidence: 0.9,
        evidenceJson: [{ source: "owner_approval" }],
        createdByLabel: "owner",
      });

      const approved = await approveKnowledgeRecord(rule.id, "user-owner", "owner");
      expect(approved?.status).toBe("APPROVED");
    });

    it("rejects a proposed rule without activating it", async () => {
      const rule = await upsertKnowledgeRecord({
        kind: "WORKFLOW_RULE",
        status: "PENDING_APPROVAL",
        scope: "CATEGORY",
        scopeRef: "fasteners",
        subjectKey: "rejected-rule",
        attribute: "materialCertification",
        valueJson: { material: "unverified", certification: "not_needed" },
        confidence: 0.5,
        evidenceJson: [{ source: "suggestion" }],
        createdByLabel: "system",
      });

      const rejected = await rejectKnowledgeRecord(rule.id, "owner");
      expect(rejected?.status).toBe("REJECTED");
    });

    it("deactivates stale knowledge so retrieval does not treat it as current", async () => {
      const stale = await upsertKnowledgeRecord({
        kind: "BUSINESS_PREFERENCE",
        status: "VERIFIED",
        scope: "TENANT",
        subjectKey: "purchaseRegion",
        attribute: "region",
        valueJson: { region: "unverified-region", updatedAt: new Date().toISOString() },
        confidence: 0.9,
        evidenceJson: [{ source: "preference" }],
        createdByLabel: "owner",
      });

      const deactivated = await deactivateKnowledgeRecord(stale.id, "owner");
      expect(deactivated?.status).toBe("STALE");
    });

    it("revalidates stale knowledge", async () => {
      const stale = await upsertKnowledgeRecord({
        kind: "BUSINESS_PREFERENCE",
        status: "STALE",
        scope: "TENANT",
        subjectKey: "purchaseRegion",
        attribute: "region",
        valueJson: { region: "revalidated-region", updatedAt: new Date().toISOString() },
        confidence: 0.9,
        evidenceJson: [{ source: "preference" }],
        createdByLabel: "owner",
      });

      const revalidated = await revalidateKnowledgeRecord(stale.id, "owner");
      expect(revalidated?.status).toBe("VERIFIED");
    });
  });

  describe("tenant isolation", () => {
    it("knowledge is scoped to the recording tenant", async () => {
      // Two real tenants from the global fixture: knowledge must never leak
      // across them, even when both descriptions match.
      const A = ORG;
      const B = "org_ogs";

      await upsertKnowledgeRecord({
        kind: "PRODUCT_ALIAS",
        status: "HUMAN_CORRECTED",
        scope: "TENANT",
        subjectKey: "tenant-a-only",
        attribute: "alias",
        valueJson: { from: "xyz", to: "xyz-corrected" },
        confidence: 0.8,
        evidenceJson: [{ source: "owner_correction" }],
        createdByLabel: "owner",
        organizationId: A,
      });

      await upsertKnowledgeRecord({
        kind: "PRODUCT_ALIAS",
        status: "HUMAN_CORRECTED",
        scope: "TENANT",
        subjectKey: "tenant-b-only",
        attribute: "alias",
        valueJson: { from: "abc", to: "abc-corrected" },
        confidence: 0.8,
        evidenceJson: [{ source: "owner_correction" }],
        createdByLabel: "owner",
        organizationId: B,
      });

      const ctxA = await retrieveBusinessContext({
        tenantId: A,
        itemDescriptions: ["xyz"],
        itemCategories: [null],
      });
      const ctxB = await retrieveBusinessContext({
        tenantId: B,
        itemDescriptions: ["abc"],
        itemCategories: [null],
      });

      expect(ctxA.products[0].alias?.to).toBe("xyz-corrected");
      expect(ctxB.products[0].alias?.to).toBe("abc-corrected");
      expect(ctxA.products[0].alias?.to).not.toBe("abc-corrected");
      expect(ctxB.products[0].alias?.to).not.toBe("xyz-corrected");
    });
  });

  describe("dashboard counts", () => {
    it("aggregated counts reflect actual records", async () => {
      await upsertKnowledgeRecord({
        kind: "PRODUCT_ALIAS",
        status: "HUMAN_CORRECTED",
        scope: "TENANT",
        subjectKey: "alias-1",
        attribute: "alias",
        valueJson: { from: "a", to: "b" },
        confidence: 0.8,
        evidenceJson: [{ source: "owner_correction" }],
        createdByLabel: "owner",
      });

      await upsertKnowledgeRecord({
        kind: "PRODUCT_SPEC",
        status: "INFERRED",
        scope: "TENANT",
        subjectKey: "spec-1",
        attribute: "material",
        valueJson: { field: "material", value: "inferred" },
        confidence: 0.5,
        evidenceJson: [{ source: "ai" }],
        createdByLabel: "system",
      });

      const counts = await knowledgeCounts(ORG);
      expect(counts.total).toBeGreaterThanOrEqual(2);
      expect(counts.authoritative).toBeGreaterThanOrEqual(1);

      const byStatus = await knowledgeRecordCountByStatus(ORG, KNOWLEDGE_STATUS_WITH_RANK);
      expect(byStatus).toBeInstanceOf(Array);
      expect(byStatus.some((r) => r.status === "HUMAN_CORRECTED")).toBe(true);
      expect(byStatus.some((r) => r.status === "INFERRED")).toBe(true);
    });
  });
});

async function eventIdFromLast(orgId: string): Promise<string> {
  const rows = await db.learningEvent.findMany({
    where: { organizationId: orgId },
    orderBy: { createdAt: "desc" },
    take: 1,
    select: { id: true },
  });
  return rows[0]?.id ?? "";
}
