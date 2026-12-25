/* eslint-disable no-console */
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { rawDb, db } from "../../src/lib/db";
import { runWithTenant } from "../../src/lib/tenant";
import { setSourcingClock } from "../../src/lib/unattended/clock";
import { saveSourcingPolicy } from "../../src/lib/unattended/policy";
import { ingestInboundMessage, extractEnquiryById } from "../../src/lib/workflow/enquiry";
import { processJob } from "../../src/lib/workflow/process";
import { runUnattendedForEnquiry, sendDailyDigestIfDue } from "../../src/lib/unattended/orchestrator";
import { ingestSupplierReply } from "../../src/lib/workflow/supplierReply";
import { recordCustomerAcceptanceReview } from "../../src/lib/orders/customerAcceptance";
import { recordSupplierAcknowledgement } from "../../src/lib/orders/purchaseOrders";
import { recordGoodsReceipt } from "../../src/lib/orders/receipts";
import { recordDelivery, recordProofOfDelivery } from "../../src/lib/orders/delivery";
import * as fixtures from "../fixtures/argus-unattended";
import { seedPreCutoverClassifiedEnquiryForRegression } from "../fixtures/preCutoverClassifiedEnquiry";

export function assertIsolatedTestEnvironment() {
  const url = process.env.DATABASE_URL ?? "";
  const parsed = new URL(url);
  if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) {
    throw new Error("Refusing to run acceptance against a non-local database.");
  }
  if (!/e2e/i.test(parsed.pathname) && !/test/i.test(parsed.pathname)) {
    throw new Error("Refusing to run acceptance: database name must be an isolated test/e2e database.");
  }
  if (process.env.NODE_ENV !== "test" && process.env.ARGUS_TRANSPORT !== "recording") {
    throw new Error("Recording transport is required for acceptance runs.");
  }
}

export type SourcingAcceptanceSummary = Awaited<ReturnType<typeof runSourcingAcceptance>>;

export async function runSourcingAcceptance(options: {
  historicalCheckpoint: "precutover-classified";
  runId?: string;
  logPrefix?: string;
  resale?: boolean;
  purchasingEnabled?: boolean;
  maxOrderValueAed?: number | null;
  maxEnquiryExposureAed?: number | null;
  acceptanceOverrides?: { priceDeltaOnFirst?: number; quantityDeltaOnFirst?: number; omitLastLine?: boolean };
  postQuotePolicy?: { maxEnquiryExposureAed?: number | null; maxOrderValueAed?: number | null };
  ownerEmail?: string;
  ownerPassword?: string;
}) {
  assertIsolatedTestEnvironment();
  if (options.historicalCheckpoint !== "precutover-classified") throw new Error("This commercial regression requires an explicitly persisted pre-cutover enquiry checkpoint.");
  const log = (label: string, ...args: unknown[]) => console.log(`[${options.logPrefix ?? "acceptance"}] ${label}`, ...args);
  const runId = options.runId ?? randomUUID().slice(0, 8);
  const org = await rawDb.organization.create({
    data: {
      slug: `argus-acceptance-${runId}`,
      name: `Argus Acceptance ${runId}`,
      country: "AE",
      timezone: "Asia/Dubai",
      defaultCurrency: "AED",
      quotationPrefix: "QT",
      status: "ACTIVE",
      taxEnabled: false,
      minMarginPct: 0,
    },
  });

  return runWithTenant({ organizationId: org.id, source: "test" }, async () => {
    setSourcingClock(fixtures.FIXTURE_NOW);
    const ownerPassword = options.ownerPassword ?? "not-used-in-acceptance";
    const ownerEmail = options.ownerEmail ?? `owner-${runId}@argus.example`;
    const owner = await db.user.create({
      data: {
        email: ownerEmail,
        name: "Acceptance Owner",
        passwordHash: options.ownerPassword ? await bcrypt.hash(ownerPassword, 10) : ownerPassword,
        role: "OWNER",
      },
    });
    let staffCredentials: { email: string; password: string } | null = null;
    if (options.ownerPassword) {
      const staffPassword = `${ownerPassword}-staff`;
      await db.user.create({
        data: {
          email: `staff-${ownerEmail}`,
          name: "Restricted Cost Viewer",
          passwordHash: await bcrypt.hash(staffPassword, 10),
          role: "STAFF",
          permissions: JSON.stringify(["enquiries.view"]),
        },
      });
      staffCredentials = { email: `staff-${ownerEmail}`, password: staffPassword };
    }
    const customer = await db.customer.create({
      data: {
        name: fixtures.FIXTURE_CUSTOMER.name,
        email: fixtures.FIXTURE_CUSTOMER.email,
        phone: fixtures.FIXTURE_CUSTOMER.phone,
        tier: "STANDARD",
      },
    });
    await db.pricingRule.create({
      data: { scope: "GLOBAL", type: "TARGET_MARGIN", value: 20, priority: 1, isActive: true },
    });
    const policy = await saveSourcingPolicy(
      {
        outreachEnabled: true,
        followUpEnabled: true,
        negotiationEnabled: true,
        customerQuotingEnabled: Boolean(options.resale),
        purchasingEnabled: options.purchasingEnabled ?? Boolean(options.resale),
        resaleMode: Boolean(options.resale),
        maxItemsPerEnquiry: 50,
        maxNegotiationRounds: 1,
        maxOrderValueAed: options.maxOrderValueAed ?? null,
        maxEnquiryExposureAed: options.maxEnquiryExposureAed ?? null,
        maxOrdersPerSupplier: 5,
        allowSplitFulfilment: true,
        allowSurplusPurchases: false,
        planningDeadlineHours: 4,
        quoteValidityDays: 30,
        markupPct: 20,
        marginFloorPct: 0,
        paused: false,
      },
      { id: owner.id, label: "Acceptance Owner" },
    );

    const suppliers: Record<"A" | "B" | "C", { id: string; email: string; name: string }> = {} as never;
    for (const key of ["A", "B", "C"] as const) {
      const fixture = fixtures.FIXTURE_SUPPLIERS[key];
      const created = await db.supplier.create({
        data: {
          name: fixture.name,
          email: fixture.email,
          status: "ACTIVE",
          identityStatus: "VERIFIED",
          country: "AE",
          notes: "Acceptance fixture supplier",
        },
      });
      suppliers[key] = { id: created.id, email: fixture.email, name: fixture.name };
    }
    const blocked = await db.supplier.create({
      data: { name: "Blocked Valves", email: "blocked@valves.example", status: "BLOCKED", identityStatus: "VERIFIED" },
    });
    const dnc = await db.supplier.create({
      data: { name: "Do Not Contact Valves", email: "dnc@valves.example", status: "ACTIVE", identityStatus: "VERIFIED", doNotContact: true },
    });
    const bounced = await db.supplier.create({
      data: { name: "Bounced Valves", email: "bounced@valves.example", status: "ACTIVE", identityStatus: "VERIFIED", bouncedAt: new Date("2026-12-01T00:00:00Z") },
    });
    const sample = await db.supplier.create({
      data: { name: "SAMPLE Valves", email: "sample@valves.example", status: "ACTIVE", identityStatus: "VERIFIED" },
    });
    const excluded = await db.supplier.create({
      data: { name: "Excluded Contact Valves", email: "excluded@valves.example", status: "ACTIVE", identityStatus: "VERIFIED" },
    });
    await db.excludedContact.create({
      data: { identifier: "excluded@valves.example", category: "OTHER", label: "Acceptance exclusion" },
    });
    const alias = await db.supplier.create({
      data: { name: "Alpha Valves Alias", email: fixtures.FIXTURE_SUPPLIERS.A.email, status: "ACTIVE", identityStatus: "UNVERIFIED" },
    });

    const workbook = await fixtures.makeArgusWorkbook();
    const externalMessageId = `argus-workbook-${runId}@customer.example`;
    const received = await ingestInboundMessage({
      channel: "EMAIL",
      externalMessageId,
      from: `${fixtures.FIXTURE_CUSTOMER.name} <${fixtures.FIXTURE_CUSTOMER.email}>`,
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
      receivedAt: fixtures.FIXTURE_NOW,
      attachments: [{ filename: "Customer-RFQ-50-Lines.xlsx", buffer: workbook }],
    });
    if (received.duplicate) throw new Error("Workbook ingest unexpectedly duplicated.");
    // This 14 Dec 2026 corpus exercises the commercial contract of a legacy
    // enquiry already classified before native cutover, not a current email.
    // Retain exact workbook bytes and establish that historical checkpoint
    // explicitly; current missing-consent intake must still hold normally.
    await db.message.update({where:{id:received.messageId},data:{createdAt:fixtures.FIXTURE_NOW}});
    const enquiryId = await seedPreCutoverClassifiedEnquiryForRegression(org.id, received.messageId, "previously-classified");
    const extracted = await extractEnquiryById(enquiryId);
    log("extraction", JSON.stringify(extracted));
    const items = await db.enquiryItem.findMany({ where: { enquiryId, retiredAt: null }, orderBy: [{ lineNo: "asc" }, { id: "asc" }] });
    if (items.length !== 50) {
      log(
        "extracted item sample",
        JSON.stringify(
          items.slice(0, 5).map((item) => ({
            lineNo: item.lineNo,
            description: item.description,
            quantity: item.quantity,
            unit: item.unit,
            material: item.material,
            grade: item.grade,
            size: item.size,
            pressureRating: item.pressureRating,
            standard: item.standard,
            missingFields: item.missingFields,
            reviewStatus: item.reviewStatus,
          })),
        ),
      );
      throw new Error(`Expected 50 extracted lines, got ${items.length}.`);
    }
    log(
      "extracted item sample",
      JSON.stringify({
        lineNo: items[0].lineNo,
        description: items[0].description,
        material: items[0].material,
        grade: items[0].grade,
        size: items[0].size,
        pressureRating: items[0].pressureRating,
        standard: items[0].standard,
        quantity: items[0].quantity,
        unit: items[0].unit,
        lineNo50: items[49].lineNo,
        desc50: items[49].description,
      }),
    );
    const enquiry = await db.enquiry.update({
      where: { id: enquiryId },
      data: {
        customerId: customer.id,
        customerName: fixtures.FIXTURE_CUSTOMER.name,
        customerEmail: fixtures.FIXTURE_CUSTOMER.email,
        customerPhone: fixtures.FIXTURE_CUSTOMER.phone,
        deliveryLocation: fixtures.FIXTURE_DELIVERY.location,
        deliveryDate: fixtures.FIXTURE_DELIVERY.date,
        currency: "AED",
      },
    });

    const catalogFor = async (supplierId: string, from: number, to: number) => {
      for (let n = from; n <= to; n += 1) {
        const item = items.find((entry) => entry.lineNo === n)!;
        const spec = fixtures.SPECS[(n - 1) % fixtures.SPECS.length];
        await db.supplierProduct.create({
          data: {
            supplierId,
            title: item.description,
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
    for (const candidate of [blocked, dnc, bounced, sample, excluded, alias]) {
      await db.supplierProduct.create({
        data: {
          supplierId: candidate.id,
          title: items[0].description,
          description: `Catalog capability for ${fixtures.fixtureLineDescription(1)}`,
          sku: fixtures.fixtureSku(1),
          specs: JSON.stringify({ material: "SS316", grade: "CF8M", size: fixtures.SPECS[0].size, standard: "API 600" }),
          currency: "AED",
          lastSeenAt: fixtures.FIXTURE_NOW,
        },
      });
    }

    const jobs = await db.backgroundJob.findMany({
      where: { type: "SOURCING_ENQUIRY", status: { in: ["QUEUED", "PROCESSING"] } },
      orderBy: { createdAt: "asc" },
    });
    log("queued sourcing jobs", jobs.length);
    for (const job of jobs) {
      const outcome = await processJob(job.id, "acceptance-worker");
      log("job outcome", JSON.stringify(outcome));
    }
    const afterExtract = await db.sourcingOutreachPlan.findFirst({ where: { enquiryId }, orderBy: { version: "desc" } });
    log("plan after extract job", afterExtract?.status, afterExtract?.lineCount, afterExtract?.supplierCount);
    if (!afterExtract || afterExtract.status !== "FROZEN") {
      const summary = await runUnattendedForEnquiry(enquiryId);
      log("orchestrator after extract", JSON.stringify(summary));
    }
    const threads = await db.supplierThread.findMany({ where: { enquiryId }, include: { lines: true } });
    log(
      "threads",
      threads.length,
      JSON.stringify(threads.map((thread) => ({ supplier: thread.supplierEmail, lines: thread.lines.length, firstSentAt: thread.firstSentAt }))),
    );
    const initialMsgs = await db.sourcingMessage.findMany({ where: { enquiryId, kind: "RFQ_INITIAL" } });
    log("initial messages", JSON.stringify(initialMsgs.map((m) => ({ to: m.recipient, status: m.status, op: m.operationKey }))));

    const tokenFor = async (key: "A" | "B" | "C") => {
      const thread = await db.supplierThread.findFirstOrThrow({ where: { enquiryId, supplierId: suppliers[key].id } });
      return thread.correlationToken;
    };

    let lastBlockedReason: string | null = null;
    const ingest = async (label: string, key: "A" | "B" | "C", body: string) => {
      const token = await tokenFor(key);
      const reply = await ingestSupplierReply({
        provider: "GMAIL",
        externalMessageId: `argus-${runId}-${label}@supplier.example`,
        from: fixtures.FIXTURE_SUPPLIERS[key].email,
        subject: `Re: RFQ ${enquiry.publicRef} [ARGUS-RFQ:${token}]`,
        body,
        receivedAt: fixtures.FIXTURE_NOW,
      });
      log(`reply ${label}`, JSON.stringify(reply));
      const summary = await runUnattendedForEnquiry(enquiryId);
      lastBlockedReason = summary.blockedReason ?? null;
      log(
        `orchestrator after ${label}`,
        JSON.stringify({ messages: summary.messages, allocation: summary.allocation, blockedReason: summary.blockedReason }),
      );
      return reply;
    };

    await ingest("a-initial", "A", fixtures.supplierAInitialBody());
    await ingest("b-initial", "B", fixtures.supplierBInitialBody());
    await ingest("c-initial", "C", fixtures.supplierCInitialBody());

    const clarifications = await db.sourcingMessage.findMany({ where: { enquiryId, kind: "CLARIFICATION" } });
    log("clarifications", JSON.stringify(clarifications.map((m) => ({ to: m.recipient, status: m.status }))));
    await ingest("c-clarification", "C", fixtures.supplierCClarificationBody());

    let negotiations = await db.sourcingMessage.findMany({ where: { enquiryId, kind: "NEGOTIATION" } });
    log("negotiations after replies", JSON.stringify(negotiations.map((m) => ({ to: m.recipient, status: m.status, round: m.round }))));
    if (negotiations.length === 0) {
      const summary = await runUnattendedForEnquiry(enquiryId);
      log("extra orchestrator", JSON.stringify(summary.messages));
    }
    negotiations = await db.sourcingMessage.findMany({ where: { enquiryId, kind: "NEGOTIATION" } });
    log("negotiations", JSON.stringify(negotiations.map((m) => ({ to: m.recipient, status: m.status, round: m.round }))));

    await ingest("a-revised", "A", fixtures.supplierARevisedBody());
    await ingest("b-revised", "B", fixtures.supplierBRevisedBody());
    await ingest("c-revised", "C", fixtures.supplierCRevisedBody());

    const plan = await db.sourcingAllocationPlan.findFirst({
      where: { enquiryId },
      orderBy: { version: "desc" },
      include: { lines: true },
    });
    log(
      "allocation plan",
      plan?.status,
      plan?.version,
      JSON.stringify({
        standardTotal: plan?.standardTotal?.toString(),
        fasterTotal: plan?.fasterTotal?.toString(),
        firstComparable: plan?.firstComparableTotal?.toString(),
        quotedReduction: plan?.quotedReduction?.toString(),
        realizedSavings: plan?.realizedSavings?.toString(),
      }),
    );
    const suppliersJson = JSON.parse(plan?.suppliersJson ?? "[]");
    log(
      "supplier totals",
      JSON.stringify(suppliersJson.map((s: { supplierName: string; lineCount: number; totalMinor: number }) => ({ name: s.supplierName, lines: s.lineCount, total: s.totalMinor / 100 }))),
    );
    const coverage = JSON.parse(plan?.coverageJson ?? "{}");
    log(
      "coverage",
      JSON.stringify({ total: coverage.totalLines, awarded: coverage.awardedLines, stock: coverage.stockCoveredLines, unresolved: coverage.unresolvedLines, qty: coverage.purchaseQtyTotal }),
    );

    const messages = await db.sourcingMessage.findMany({ where: { enquiryId }, orderBy: { createdAt: "asc" } });
    const counts = {
      initial: messages.filter((m) => m.kind === "RFQ_INITIAL" && m.status === "SENT").length,
      clarification: messages.filter((m) => m.kind === "CLARIFICATION" && m.status === "SENT").length,
      negotiation: messages.filter((m) => m.kind === "NEGOTIATION" && m.status === "SENT").length,
      reminders: messages.filter((m) => m.kind === "REMINDER").length,
      uncertain: messages.filter((m) => m.status === "UNCERTAIN").length,
    };
    const outbound = await db.outboundMessage.findMany();
    log("message counts", JSON.stringify(counts), "outbound", outbound.length);

    const resale: Record<string, unknown> = { enabled: Boolean(options.resale) };
    if (options.resale) {
      const quotation = await db.customerQuotation.findFirst({
        where: { enquiryId },
        orderBy: { version: "desc" },
        include: { items: { orderBy: { id: "asc" } } },
      });
      if (!quotation) {
        resale.quotation = null;
        resale.customerQuoteCount = 0;
        resale.salesOrderCount = 0;
        resale.purchaseOrderCount = await db.purchaseOrder.count();
        resale.realizedSavingsAfterPurchase = 0;
      } else {
      const quoteMessage = await db.sourcingMessage.findFirst({ where: { enquiryId, kind: "CUSTOMER_QUOTE" } });
      resale.quotation = {
        id: quotation.id,
        quoteNumber: quotation.quoteNumber,
        status: quotation.status,
        version: quotation.version,
        pdfPath: quotation.pdfPath,
        subtotal: quotation.subtotal,
        taxAmount: quotation.taxAmount,
        total: quotation.total,
        messageStatus: quoteMessage?.status ?? null,
        itemCount: quotation.items.length,
      };
      resale.customerQuoteCount = await db.customerQuotation.count({ where: { enquiryId } });
      resale.purchaseOrdersBeforeAcceptance = await db.purchaseOrder.count();
      resale.salesOrdersBeforeAcceptance = await db.salesOrder.count();
      resale.quotationSafeText = [quotation.notes ?? "", quoteMessage?.body ?? ""]
        .join("\n")
        .toLowerCase();

      if (options.postQuotePolicy) {
        await saveSourcingPolicy(
          {
            paused: false,
            ...(options.postQuotePolicy.maxEnquiryExposureAed !== undefined
              ? { maxEnquiryExposureAed: options.postQuotePolicy.maxEnquiryExposureAed }
              : {}),
            ...(options.postQuotePolicy.maxOrderValueAed !== undefined
              ? { maxOrderValueAed: options.postQuotePolicy.maxOrderValueAed }
              : {}),
          },
          { id: owner.id, label: "Acceptance Owner" },
        );
      }

      const extraction = fixtures.customerPoExtraction(
        {
          customerName: quotation.customerName,
          customerEmail: quotation.customerEmail,
          currency: quotation.currency,
          total: quotation.total,
          subtotal: quotation.subtotal,
          taxAmount: quotation.taxAmount,
          items: quotation.items,
        },
        options.acceptanceOverrides,
      );
      const accepted = await recordCustomerAcceptanceReview({
        quotationId: quotation.id,
        extraction: { status: "OK", data: extraction },
        externalMessageId: `argus-${runId}-acceptance@customer.example`,
        provider: "OUTLOOK",
        fromAddress: fixtures.FIXTURE_CUSTOMER.email,
        subject: `Purchase Order ${extraction.po_number} for ${quotation.quoteNumber}`,
        bodySummary: "Please proceed with the standard delivery option exactly as quoted.",
        receivedAt: fixtures.FIXTURE_NOW,
      });
      log("acceptance review", JSON.stringify(accepted));
      resale.acceptance = accepted;
      const afterAcceptance = await runUnattendedForEnquiry(enquiryId);
      log("orchestrator after acceptance", JSON.stringify({ acceptance: afterAcceptance.acceptanceReviewsProcessed, pos: afterAcceptance.purchaseOrders }));
      resale.acceptanceProcessed = afterAcceptance.acceptanceReviewsProcessed;
      const salesOrders = await db.salesOrder.findMany({
        where: { enquiryId },
        include: { lines: { orderBy: { lineNo: "asc" } } },
      });
      const pos = await db.purchaseOrder.findMany({
        include: { lines: { orderBy: { lineNo: "asc" } }, supplier: { select: { name: true } } },
        orderBy: { poNumber: "asc" },
      });
      resale.salesOrderCount = salesOrders.length;
      resale.purchaseOrderCount = pos.length;
      resale.purchaseOrders = pos.map((po) => ({
        id: po.id,
        poNumber: po.poNumber,
        supplierName: po.supplier.name,
        status: po.status,
        total: Number(po.total),
        lineCount: po.lines.length,
      }));

      // Supplier acknowledgements, receipts and customer delivery evidence.
      const acknowledgements: Array<Record<string, unknown>> = [];
      const receipts: Array<Record<string, unknown>> = [];
      for (const po of pos) {
        if (po.status === "SENT" || po.status === "ACKNOWLEDGED") {
          const ack = await recordSupplierAcknowledgement({
            purchaseOrderId: po.id,
            outcome: "ACKNOWLEDGED",
            lines: po.lines.map((line) => ({
              purchaseOrderLineId: line.id,
              acknowledgedQuantity: Number(line.quantity),
              promisedDate: po.expectedDeliveryDate ?? fixtures.FIXTURE_DELIVERY.date,
            })),
            promisedDate: po.expectedDeliveryDate ?? fixtures.FIXTURE_DELIVERY.date,
            notes: "Acceptance fixture supplier acknowledgement.",
            source: "EMAIL",
            userId: owner.id,
            actorLabel: "Acceptance Supplier Desk",
          });
          acknowledgements.push({ po: po.poNumber, ...ack });
          const receipt = await recordGoodsReceipt({
            purchaseOrderId: po.id,
            lines: po.lines.map((line) => ({
              purchaseOrderLineId: line.id,
              quantityReceived: Number(line.quantity),
              quantityAccepted: Number(line.quantity),
              quantityRejected: 0,
              condition: "OK",
              inspectionResult: "PASSED",
            })),
            deliveryNoteRef: `DN-${po.poNumber}`,
            receivedAt: fixtures.FIXTURE_DELIVERY.fasterDate,
            condition: "OK",
            inspectionResult: "PASSED",
            notes: "Acceptance fixture goods receipt.",
            idempotencyKey: `acceptance-gr:${po.id}`,
            userId: owner.id,
            actorLabel: "Acceptance Receiving",
          });
          receipts.push({ po: po.poNumber, ...receipt });
          // Replay the receipt with the same key; stock must not move twice.
          const receiptReplay = await recordGoodsReceipt({
            purchaseOrderId: po.id,
            lines: po.lines.map((line) => ({
              purchaseOrderLineId: line.id,
              quantityReceived: Number(line.quantity),
              quantityAccepted: Number(line.quantity),
              quantityRejected: 0,
              condition: "OK",
              inspectionResult: "PASSED",
            })),
            deliveryNoteRef: `DN-${po.poNumber}`,
            receivedAt: fixtures.FIXTURE_DELIVERY.fasterDate,
            idempotencyKey: `acceptance-gr:${po.id}`,
            userId: owner.id,
            actorLabel: "Acceptance Receiving",
          });
          receipts.push({ po: po.poNumber, replay: receiptReplay });
        }
      }
      resale.acknowledgements = acknowledgements;
      resale.receipts = receipts;
      const salesOrder = salesOrders[0];
      if (salesOrder) {
        const deliveryLines = salesOrder.lines.map((line) => ({ salesOrderLineId: line.id, quantity: Number(line.quantity) }));
        const dispatched = await recordDelivery({
          salesOrderId: salesOrder.id,
          lines: deliveryLines,
          dispatchedAt: fixtures.FIXTURE_DELIVERY.fasterDate,
          deliveryAddress: fixtures.FIXTURE_DELIVERY.location,
          carrier: "Acceptance Carrier",
          trackingRef: `TRK-${runId}`,
          idempotencyKey: `acceptance-delivery:${salesOrder.id}`,
          userId: owner.id,
          actorLabel: "Acceptance Dispatch",
        });
        let delivered: { ok: true; status: string } | { ok: false; error: string } | null = null;
        if (dispatched.ok) {
          delivered = await recordProofOfDelivery({
            deliveryId: dispatched.deliveryId,
            deliveredAt: fixtures.FIXTURE_DELIVERY.date,
            receivedBy: "Customer Site Store",
            proofPath: `local://acceptance/${runId}/pod.pdf`,
            notes: "Acceptance fixture proof of delivery.",
            userId: owner.id,
            actorLabel: "Acceptance Dispatch",
          });
        }
        resale.delivery = { dispatched, delivered };
      }

      // Replay the acceptance email and orchestrator: no duplicate order or PO.
      const duplicateAcceptance = await recordCustomerAcceptanceReview({
        quotationId: quotation.id,
        extraction: { status: "OK", data: extraction },
        externalMessageId: `argus-${runId}-acceptance@customer.example`,
        provider: "OUTLOOK",
        fromAddress: fixtures.FIXTURE_CUSTOMER.email,
      });
      resale.duplicateAcceptance = duplicateAcceptance;
      const replayRun = await runUnattendedForEnquiry(enquiryId);
      log("replay run", JSON.stringify({ pos: replayRun.purchaseOrders, done: true }));
      resale.replayPurchaseOrderCount = await db.purchaseOrder.count();
      resale.replaySalesOrderCount = await db.salesOrder.count();
      resale.replayCustomerQuoteCount = await db.customerQuotation.count({ where: { enquiryId } });
      const planAfter = await db.sourcingAllocationPlan.findUnique({ where: { id: plan!.id } });
      resale.realizedSavingsAfterPurchase = planAfter ? Number(planAfter.realizedSavings ?? 0) : null;
      resale.outboundMessages = await db.outboundMessage.findMany({ orderBy: { createdAt: "asc" } });
      }
    }

    const digest = await sendDailyDigestIfDue({ force: false });
    const digestAgain = await sendDailyDigestIfDue({ force: false });
    log("digest", JSON.stringify(digest), JSON.stringify(digestAgain));

    const summary = {
      runId,
      orgId: org.id,
      enquiryId,
      policyVersion: policy.version,
      plan: plan
        ? {
            id: plan.id,
            status: plan.status,
            version: plan.version,
            standardTotal: Number(plan.standardTotal ?? 0),
            fasterTotal: plan.fasterTotal == null ? null : Number(plan.fasterTotal),
            firstComparableTotal: plan.firstComparableTotal == null ? null : Number(plan.firstComparableTotal),
            quotedReduction: Number(plan.quotedReduction ?? 0),
            realizedSavings: Number(plan.realizedSavings ?? 0),
            supplierTotals: suppliersJson.map((s: { supplierName: string; supplierId: string; lineCount: number; totalMinor: number }) => ({
              supplierName: s.supplierName,
              supplierId: s.supplierId,
              lineCount: s.lineCount,
              total: s.totalMinor / 100,
            })),
            coverage,
          }
        : null,
      counts,
      threads: threads.map((thread) => ({ supplierEmail: thread.supplierEmail, lines: thread.lines.length, status: thread.status })),
      messages: messages.map((m) => ({ kind: m.kind, recipient: m.recipient, status: m.status, round: m.round })),
      outboundLedger: outbound.map((m) => ({ operationKey: m.operationKey, status: m.status, kind: m.kind })),
      blockedReason: lastBlockedReason,
      resale,
      digest: digest ? { status: digest.status, created: digest.created, id: digest.id } : null,
      digestSecondCallCreated: digestAgain?.created ?? null,
    };
    const dir = path.join("tmp-verify", "argus-overnight");
    mkdirSync(dir, { recursive: true });
    const evidenceName = options.resale ? `acceptance-resale-${runId}.json` : `acceptance-sourcing-${runId}.json`;
    writeFileSync(path.join(dir, evidenceName), JSON.stringify(summary, null, 2));
    if (options.ownerPassword) {
      writeFileSync(
        path.join(dir, "visual-fixture.json"),
        JSON.stringify(
          { email: ownerEmail, password: ownerPassword, staff: staffCredentials, enquiryId, orgId: org.id, runId },
          null,
          2,
        ),
      );
    }
    log("sourcing summary written", path.join(dir, evidenceName));
    return summary;
  });
}
