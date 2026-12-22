import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { saveSourcingPolicy } from "../src/lib/unattended/policy";
import { computeAllocationCandidate } from "../src/lib/unattended/allocation";
import { parseSupplierReply, type SupplierReplyRow } from "../src/lib/unattended/extract";
import { applyOfferSelection, previewOfferSelection } from "../src/lib/unattended/selection";
import { canSeeSupplierCosts } from "../src/lib/auth";
import { lockCommercialEnquiry } from "../src/lib/commercial/enquiryLock";
import { decideApproval } from "../src/lib/workflow/approvals";
import { dispatchPendingForEnquiry, enqueueUnattendedMessage } from "../src/lib/unattended/planning";

const RUN = randomUUID().slice(0, 8);
const NOW = new Date("2026-12-18T09:00:00.000Z");
const REQUIRED = new Date("2026-12-23T23:59:59.000Z");

describe("Argus supplier selection and override", () => {
  let orgId: string;
  let enquiryId: string;
  let item1: string;
  let item2: string;
  let offerA1: string;
  let offerA2: string;
  let offerB1: string;
  let offerBareFreight: string;
  let offerExpired: string;
  let offerOffSpec: string;
  let offerInfeasible: string;
  let approvalId: string;

  beforeAll(async () => {
    setSourcingClock(NOW);
    const org = await rawDb.organization.create({
      data: {
        slug: `argus-select-${RUN}`,
        name: `Argus Selection ${RUN}`,
        country: "AE",
        timezone: "Asia/Dubai",
        defaultCurrency: "AED",
        quotationPrefix: "QT",
        status: "ACTIVE",
        taxEnabled: false,
        minMarginPct: 0,
      },
    });
    orgId = org.id;
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      await saveSourcingPolicy(
        {
          outreachEnabled: true,
          followUpEnabled: false,
          negotiationEnabled: false,
          customerQuotingEnabled: false,
          purchasingEnabled: false,
          resaleMode: false,
          maxItemsPerEnquiry: 10,
          maxNegotiationRounds: 0,
          maxOrderValueAed: null,
          maxEnquiryExposureAed: null,
          maxOrdersPerSupplier: 5,
          allowSplitFulfilment: true,
          allowSurplusPurchases: false,
          planningDeadlineHours: 24,
          quoteValidityDays: 30,
          markupPct: 15,
          marginFloorPct: 0,
          paused: false,
        },
        { label: "Selection Test" },
      );
      const enquiry = await db.enquiry.create({
        data: {
          publicRef: `ENQ-SEL-${RUN}`,
          channel: "MANUAL",
          rawText: "Two line selection test",
          customerName: "Selection Buyer",
          currency: "AED",
          status: "SOURCING",
          deliveryDate: REQUIRED,
        },
      });
      enquiryId = enquiry.id;
      const i1 = await db.enquiryItem.create({
        data: {
          enquiryId,
          lineNo: 1,
          description: "Gate valve DN25 SS316",
          quantity: 10,
          unit: "pcs",
          quantityToSource: 10,
          missingFields: "[]",
          reviewStatus: "CONFIRMED",
          inventoryStatus: "NONE",
          quantityFromStock: 0,
        },
      });
      const i2 = await db.enquiryItem.create({
        data: {
          enquiryId,
          lineNo: 2,
          description: "Ball valve DN25 SS316",
          quantity: 5,
          unit: "pcs",
          quantityToSource: 5,
          missingFields: "[]",
          reviewStatus: "CONFIRMED",
          inventoryStatus: "NONE",
          quantityFromStock: 0,
        },
      });
      item1 = i1.id;
      item2 = i2.id;
      for (const item of [i1, i2]) {
        await db.sourcingDiscoveryLine.create({
          data: {
            enquiryId,
            enquiryItemId: item.id,
            resultJson: JSON.stringify({ action: "DISCOVER", toSource: item.quantity }),
          },
        });
      }

      const supplierA = await db.supplier.create({
        data: { name: "Supplier Alpha", email: "alpha@example.test", status: "ACTIVE", identityStatus: "VERIFIED" },
      });
      const supplierB = await db.supplier.create({
        data: { name: "Supplier Bravo", email: "bravo@example.test", status: "ACTIVE", identityStatus: "VERIFIED" },
      });
      const threadA = await db.supplierThread.create({
        data: { enquiryId, supplierId: supplierA.id, supplierEmail: supplierA.email!, status: "ACTIVE", token: `tok-a-${RUN}`, correlationToken: `corr-a-${RUN}` },
      });
      const threadB = await db.supplierThread.create({
        data: { enquiryId, supplierId: supplierB.id, supplierEmail: supplierB.email!, status: "ACTIVE", token: `tok-b-${RUN}`, correlationToken: `corr-b-${RUN}` },
      });
      const supplierC = await db.supplier.create({ data: { name: "Supplier Charlie", email: "c@example.test", status: "ACTIVE", identityStatus: "VERIFIED" } });
      const supplierD = await db.supplier.create({ data: { name: "Supplier Delta", email: "d@example.test", status: "ACTIVE", identityStatus: "VERIFIED" } });
      const supplierE = await db.supplier.create({ data: { name: "Supplier Echo", email: "e@example.test", status: "ACTIVE", identityStatus: "VERIFIED" } });
      const threadC = await db.supplierThread.create({
        data: { enquiryId, supplierId: supplierC.id, supplierEmail: "c@example.test", status: "ACTIVE", token: `tok-c-${RUN}`, correlationToken: `corr-c-${RUN}` },
      });
      const threadD = await db.supplierThread.create({
        data: { enquiryId, supplierId: supplierD.id, supplierEmail: "d@example.test", status: "ACTIVE", token: `tok-d-${RUN}`, correlationToken: `corr-d-${RUN}` },
      });
      const threadE = await db.supplierThread.create({
        data: { enquiryId, supplierId: supplierE.id, supplierEmail: "e@example.test", status: "ACTIVE", token: `tok-e-${RUN}`, correlationToken: `corr-e-${RUN}` },
      });
      const makeOffer = async (input: {
        threadId: string;
        supplierId: string;
        supplierName: string;
        enquiryItemId: string;
        unitPrice: number;
        leadTimeDays: number;
        freightPerShipment?: number;
        priceBasis?: string;
        source?: { replyId: string; row: SupplierReplyRow };
        exclusionReason?: string | null;
        validityDate?: Date | null;
        matchStatus?: string;
        eligible?: boolean;
        quantityAvailable?: number | null;
      }) =>
        db.sourcingOfferVersion.create({
          data: {
            enquiryId,
            enquiryItemId: input.enquiryItemId,
            threadId: input.threadId,
            supplierId: input.supplierId,
            supplierName: input.supplierName,
            version: 1,
            status: "VALID",
            responseStatus: "QUOTED",
            unitPrice: input.unitPrice,
            currency: "AED",
            priceBasis: input.priceBasis ?? "DELIVERED",
            exclusionReason: input.exclusionReason ?? null,
            quantityAvailable: input.quantityAvailable ?? 100,
            leadTimeDays: input.leadTimeDays,
            freightPerShipment: input.freightPerShipment ?? 0,
            sourceReplyId: input.source?.replyId,
            evidenceJson: input.source ? JSON.stringify({
              sourceRef: input.source.row.sourceRef,
              quoteWideExw: input.source.row.quoteWideExw,
              quoteWideSingleShipment: input.source.row.quoteWideSingleShipment,
              standardCharges: input.source.row.standardCharges,
            }) : undefined,
            validityDate: input.validityDate === undefined ? new Date("2027-01-30T00:00:00.000Z") : input.validityDate,
            matchStatus: input.matchStatus ?? "EXACT",
            eligible: input.eligible ?? true,
            receivedAt: NOW,
          },
        });

      offerA1 = (
        await makeOffer({
          threadId: threadA.id,
          supplierId: supplierA.id,
          supplierName: supplierA.name,
          enquiryItemId: item1,
          unitPrice: 100,
          leadTimeDays: 4,
        })
      ).id;
      offerA2 = (
        await makeOffer({
          threadId: threadA.id,
          supplierId: supplierA.id,
          supplierName: supplierA.name,
          enquiryItemId: item2,
          unitPrice: 50,
          leadTimeDays: 4,
        })
      ).id;
      // This suite starts after reply matching. Seed an already-matched synthetic
      // receipt, but derive its commercial evidence from actual authored text.
      const bravoBody = [
        "Currency: AED. Offer validity: 2027-01-30.",
        "Price basis: EXW.",
        "Standard freight AED 5 per shipment.",
        "All quoted lines will ship together in one combined shipment.",
        "Line 1 | SKU BRAVO-DN25 | Gate valve DN25 SS316 | Qty: 10 pcs | AED 110 per pc | available 100 pcs | lead time: 1 day | valid until 2027-01-30",
        "",
        "On Tue, Dec 15, 2026, Procurement wrote:",
        "> Standard freight USD 900 per shipment.",
      ].join("\n");
      const bravoParsed = await parseSupplierReply({body:bravoBody, now:NOW});
      expect(bravoParsed.rows).toHaveLength(1);
      const [bravoTerms] = bravoParsed.rows;
      expect(bravoTerms).toMatchObject({lineNo:1, quantity:10, unitPrice:110, currency:"AED", priceBasis:"EX_WORKS",
        freightPerShipment:5, leadTimeDays:1, quoteWideExw:"Price basis: EXW.",
        quoteWideSingleShipment:"All quoted lines will ship together in one combined shipment."});
      expect(bravoTerms.standardCharges).toEqual([{kind:"STANDARD_FREIGHT", coverage:"NOT_PROVEN_INCLUDED",
        sourceRef:"Reply body standard shipment terms", statement:"Standard freight AED 5 per shipment."}]);
      if(bravoTerms.unitPrice==null||bravoTerms.leadTimeDays==null||bravoTerms.freightPerShipment==null||!bravoTerms.validityDate){
        throw new Error("The synthetic current Bravo quote was not fully parsed.");
      }
      const bravoReply=await db.supplierEmailReply.create({data:{
        supplierId:supplierB.id, provider:"GMAIL", externalMessageId:`selection-bravo-${RUN}@example.test`,
        fromAddress:supplierB.email!, subject:`Re: RFQ [ARGUS-RFQ:${threadB.correlationToken}]`, bodySummary:bravoBody,
        extractedJson:JSON.stringify(bravoParsed), extractionStatus:"EXTRACTED", matchingStatus:"MATCHED",
        correlationJson:JSON.stringify({method:"CORRELATION_TOKEN",threadId:threadB.id}), receivedAt:NOW, processedAt:NOW,
      }});
      offerB1 = (
        await makeOffer({
          threadId: threadB.id,
          supplierId: supplierB.id,
          supplierName: supplierB.name,
          enquiryItemId: item1,
          unitPrice: bravoTerms.unitPrice,
          leadTimeDays: bravoTerms.leadTimeDays,
          freightPerShipment: bravoTerms.freightPerShipment,
          priceBasis: bravoTerms.priceBasis,
          validityDate: new Date(bravoTerms.validityDate),
          matchStatus: "EQUIVALENT",
          source: { replyId: bravoReply.id, row: bravoTerms },
        })
      ).id;
      const bareSupplier = await db.supplier.create({
        data: {name:"Unscoped Freight", email:"unscoped-freight@example.test", status:"ACTIVE", identityStatus:"VERIFIED"},
      });
      const bareThread = await db.supplierThread.create({
        data: {enquiryId, supplierId:bareSupplier.id, supplierEmail:bareSupplier.email!, status:"ACTIVE",
          token:`tok-bare-${RUN}`, correlationToken:`corr-bare-${RUN}`},
      });
      offerBareFreight = (await makeOffer({
        threadId:bareThread.id, supplierId:bareSupplier.id, supplierName:bareSupplier.name, enquiryItemId:item1,
        unitPrice:1, leadTimeDays:1, freightPerShipment:5, priceBasis:"EX_WORKS",
      })).id;
      offerExpired = (
        await makeOffer({
          threadId: threadC.id,
          supplierId: supplierC.id,
          supplierName: supplierC.name,
          enquiryItemId: item1,
          unitPrice: 90,
          leadTimeDays: 1,
          validityDate: new Date("2026-12-01T00:00:00.000Z"),
        })
      ).id;
      offerOffSpec = (
        await makeOffer({
          threadId: threadD.id,
          supplierId: supplierD.id,
          supplierName: supplierD.name,
          enquiryItemId: item1,
          unitPrice: 80,
          leadTimeDays: 1,
          matchStatus: "MISMATCH",
          eligible: false,
          exclusionReason: "Offer does not meet the required specification.",
        })
      ).id;
      offerInfeasible = (
        await makeOffer({
          threadId: threadE.id,
          supplierId: supplierE.id,
          supplierName: supplierE.name,
          enquiryItemId: item1,
          unitPrice: 70,
          leadTimeDays: 30,
        })
      ).id;

      const approval = await db.approval.create({
        data: {
          type: "CUSTOMER_QUOTATION",
          entityType: "CustomerQuotation",
          entityId: `quote-${RUN}`,
          enquiryId,
          status: "PENDING",
          requestedBy: "SYSTEM",
        },
      });
      approvalId = approval.id;
    });
  });

  afterAll(async () => {
    await rawDb.organization.deleteMany({ where: { id: orgId } }).catch(() => undefined);
  });

  it("starts with supplier A as automatic winner and previews B without writing", async () => {
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      const initial = await computeAllocationCandidate(enquiryId);
      expect(initial.summary.standardTotal).toBe(1250);
      const initialLines = JSON.parse(initial.plan.linesJson) as Array<{ enquiryItemId: string; offerVersionId: string; supplierName: string }>;
      const line1 = initialLines.find((line) => line.enquiryItemId === item1);
      expect(line1?.offerVersionId).toBe(offerA1);
      expect(line1?.supplierName).toBe("Supplier Alpha");

      const plansBefore = await db.sourcingAllocationPlan.count({ where: { enquiryId } });
      const outboundBefore = await db.outboundMessage.count();
      const preview = await previewOfferSelection({ enquiryId, offerVersionId: offerB1 });
      expect(preview.ok).toBe(true);
      if (!preview.ok) return;
      expect(preview.preview.standardTotal).toBe(1355);
      expect(preview.preview.feasible).toBe(true);
      expect(preview.previous.standardTotal).toBe(1250);
      expect(await db.sourcingAllocationPlan.count({ where: { enquiryId } })).toBe(plansBefore);
      expect(await db.outboundMessage.count()).toBe(outboundBefore);
    });
  });

  it("cannot pin a bare freight amount even when the EXW goods are cheaper", async () => {
    await runWithTenant({ organizationId:orgId, source:"test" }, async () => {
      const before=await db.sourcingAllocationPlan.findFirstOrThrow({where:{enquiryId},orderBy:{version:"desc"}});
      const outboxBefore=await db.outboundMessage.count();
      const reason=/Ex-works standard freight.*explicit currency.*one-shipment declaration/i;
      expect(await previewOfferSelection({enquiryId,offerVersionId:offerBareFreight})).toMatchObject({ok:false,error:reason});
      expect(await applyOfferSelection({enquiryId,offerVersionId:offerBareFreight})).toMatchObject({ok:false,error:reason});
      const after=await db.sourcingAllocationPlan.findFirstOrThrow({where:{enquiryId},orderBy:{version:"desc"}});
      expect(after.id).toBe(before.id);
      expect(Number(after.standardTotal)).toBe(1250);
      expect(await db.outboundMessage.count()).toBe(outboxBefore);
    });
  });

  it("applies B as exact offer-version constraint, recalculates freight, invalidates approvals, and persists through reload/replay", async () => {
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      const outboundBefore = await db.outboundMessage.count();
      const sourcingBefore = await db.sourcingMessage.count();
      const poBefore = await db.purchaseOrder.count();
      const applied = await applyOfferSelection({ enquiryId, offerVersionId: offerB1, actorLabel: "Owner" });
      if (!applied.ok) console.log("APPLY ERROR:", applied.error);
      expect(applied.ok).toBe(true);
      if (!applied.ok) return;
      expect(applied.summary.standardTotal).toBe(1355);
      const plan = await db.sourcingAllocationPlan.findFirstOrThrow({ where: { id: applied.planId }, include: { lines: true } });
      const line1 = plan.lines.find((line) => line.enquiryItemId === item1);
      expect(line1?.offerVersionId).toBe(offerB1);
      expect(line1?.supplierName).toBe("Supplier Bravo");
      expect(Number(line1?.lineTotal)).toBe(1100);
      expect(JSON.parse(plan.overridesJson)).toEqual({ [item1]: offerB1 });
      const suppliers = JSON.parse(plan.suppliersJson) as Array<{ supplierName: string; freightMinor: number; totalMinor: number }>;
      const bravo = suppliers.find((entry) => entry.supplierName === "Supplier Bravo");
      expect(bravo?.freightMinor).toBe(500);
      expect(bravo?.totalMinor).toBe(110500);
      expect(await db.outboundMessage.count()).toBe(outboundBefore);
      expect(await db.sourcingMessage.count()).toBe(sourcingBefore);
      expect(await db.purchaseOrder.count()).toBe(poBefore);
      const approval = await db.approval.findFirstOrThrow({ where: { id: approvalId } });
      expect(approval.status).toBe("CHANGES_REQUESTED");
      expect(approval.invalidatedAt).not.toBeNull();

      // Reload / worker replay: recomputing without explicit overrides keeps B.
      const replay = await computeAllocationCandidate(enquiryId);
      expect(replay.summary.standardTotal).toBe(1355);
      const replayLines = JSON.parse(replay.plan.linesJson) as Array<{ enquiryItemId: string; offerVersionId: string }>;
      const replayLine = replayLines.find((line) => line.enquiryItemId === item1);
      expect(replayLine?.offerVersionId).toBe(offerB1);
      expect(JSON.parse(replay.plan.overridesJson)).toEqual({ [item1]: offerB1 });
    });
  });

  it("rejects expired, off-spec, and infeasible choices without overwriting the draft", async () => {
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      const latestBefore = await db.sourcingAllocationPlan.findFirstOrThrow({ where: { enquiryId }, orderBy: { version: "desc" } });
      for (const [offerId, pattern] of [
        [offerExpired, /expired/i],
        [offerOffSpec, /specification/i],
        [offerInfeasible, /cannot be applied|infeasible|deadline|uncovered/i],
      ] as const) {
        const preview = await previewOfferSelection({ enquiryId, offerVersionId: offerId });
        expect(preview.ok).toBe(false);
        if (!preview.ok) expect(preview.error).toMatch(pattern);
        const applied = await applyOfferSelection({ enquiryId, offerVersionId: offerId });
        expect(applied.ok).toBe(false);
      }
      const latestAfter = await db.sourcingAllocationPlan.findFirstOrThrow({ where: { enquiryId }, orderBy: { version: "desc" } });
      expect(latestAfter.id).toBe(latestBefore.id);
      expect(latestAfter.standardTotal?.toString()).toBe("1355");
      expect(JSON.parse(latestAfter.overridesJson)).toEqual({ [item1]: offerB1 });
    });
  });

  it("does not replace an allocation while a related commercial draft is approved, queued, or retryable", async () => {
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      const latestPlan = () => db.sourcingAllocationPlan.findFirstOrThrow({
        where: { enquiryId },
        orderBy: { version: "desc" },
      });
      const before = await latestPlan();
      const quote = await db.customerQuotation.create({
        data: { enquiryId, quoteNumber: "Q-selection-guard", customerName: "Synthetic buyer", currency: "AED", status: "APPROVED" },
      });
      const rejected = await applyOfferSelection({ enquiryId, offerVersionId: offerA1 });
      expect(rejected).toMatchObject({ ok: false, error: /approved or queued/i });
      expect((await latestPlan()).id).toBe(before.id);
      expect((await db.customerQuotation.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe("APPROVED");

      await db.customerQuotation.update({ where: { id: quote.id }, data: { status: "SENT", sentAt: NOW } });
      const message = await db.sourcingMessage.create({
        data: {
          enquiryId,
          kind: "CUSTOMER_PO",
          operationKey: "selection-guard-purchase",
          recipient: "supplier@example.test",
          status: "QUEUED",
        },
      });
      for (const status of ["QUEUED", "FAILED_SAFE", "UNCERTAIN"]) {
        await db.sourcingMessage.update({ where: { id: message.id }, data: { status } });
        expect(await applyOfferSelection({ enquiryId, offerVersionId: offerA1 })).toMatchObject({
          ok: false, error: /approved or queued/i,
        });
        expect((await latestPlan()).id).toBe(before.id);
      }

      await db.sourcingMessage.update({ where: { id: message.id }, data: { status: "CANCELLED" } });
      const applied = await applyOfferSelection({ enquiryId, offerVersionId: offerA1 });
      expect(applied).toMatchObject({ ok: true, offerVersionId: offerA1 });
      expect((await db.customerQuotation.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe("SENT");
    });
  });

  it("serializes an owner quotation approval with a concurrent offer change", async () => {
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      const owner = await db.user.create({
        data: { email: "pin-race-owner@example.test", name: "Fixture Owner", passwordHash: "not-a-login", role: "OWNER" },
      });
      const makeQuote = async (version: number) => {
        const quote = await db.customerQuotation.create({
          data: {
            enquiryId, version, quoteNumber: `Q-PIN-RACE-${version}`,
            customerName: "Synthetic", currency: "AED", status: "AWAITING_APPROVAL",
          },
        });
        const approval = await db.approval.create({
          data: { type: "CUSTOMER_QUOTATION", entityType: "CustomerQuotation", entityId: quote.id, enquiryId },
        });
        return { quote, approval };
      };
      const first = await makeQuote(2);
      const before = await db.sourcingAllocationPlan.findFirstOrThrow({ where: { enquiryId }, orderBy: { version: "desc" } });
      let completeApproval!: () => void;
      let approvalHasLock!: () => void;
      const queued = new Promise<void>((resolve) => { approvalHasLock = resolve; });
      const finish = new Promise<void>((resolve) => { completeApproval = resolve; });
      const committing = db.$transaction(async (tx) => {
        await lockCommercialEnquiry(tx, enquiryId);
        approvalHasLock();
        await finish;
        await tx.approval.update({ where: { id: first.approval.id }, data: { status: "APPROVED", decidedById: owner.id } });
        await tx.customerQuotation.update({ where: { id: first.quote.id }, data: { status: "APPROVED", approvedById: owner.id } });
      });
      await queued;
      const competingPin = applyOfferSelection({ enquiryId, offerVersionId: offerB1 });
      completeApproval();
      await committing;
      expect(await competingPin).toMatchObject({ ok: false, error: /approved or queued/i });
      expect((await db.sourcingAllocationPlan.findFirstOrThrow({ where: { enquiryId }, orderBy: { version: "desc" } })).id).toBe(before.id);
      await db.customerQuotation.update({ where: { id: first.quote.id }, data: { status: "SENT", sentAt: NOW } });

      const second = await makeQuote(3);
      const choose = () => applyOfferSelection({ enquiryId, offerVersionId: offerB1 });
      const approve = () => decideApproval({ approvalId: second.approval.id, decision: "APPROVED", userId: owner.id, actorLabel: "Fixture Owner" });
      const [selectionResult, approvalResult] = await Promise.all([choose(), approve()]);
      expect(Number(selectionResult.ok) + Number(approvalResult.ok)).toBe(1);
      const approval = await db.approval.findUniqueOrThrow({ where: { id: second.approval.id } });
      const quote = await db.customerQuotation.findUniqueOrThrow({ where: { id: second.quote.id } });
      expect(approval.status).toBe(selectionResult.ok ? "CHANGES_REQUESTED" : "APPROVED");
      expect(quote.status).toBe(selectionResult.ok ? "AWAITING_APPROVAL" : "APPROVED");
      if (approvalResult.ok) {
        await db.customerQuotation.update({ where: { id: second.quote.id }, data: { status: "SENT", sentAt: NOW } });
      }
    });
  });

  it("refuses an UNKNOWN specification even if flagged eligible and drops it on pinned replay", async () => {
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      const applied = await applyOfferSelection({ enquiryId, offerVersionId: offerB1 });
      expect(applied).toMatchObject({ ok: true, offerVersionId: offerB1 });
      await db.sourcingOfferVersion.update({
        where: { id: offerB1 },
        data: { matchStatus: "UNKNOWN", eligible: true },
      });
      expect(await previewOfferSelection({ enquiryId, offerVersionId: offerB1 })).toMatchObject({
        ok: false, error: /verified specification/i,
      });
      expect(await applyOfferSelection({ enquiryId, offerVersionId: offerB1 })).toMatchObject({
        ok: false, error: /verified specification/i,
      });
      const replay = await computeAllocationCandidate(enquiryId);
      expect(JSON.parse(replay.plan.overridesJson)).toEqual({});
      const lines = JSON.parse(replay.plan.linesJson) as Array<{ enquiryItemId: string; offerVersionId: string }>;
      expect(lines.find((line) => line.enquiryItemId === item1)?.offerVersionId).toBe(offerA1);
    });
  });

  it("cancels a commercial outbox claim queued from a superseded allocation without sending", async () => {
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      const policy = await saveSourcingPolicy({ customerQuotingEnabled: true, resaleMode: true, commercialWorkflow: "LEGACY_STANDING" });
      const prior = await computeAllocationCandidate(enquiryId);
      await db.sourcingAllocationPlan.update({ where: { id: prior.plan.id }, data: { status: "RELEASED" } });
      expect(await applyOfferSelection({ enquiryId, offerVersionId: offerA1 })).toMatchObject({ ok: true });

      // Model an older worker completing its enqueue after the newer pin committed.
      const quote = await db.customerQuotation.create({
        data: {
          enquiryId, version: 4, quoteNumber: "Q-PIN-SUPERSEDED", customerName: "Synthetic",
          customerEmail: "buyer@example.test", subtotal: 10, total: 10, currency: "AED", status: "APPROVED",
          items: { create: [{ description: "Fixture item", quantity: 1, unit: "pcs", unitPrice: 10, lineTotal: 10 }] },
        },
      });
      const queued = await enqueueUnattendedMessage({
        enquiryId, threadId: null, kind: "CUSTOMER_QUOTE", round: quote.version,
        operationKey: "selection-superseded-send", recipient: "buyer@example.test",
        subject: "Synthetic quotation", body: "This must never be delivered.",
        policyVersion: policy.version, decision: { relatedId: quote.id, planId: prior.plan.id },
      });
      expect(queued.created).toBe(true);
      expect(await dispatchPendingForEnquiry(enquiryId)).toMatchObject({ attempted: 0, sent: 0, blocked: 1 });
      const [message, ledger] = await Promise.all([
        db.sourcingMessage.findUniqueOrThrow({ where: { id: queued.message!.id } }),
        db.outboundMessage.findUniqueOrThrow({ where: { id: queued.outboundId! } }),
      ]);
      expect(message).toMatchObject({ status: "CANCELLED", error: /sourcing plan changed/i });
      expect(ledger).toMatchObject({ status: "CANCELLED", attempts: 0 });
    });
  });

  it("keeps supplier costs restricted for staff", () => {
    const staff = {
      id: "staff",
      email: "staff@example.test",
      name: "Staff",
      role: "STAFF" as const,
      permissions: ["enquiries.view" as const],
      organizationId: orgId,
      organizationSlug: "x",
      organizationName: "X",
      organizationStatus: "ACTIVE",
      organizationTimezone: "Asia/Dubai",
    };
    expect(canSeeSupplierCosts(staff)).toBe(false);
  });
});
