import { db } from "../db";
import { isActiveV2Case } from "../procurement/activeCaseOwnership";
import { requireTenantId } from "../tenant";
import { parseJson, stringifyJson } from "../json";
import { createSupplierPurchaseOrders } from "../orders/purchaseOrders";
import { convertAcceptanceReview, reviewComparison, reviewPurchaseOrder, acceptanceReviewById } from "../orders/customerAcceptance";
import { sourcingNow } from "./clock";
import { getSourcingPolicy, isOwnerApprovalWorkflow, type SourcingPolicyRecord } from "./policy";
import { bindPurchaseOrderApproval } from "../commercial/sendFlow";
import { checkReleasedPlanValidity } from "./allocation";

function addEvent(enquiryId: string | null, type: string, payload: Record<string, unknown>): Promise<unknown> {
  return db.sourcingEvent
    .create({
      data: {
        enquiryId,
        type,
        payloadJson: stringifyJson(payload),
      },
    })
    .catch(() => undefined);
}

async function policyRow(): Promise<SourcingPolicyRecord | null> {
  return getSourcingPolicy();
}


/**
 * Convert a verified, exact-match customer acceptance review under standing
 * purchasing permission. Changed terms, duplicate acceptances, expired
 * quotations and invalidated plans are blocked without any order or PO.
 */
export async function processAcceptanceReviewUnattended(input: {
  reviewId: string;
  draftOnly?:boolean;
  actorId: string;
  actorLabel: string;
}): Promise<{
  ok: boolean;
  salesOrderId?: string;
  orderNumber?: string;
  duplicate?: boolean;
  reason?: string;
  purchaseOrders?: Array<{ id: string; poNumber: string; supplierName: string; status: string; messageStatus: string | null }>;
}> {
  const policy = await policyRow();
  const ownerWorkflow = isOwnerApprovalWorkflow(policy);
  const permission = { allowed: Boolean(policy && !policy.pausedAt && ownerWorkflow), reason: policy?.pausedAt ? "Sourcing automation is paused." : undefined };
  if(input.draftOnly!==true||!ownerWorkflow||!policy||policy.pausedAt)return {ok:false,reason:"The procurement worker can only prepare owner-approved commercial documents."};
  const review = await acceptanceReviewById(input.reviewId);
  if (!review) return { ok: false, reason: "Customer acceptance review not found." };
  const quotation = await db.customerQuotation.findUnique({ where: { id: review.quotationId }, include: { items: true } });
  const enquiryId = quotation?.enquiryId ?? null;
  const org = await requireTenantId();
  if (!quotation || quotation.organizationId !== org || !enquiryId || !await isActiveV2Case(db, org, enquiryId)) return { ok: false, reason: "Verified active native procurement ownership is required for new commercial drafts." };
  if (!policy || !permission.allowed) {
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason: permission.reason });
    return { ok: false, reason: permission.reason ?? "Purchasing permission is disabled." };
  }
  if (review.status === "CONVERTED" && review.salesOrderId) {
    // Idempotent replay: ensure POs exist for the already accepted order.
    const pos = await ensurePurchaseOrdersForSalesOrder(review.salesOrderId, input);
    return { ok: true, salesOrderId: review.salesOrderId, orderNumber: review.salesOrder?.orderNumber ?? "", duplicate: true, purchaseOrders: pos };
  }
  if (review.status !== "PENDING") {
    return { ok: false, reason: `Acceptance review is ${review.status}.` };
  }
  if (!quotation) return { ok: false, reason: "Quotation not found." };
  if (!["APPROVED", "SENT"].includes(quotation.status) || !quotation.sentAt) {
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason: "Quotation was not sent." });
    return { ok: false, reason: "The quotation was not issued to the customer." };
  }
  if (quotation.validityDate && quotation.validityDate.getTime() < sourcingNow().getTime()) {
    const reason = "The quotation validity date has passed; a fresh quotation is required.";
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason });
    return { ok: false, reason };
  }
  const comparison = reviewComparison(review);
  if (!comparison.isPurchaseOrder) {
    const reason = "Customer reply is not a verifiable purchase order acceptance.";
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason });
    return { ok: false, reason };
  }
  if (comparison.blocking.length > 0 || comparison.warnings.length > 0) {
    const reason = `Customer acceptance differs from the issued quotation in ${comparison.blocking.length + comparison.warnings.length} place(s); manual review is required.`;
    await addEvent(enquiryId, "customer_acceptance.blocked", {
      reviewId: review.id,
      reason,
      blocking: comparison.blocking.map((entry) => ({ code: entry.code, field: entry.field, message: entry.message })),
      warnings: comparison.warnings.map((entry) => ({ code: entry.code, field: entry.field, message: entry.message })),
    });
    return { ok: false, reason };
  }
  const extraction = reviewPurchaseOrder(review);
  if (!extraction) return { ok: false, reason: "Customer purchase order could not be parsed." };
  const existingOrder = await db.salesOrder.findFirst({
    where: { quotationId: quotation.id, status: { not: "CANCELLED" } },
    select: { id: true, orderNumber: true },
  });
  if (existingOrder) {
    const reason = `Quotation already has sales order ${existingOrder.orderNumber}; duplicate acceptance is blocked.`;
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason, salesOrderId: existingOrder.id });
    return { ok: false, reason };
  }
  const validity = await checkReleasedPlanValidity(quotation.enquiryId, quotation.id);
  if (validity.invalidated) {
    const reason = `Released plan was invalidated before acceptance: ${validity.reason}`;
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason });
    return { ok: false, reason };
  }
  const converted = await convertAcceptanceReview({
    reviewId: review.id,
    decision: "ACCEPT_ORIGINAL",
    prepareCustomerConfirmation: true,
    reason: `Buyer accepted issued quotation ${quotation.quoteNumber} v${quotation.version}. Supplier purchase requires separate owner approval.`,
    userId: input.actorId,
    actorLabel: input.actorLabel,
  });
  if (!converted.ok) {
    await addEvent(enquiryId, "customer_acceptance.blocked", { reviewId: review.id, reason: converted.error });
    return { ok: false, reason: converted.error };
  }
  await addEvent(enquiryId, "customer_acceptance.converted", {
    reviewId: review.id,
    salesOrderId: converted.salesOrderId,
    orderNumber: converted.orderNumber,
    quotationId: quotation.id,
    quotationVersion: quotation.version,
    policyVersion: policy.version,
    actorLabel: input.actorLabel,
  });
  const pos = await ensurePurchaseOrdersForSalesOrder(converted.salesOrderId, input);
  return {
    ok: true,
    salesOrderId: converted.salesOrderId,
    orderNumber: converted.orderNumber,
    duplicate: converted.duplicate,
    purchaseOrders: pos,
  };
}

export async function ensurePurchaseOrdersForSalesOrder(
  salesOrderId: string,
  actor: { actorId: string; actorLabel: string; draftOnly?:boolean },
): Promise<Array<{ id: string; poNumber: string; supplierName: string; status: string; messageStatus: string | null }>> {
  const policy = await policyRow();
  const ownerWorkflow = isOwnerApprovalWorkflow(policy);
  const permission = { allowed: Boolean(policy && !policy.pausedAt && ownerWorkflow), reason: policy?.pausedAt ? "Sourcing automation is paused." : undefined };
  if(actor.draftOnly!==true||!ownerWorkflow||!policy||policy.pausedAt)return [];
  const order = await db.salesOrder.findUnique({
    where: { id: salesOrderId },
    include: { lines: true, quotation: true },
  });
  if (!order) throw new Error("Sales order not found.");
  const enquiryId = order.enquiryId ?? order.quotation.enquiryId;
  const org = await requireTenantId();
  if (order.organizationId !== org || order.quotation.organizationId !== org || order.quotation.enquiryId !== enquiryId || !await isActiveV2Case(db, org, enquiryId)) return [];
  if (!policy || !permission.allowed) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: permission.reason });
    return [];
  }
  // Verified customer acceptance must exist for this exact quotation version.
  const review = await db.customerAcceptanceReview.findFirst({
    where: { quotationId: order.quotationId, salesOrderId: order.id, status: "CONVERTED" },
  });
  if (!review) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: "No verified customer acceptance is linked to this sales order." });
    return [];
  }
  if (order.quotationVersion !== order.quotation.version || !["APPROVED", "SENT"].includes(order.quotation.status)) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: "Sales order does not match the current issued quotation version." });
    return [];
  }
  if (order.status === "CANCELLED" || order.status === "CLOSED") {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Sales order is ${order.status}.` });
    return [];
  }
  const plan = await db.sourcingAllocationPlan.findFirst({
    where: { enquiryId, status: "RELEASED" },
    orderBy: { version: "desc" },
  });
  if (!plan) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: "No released allocation plan." });
    return [];
  }
  const validity = await checkReleasedPlanValidity(enquiryId, order.quotationId);
  if (validity.invalidated) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, planId: plan.id, reason: validity.reason });
    return [];
  }
  const planLines = await db.sourcingAllocationLine.findMany({
    where: { planId: plan.id, status: "AWARDED" },
    orderBy: { lineNo: "asc" },
  });
  const selections: Array<{
    salesOrderLineId: string;
    supplierOfferId: string;
    quantity: number;
    unitPrice: number;
  }> = [];
  const supplierByOffer = new Map<string, string>();
  for (const line of planLines) {
    if (!line.supplierId || !line.offerVersionId || line.unitPrice == null) continue;
    const salesLine = order.lines.find((entry) => entry.enquiryItemId === line.enquiryItemId);
    if (!salesLine) {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Line ${line.lineNo} is missing from the sales order.` });
      return [];
    }
    const offer = await db.supplierOffer.findFirst({
      where: { sourcingOfferVersionId: line.offerVersionId },
      orderBy: { createdAt: "desc" },
    });
    if (!offer) {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `No verified supplier offer exists for line ${line.lineNo}.` });
      return [];
    }
    // Check offer validity against the sourcing clock and exact technical match.
    const offerVersion = await db.sourcingOfferVersion.findUnique({ where: { id: line.offerVersionId } });
    if (!offerVersion || !offerVersion.eligible || offerVersion.status !== "VALID") {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Offer for line ${line.lineNo} is no longer valid.` });
      return [];
    }
    if (offerVersion.validityDate && offerVersion.validityDate.getTime() < sourcingNow().getTime()) {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Offer for line ${line.lineNo} has expired.` });
      return [];
    }
    if (!["EXACT", "EQUIVALENT"].includes(offerVersion.matchStatus)) {
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: `Offer for line ${line.lineNo} is not an exact or approved equivalent match.` });
      return [];
    }
    supplierByOffer.set(offer.id, line.supplierId);
    selections.push({
      salesOrderLineId: salesLine.id,
      supplierOfferId: offer.id,
      quantity: line.purchaseQty,
      unitPrice: Number(line.unitPrice),
    });
  }
  if (selections.length === 0) return [];

  const baseKey = `unattended-po:${plan.id}:${order.id}:${order.quotationId}:v${order.quotation.version}`;
  // Exposure checks before any PO is written. POs already created by this exact
  // plan/acceptance are excluded so replay remains idempotent.
  const existingPos = await db.purchaseOrder.findMany({
    where: { organizationId: order.organizationId, status: { notIn: ["CANCELLED", "REJECTED"] } },
    include: { supplier: { select: { name: true } } },
  });
  const priorForThisKey = existingPos.filter((po) => po.idempotencyKey.startsWith(`${baseKey}:`));
  const otherPos = existingPos.filter((po) => !po.idempotencyKey.startsWith(`${baseKey}:`));
  const newGroups = new Map<string, { supplierId: string; total: number; lines: typeof selections }>();
  for (const selection of selections) {
    const supplierId = supplierByOffer.get(selection.supplierOfferId);
    if (!supplierId) continue;
    const group = newGroups.get(supplierId) ?? { supplierId, total: 0, lines: [] };
    group.total += selection.quantity * selection.unitPrice;
    group.lines.push(selection);
    newGroups.set(supplierId, group);
  }
  let anySupplierShipment=false,foreignProposed=false;
  if(actor.draftOnly){
    const partner=await import("../procurement/partnerPurchase");
    for(const group of newGroups.values()){
      const facts=await(await import("../procurement/ordinaryWorkbookSource")).withOrdinaryWorkbookRead(db,async tx=>{
       const list:Array<Awaited<ReturnType<typeof partner.purchaseFact>>>=[];
       for(const line of group.lines)list.push(await partner.purchaseFact(tx,order.organizationId,enquiryId,line.supplierOfferId,group.supplierId,order.quotationId));
       return list;
      });
      if(facts.some(f=>f?.currency!=="AED"))foreignProposed=true;
      if(facts.some(f=>!f)){await addEvent(enquiryId,"purchase_order.blocked",{salesOrderId,reason:"Current supplier price and shipment evidence could not be verified."});return [];}
      try{const charge=partner.supplierShipmentCharge(facts.filter(f=>f!==null));if(charge){anySupplierShipment=true;group.total+=Number(charge.amount);}}
      catch{await addEvent(enquiryId,"purchase_order.blocked",{salesOrderId,reason:"A supplier shipment cannot combine different quote scopes or payees."});return [];}
    }
    if(anySupplierShipment&&policy.maxEnquiryExposureAed!=null&&otherPos.some(p=>p.currency!=="AED")){await addEvent(enquiryId,"purchase_order.blocked",{salesOrderId,reason:"Existing foreign-currency purchase exposure cannot be safely compared with this AED shipment commitment."});return [];}
    if(anySupplierShipment&&(policy.maxEnquiryExposureAed!=null||policy.maxOrderValueAed!=null)&&foreignProposed){await addEvent(enquiryId,"purchase_order.blocked",{salesOrderId,reason:"Shipment-inclusive exposure requires verified AED amounts for each proposed supplier order."});return [];}
  }
  const existingExposure = otherPos.reduce((sum, po) => sum + Number(po.total), 0);
  const newExposure = [...newGroups.values()].reduce((sum, group) => sum + group.total, 0);
  if (policy.maxEnquiryExposureAed != null && existingExposure + newExposure > policy.maxEnquiryExposureAed) {
    const reason = `Aggregate purchase exposure ${(existingExposure + newExposure).toFixed(2)} AED exceeds configured maximum ${policy.maxEnquiryExposureAed.toFixed(2)} AED.`;
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason, planId: plan.id });
    return [];
  }
  for (const group of newGroups.values()) {
    if (policy.maxOrderValueAed != null && group.total > policy.maxOrderValueAed) {
      const reason = `Supplier order total ${group.total.toFixed(2)} AED exceeds configured maximum order value ${policy.maxOrderValueAed.toFixed(2)} AED.`;
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason, planId: plan.id, supplierId: group.supplierId });
      return [];
    }
    const supplierPoCount = otherPos.filter((po) => po.supplierId === group.supplierId).length;
    if (supplierPoCount + 1 > policy.maxOrdersPerSupplier) {
      const reason = `Supplier already has ${supplierPoCount} purchase order(s); the configured limit is ${policy.maxOrdersPerSupplier}.`;
      await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason, planId: plan.id, supplierId: group.supplierId });
      return [];
    }
  }

  // Standing purchasing permission plus verified customer acceptance verifies
  // the selected offers for this order. Nothing is marked verified earlier.
  for (const selection of selections) {
    await db.supplierOffer.updateMany({
      where: { id: selection.supplierOfferId, verificationStatus: { not: "VERIFIED" } },
      data: { verificationStatus: "VERIFIED", status: "PRICE_CONFIRMED" },
    });
  }

  const created = await createSupplierPurchaseOrders({
    salesOrderId: order.id,
    selections,
    approvalNoticeInAppOnly:actor.draftOnly===true,
    partnerPurchaseSource:actor.draftOnly===true,
    userId: actor.actorId,
    actorLabel: actor.actorLabel,
    idempotencyKey: baseKey,
    internalNotes: `Native purchase draft under policy v${policy.version}; verified customer acceptance ${review.id}.`,
  });
  if (!created.ok) {
    await addEvent(enquiryId, "purchase_order.blocked", { salesOrderId, reason: created.error, planId: plan.id });
    return [];
  }
  const output: Array<{ id: string; poNumber: string; supplierName: string; status: string; messageStatus: string | null }> = [];
  for (const poRef of created.purchaseOrders) {
    const po = await db.purchaseOrder.findUnique({ where: { id: poRef.id }, include: { lines: true, supplier: true, salesOrder: true } });
    if (!po) continue;
    // Prepare supplier purchase draft and bind it to the exact PO. It is not
    // approved or sent until the owner explicitly approves this document.
    const bound = await bindPurchaseOrderApproval(po.id);
    if (!bound.ok) {
      await addEvent(enquiryId, "purchase_order.blocked", { purchaseOrderId: po.id, reason: bound.error });
    }
    const approval = bound.ok && bound.approvalId
      ? await db.approval.findUnique({ where: { id: bound.approvalId }, select: { payloadJson: true } })
      : null;
    if (approval) {
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "purchase_order.awaiting_approval",
          payloadJson: approval.payloadJson,
        },
      }).catch(() => undefined);
    }
    output.push({ id: po.id, poNumber: po.poNumber, supplierName: po.supplier.name, status: po.status, messageStatus: bound.ok ? "AWAITING_APPROVAL" : null });
  }
  return output.sort((a, b) => a.poNumber.localeCompare(b.poNumber));
}

export { parseJson };
