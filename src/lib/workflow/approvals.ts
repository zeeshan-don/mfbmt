import { nativeApprovalBlock } from "../procurement/nativeApprovalGate";

import { db } from "../db";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";
import { writeAudit } from "../audit";
import { parseJson } from "../json";

import { belowMarginFloor, marginPct } from "../pricing/rules";
import { approveSupplierPurchaseOrder } from "../orders/purchaseOrders";
import { InsufficientStockError, releaseQuotationReservationsInTransaction, reserveQuotationStockInTransaction, type InsufficientStockLine } from "../inventory/reservations";

import { quotationContentHash, purchaseOrderContentHash, invoiceContentHash } from "../commercial/approvalBinding";
import { bufferHash, buildQuotationPdfBuffer, buildPurchaseOrderPdfBuffer, buildInvoicePdfBuffer } from "../pdf/documents";
import { mailboxAddressForRole, mailboxRoleForApprovalType } from "../email/mailboxes";

async function verifyQuotationDecisionBinding(
  approval: { contentHash: string | null; boundRecipient: string | null; boundSender?: string | null; boundMailboxRole?: string | null },
  quotation: NonNullable<Awaited<ReturnType<typeof db.customerQuotation.findUnique>>> & { items: Array<{ description: string; specs: string | null; quantity: number; unit: string; unitPrice: number | null; lineTotal: number | null; leadTimeDays: number | null; certification: string | null; countryOfOrigin: string | null }> },
): Promise<string | null> {
  if (!approval.contentHash) return null;
  const pdf = await buildQuotationPdfBuffer(quotation.id);
  if (!pdf.ok) return pdf.error;
  const org = await db.organization.findUnique({ where: { id: quotation.organizationId }, select: { email: true } });
  const recipient = (quotation.customerEmail ?? "").trim();
  const mailboxRole = mailboxRoleForApprovalType("CUSTOMER_QUOTATION");
  const sender = (await mailboxAddressForRole(mailboxRole)) ?? (org?.email ?? "");
  if (approval.boundRecipient && recipient.toLowerCase() !== approval.boundRecipient.toLowerCase()) {
    return "The quotation recipient changed after approval binding. Review and approve the updated quotation.";
  }
  if (approval.boundSender && sender.toLowerCase() !== approval.boundSender.toLowerCase()) {
    return "The quotation sender mailbox changed after approval binding. Review and approve the updated quotation.";
  }
  const hash = quotationContentHash({
    quotation: {
      id: quotation.id,
      organizationId: quotation.organizationId,
      enquiryId: quotation.enquiryId,
      quoteNumber: quotation.quoteNumber,
      version: quotation.version,
      customerName: quotation.customerName,
      customerEmail: quotation.customerEmail,
      customerPhone: quotation.customerPhone,
      currency: quotation.currency,
      subtotal: Number(quotation.subtotal),
      taxAmount: Number(quotation.taxAmount),
      total: Number(quotation.total),
      internalCostTotal: quotation.internalCostTotal == null ? null : Number(quotation.internalCostTotal),
      paymentTerms: quotation.paymentTerms,
      deliveryTerms: quotation.deliveryTerms,
      deliveryAddress: quotation.deliveryAddress,
      validityDate: quotation.validityDate,
      notes: quotation.notes,
      status: quotation.status,
      items: quotation.items.map((item) => ({
        description: item.description,
        specs: item.specs,
        quantity: item.quantity,
        unit: item.unit,
        unitPrice: item.unitPrice == null ? null : Number(item.unitPrice),
        lineTotal: item.lineTotal == null ? null : Number(item.lineTotal),
        leadTimeDays: item.leadTimeDays,
        certification: item.certification,
        countryOfOrigin: item.countryOfOrigin,
      })),
    },
    recipient,
    sender,
    mailboxRole,
    attachmentHash: bufferHash(pdf.buffer),
  });
  if (hash !== approval.contentHash) {
    return "This quotation changed after it was bound for approval. Review the updated draft and approve it again.";
  }
  return null;
}

async function verifyPurchaseOrderDecisionBinding(
  approval: { contentHash: string | null; boundRecipient: string | null; boundSender?: string | null },
  poId: string,
): Promise<string | null> {
  if (!approval.contentHash) return null;
  const po = await db.purchaseOrder.findUnique({
    where: { id: poId },
    include: { lines: { orderBy: { lineNo: "asc" } }, supplier: true },
  });
  if (!po) return "Purchase order not found.";
  const shipment=await(await import("../procurement/partnerPurchase")).currentPurchaseShipment(db,po.organizationId,po);if(!shipment.ok)return shipment.error;
  const pdf = await buildPurchaseOrderPdfBuffer(po.id);
  if (!pdf.ok) return pdf.error;
  const org = await db.organization.findUnique({ where: { id: po.organizationId }, select: { email: true } });
  const recipient = (po.supplier.email ?? "").trim();
  const mailboxRole = mailboxRoleForApprovalType("SUPPLIER_PO");
  const sender = (await mailboxAddressForRole(mailboxRole)) ?? (org?.email ?? "");
  if (approval.boundRecipient && recipient.toLowerCase() !== approval.boundRecipient.toLowerCase()) {
    return "The supplier recipient changed after approval binding. Review and approve the updated purchase order.";
  }
  if (approval.boundSender && sender.toLowerCase() !== approval.boundSender.toLowerCase()) {
    return "The purchase order sender mailbox changed after approval binding. Review and approve the updated purchase order.";
  }
  const hash = purchaseOrderContentHash({
    shipmentAuthorityDigest:shipment.authorityDigest,
    po: {
      id: po.id,
      organizationId: po.organizationId,
      poNumber: po.poNumber,
      version: po.version,
      supplierId: po.supplierId,
      currency: po.currency,
      subtotal: po.subtotal,
      taxAmount: po.taxAmount,
      total: po.total,
      paymentTerms: po.paymentTerms,
      deliveryTerms: po.deliveryTerms,
      deliveryLocation: po.deliveryLocation,
      expectedDeliveryDate: po.expectedDeliveryDate,
      supplierNotes: po.supplierNotes,
      lines: po.lines.map((line) => ({
        lineNo: line.lineNo,
        description: line.description,
        specs: line.specs,
        quantity: line.quantity,
        unit: line.unit,
        unitPrice: line.unitPrice,
        taxRatePct: line.taxRatePct,
        lineTotal: line.lineTotal,
      })),
    },
    recipient,
    sender,
    mailboxRole,
    attachmentHash: bufferHash(pdf.buffer),
  });
  if (hash !== approval.contentHash) {
    return "This purchase order changed after it was bound for approval. Review the updated draft and approve it again.";
  }
  return null;
}

export type ApprovalDecision = "APPROVED" | "REJECTED" | "CHANGES_REQUESTED";

export async function ensureSourcingApproval(enquiryItemId: string): Promise<string | null> {
  void enquiryItemId;
  // Historical per-line sourcing is read-only. Native commercial approvals are case-bound.
  return null;
}

type DecisionResult = { ok: true; redirectTo: string } | { ok: false; error: string };

/**
 * Records an owner decision exactly once.
 *
 * The approval row is claimed with a conditional update inside a transaction, so
 * two owner tabs (or a double submit) cannot both apply a decision. Each approval
 * type keeps its own meaning:
 *   SOURCING            — permission to use a supplier option in a quote (not a purchase)
 *   SUPPLIER_QUOTE_SEND — permission to transmit a supplier RFQ
 *   CUSTOMER_QUOTATION  — permission to release a customer quotation
 */
export async function decideApproval(input: {
  approvalId: string;
  decision: ApprovalDecision;
  userId: string;
  actorLabel: string;
  reason?: string | null;
  selectedOfferId?: string | null;
}): Promise<DecisionResult> {
  const approval = await db.approval.findUnique({ where: { id: input.approvalId } });
  if (!approval) return { ok: false, error: "Approval not found." };
  if (approval.status !== "PENDING") {
    return { ok: false, error: "This item has already been decided." };
  }

  const nativeBlock=await nativeApprovalBlock(db,{organizationId:approval.organizationId,type:approval.type,entityId:approval.entityId,approvalId:approval.id,actorId:input.userId,stage:input.decision==="APPROVED"?"APPROVE":"REJECT"});
  if(nativeBlock)return {ok:false,error:nativeBlock};

  // ---- CUSTOMER_QUOTATION -------------------------------------------------
  if (approval.type === "CUSTOMER_QUOTATION") {
    const quotation = await db.customerQuotation.findUnique({
      where: { id: approval.entityId },
      include: { items: {orderBy:{id:"asc"}} },
    });
    if (!quotation) return { ok: false, error: "The quotation no longer exists." };
    if (quotation.status === "APPROVED") return { ok: false, error: "This quotation was already approved." };
    if (input.decision === "APPROVED") {
      const currentSource=await (await import("../procurement/stockDraftEvidence")).stockQuoteBlock(db,quotation.organizationId,quotation.enquiryId,quotation.id);
      if(currentSource)return {ok:false,error:currentSource};
      const bindingProblem = await verifyQuotationDecisionBinding(approval, quotation);
      if (bindingProblem) return { ok: false, error: bindingProblem };
    }

    if (input.decision === "APPROVED") {
      const org = await db.organization.findUnique({ where: { id: quotation.organizationId } });
      const floor = org?.minMarginPct ?? 0;
      if (floor > 0 && quotation.internalCostComplete && quotation.internalCostTotal != null) {
        const actual = marginPct(quotation.internalCostTotal, quotation.subtotal);
        const belowFloor = belowMarginFloor(quotation.internalCostTotal, quotation.subtotal, floor);
        if (actual != null && belowFloor && !input.reason?.trim()) {
          return {
            ok: false,
            error: `This quotation's margin (${actual.toFixed(1)}%) is below the ${floor}% floor. Record an explicit owner exception reason, or change the price.`,
          };
        }
        if (actual != null && belowFloor) {
          await db.customerQuotation.update({
            where: { id: quotation.id },
            data: { marginExceptionReason: input.reason?.trim() },
          });
          await writeAudit({
            actorId: input.userId,
            actorLabel: input.actorLabel,
            action: "quotation.margin_exception_approved",
            entityType: "CustomerQuotation",
            entityId: quotation.id,
            meta: { actual, floor, reason: input.reason ?? null },
          });
        }
      }
      const unpriced = quotation.items.filter((item) => item.unitPrice == null || item.unitPrice <= 0);
      if (unpriced.length > 0 && !input.reason?.trim()) {
        return {
          ok: false,
          error: `${unpriced.length} line(s) have no price. Price them, or record an explicit reason to approve an unpriced quotation.`,
        };
      }
      if (unpriced.length > 0) {
        await db.customerQuotation.update({
          where: { id: quotation.id },
          data: {
            pricingExceptionById: input.userId,
            pricingExceptionAt: new Date(),
            pricingExceptionReason: input.reason?.trim(),
          },
        });
        await writeAudit({
          actorId: input.userId,
          actorLabel: input.actorLabel,
          action: "quotation.pricing_exception_approved",
          entityType: "CustomerQuotation",
          entityId: quotation.id,
          meta: { reason: input.reason ?? null, unpricedLines: unpriced.map((item) => item.description) },
        });
      }
    }

    // ---- Approval + reservation in one transaction -------------------------
    // The approval claim, stock reservation and quotation status change commit
    // together. Insufficient stock rolls the claim back, so a failed reservation
    // can never leave an approved quotation. An owner may explicitly override
    // with a recorded reason; the override is audited and no reservation is
    // invented for the uncovered quantity.
    let stockOverride: InsufficientStockLine[] | null = null;
    let reservationsCreated = 0;
    let reservationsDuplicate = 0;
    let reservationsReleased = 0;
    let alreadyDecided = false;
    let nativeStockAuthority=false;
    const mixedRecheckError="The exact mixed stock and supplier proof changed. Prepare a current quotation; no approval or stock reservation was recorded.";

    try {
      await db.$transaction(async (tx) => {
        await lockCommercialEnquiry(tx, quotation.enquiryId);
        const nativeMarkers=await tx.appSetting.findMany({where:{organizationId:quotation.organizationId,key:{in:["procurement.stock.quote.v1:"+quotation.id,"procurement.partner.quote.v1:"+quotation.id]}},select:{key:true,value:true}});
        nativeStockAuthority=nativeMarkers.length>0;
        const mixed=!!parseJson<{mixed?:unknown}>(nativeMarkers.find(x=>x.key.startsWith("procurement.partner.quote.v1:"))?.value??null,{}).mixed;
        if(mixed&&input.decision==="APPROVED"&&await(await import("../procurement/stockDraftEvidence")).stockQuoteBlock(tx,quotation.organizationId,quotation.enquiryId,quotation.id))throw Error(mixedRecheckError);
        const claimed = await tx.approval.updateMany({
          where: { id: approval.id, status: "PENDING", contentHash: approval.contentHash },
          data: {
            status: input.decision,
            decidedById: input.userId,
            decidedAt: new Date(),
            reason: input.reason?.trim() || null,
          },
        });
        if (claimed.count === 0) {
          alreadyDecided = true;
          return;
        }

        if (input.decision === "APPROVED") {
          try {
            const reserved = await reserveQuotationStockInTransaction(tx, {
              organizationId: quotation.organizationId,
              quotationId: quotation.id,
              userId: input.userId,
            });
            reservationsCreated = reserved.created.length;
            reservationsDuplicate = reserved.duplicates.length;
          } catch (error) {
            if (!(error instanceof InsufficientStockError)) throw error;
            if (!input.reason?.trim()||nativeMarkers.length) throw error;
            stockOverride = error.lines;
          }
        } else {
          reservationsReleased = await releaseQuotationReservationsInTransaction(tx, {
            organizationId: quotation.organizationId,
            quotationId: quotation.id,
            reason: `Quotation ${input.decision.toLowerCase()}`,
          });
        }

        await tx.customerQuotation.updateMany({
          where: { id: quotation.id, status: { in: ["DRAFT", "AWAITING_APPROVAL"] } },
          data:
            input.decision === "APPROVED"
              ? { status: "APPROVED", approvedById: input.userId, approvedAt: new Date() }
              : { status: "DRAFT" },
        });
        if(mixed&&input.decision==="APPROVED"&&await(await import("../procurement/stockDraftEvidence")).stockQuoteBlock(tx,quotation.organizationId,quotation.enquiryId,quotation.id))throw Error(mixedRecheckError);
      },{timeout:30000});
    } catch (error) {
      if (error instanceof InsufficientStockError) {
        return {
          ok: false,
          error: `Insufficient stock for ${error.lines.length} line(s): ${error.lines
            .map((line) => `${line.description} need ${line.required}, available ${line.available}`)
            .join("; ")}. ${nativeStockAuthority?"Recheck the physical stock and prepare a current native quotation; this cannot be overridden.":"Record an explicit override reason, or adjust stock."}`,
        };
      }
      if(error instanceof Error&&error.message===mixedRecheckError)return {ok:false,error:mixedRecheckError};
      throw error;
    }
    if (alreadyDecided) return { ok: false, error: "This item has already been decided." };

    if (stockOverride) {
      await writeAudit({
        actorId: input.userId,
        actorLabel: input.actorLabel,
        action: "quotation.stock_override",
        entityType: "CustomerQuotation",
        entityId: quotation.id,
        meta: { lines: stockOverride, reason: input.reason ?? null, reservationsCreated },
      });
    }
    if (reservationsCreated > 0 || reservationsDuplicate > 0) {
      await writeAudit({
        actorId: input.userId,
        actorLabel: input.actorLabel,
        action: "quotation.stock_reserved",
        entityType: "CustomerQuotation",
        entityId: quotation.id,
        meta: { reservationsCreated, reservationsDuplicate, reservationsReleased },
      });
    }
    if (reservationsReleased > 0) {
      await writeAudit({
        actorId: input.userId,
        actorLabel: input.actorLabel,
        action: "quotation.stock_released",
        entityType: "CustomerQuotation",
        entityId: quotation.id,
        meta: { reservationsReleased, reason: input.reason ?? null },
      });
    }

    await writeAudit({
      actorId: input.userId,
      actorLabel: input.actorLabel,
      action: `quotation.${input.decision.toLowerCase()}`,
      entityType: "CustomerQuotation",
      entityId: quotation.id,
      meta: { approvalId: approval.id, reason: input.reason ?? null },
    });
    return { ok: true, redirectTo: `/quotations/${quotation.id}` };
  }

  // ---- SUPPLIER_PO --------------------------------------------------------
  // A supplier purchase order is a purchase commitment: it needs its own
  // explicit owner approval, and approval never sends it.
  if (approval.type === "SUPPLIER_PO") {
    const po = await db.purchaseOrder.findUnique({ where: { id: approval.entityId } });
    if (!po) return { ok: false, error: "The purchase order no longer exists." };

    if (input.decision === "APPROVED") {
      if(!approval.enquiryId)return {ok:false,error:"Purchase is not linked to the native enquiry."};
      const currentSource=await (await import("../procurement/partnerPurchase")).partnerPurchaseBlock(db,po.organizationId,approval.enquiryId,po.id);
      if(currentSource)return {ok:false,error:currentSource};
      const bindingProblem = await verifyPurchaseOrderDecisionBinding(approval, po.id);
      if (bindingProblem) return { ok: false, error: bindingProblem };
      const result = await approveSupplierPurchaseOrder({
        purchaseOrderId: po.id,
        userId: input.userId,
        actorLabel: input.actorLabel,
        reason: input.reason ?? null,
        checkedApproval: { id: approval.id, contentHash: approval.contentHash },
      });
      if (!result.ok) return result;
    } else {
      const applied = await db.$transaction(async (tx) => {
        const claimed = await tx.approval.updateMany({
          where: { id: approval.id, status: "PENDING" },
          data: {
            status: input.decision,
            decidedById: input.userId,
            decidedAt: new Date(),
            reason: input.reason?.trim() || null,
          },
        });
        if (claimed.count === 0) return false;
        await tx.purchaseOrder.updateMany({
          where: { id: po.id, status: "AWAITING_APPROVAL" },
          data: { status: "CANCELLED" },
        });
        return true;
      });
      if (!applied) return { ok: false, error: "This item has already been decided." };
      await writeAudit({
        actorId: input.userId,
        actorLabel: input.actorLabel,
        action: "purchase_order.rejected",
        entityType: "PurchaseOrder",
        entityId: po.id,
        meta: { approvalId: approval.id, reason: input.reason ?? null },
      });
    }
    return { ok: true, redirectTo: `/orders/${po.salesOrderId}` };
  }

  // ---- CUSTOMER_INVOICE ---------------------------------------------------
  if (approval.type === "CUSTOMER_INVOICE") {
    const invoice = await db.customerInvoice.findUnique({
      where: { id: approval.entityId },
      include: { lines: true, salesOrder: true, customer: true },
    });
    if (!invoice) return { ok: false, error: "The invoice no longer exists." };
    if (invoice.status === "VOID") return { ok: false, error: "The invoice has been voided." };
    if (input.decision === "APPROVED" && approval.contentHash) {
      const recipient = (invoice.salesOrder.customerEmail ?? "").trim();
      const pdf = await buildInvoicePdfBuffer(invoice.id);
      if (!pdf.ok) return { ok: false, error: pdf.error };
      const org = await db.organization.findUnique({ where: { id: invoice.organizationId }, select: { email: true } });
      const invoiceMailboxRole = mailboxRoleForApprovalType("CUSTOMER_INVOICE");
      const invoiceSender = (await mailboxAddressForRole(invoiceMailboxRole)) ?? (org?.email ?? "");
      const hash = invoiceContentHash({
        invoice: {
          id: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          currency: invoice.currency,
          subtotal: invoice.subtotal,
          discountTotal: invoice.discountTotal,
          taxAmount: invoice.taxAmount,
          total: invoice.total,
          invoiceDate: invoice.invoiceDate,
          dueDate: invoice.dueDate,
          notes: invoice.notes,
          lines: invoice.lines.map((line) => ({
            description: line.description,
            quantity: line.quantity,
            unit: line.unit,
            unitPrice: line.unitPrice,
            lineTotal: line.lineTotal,
          })),
        },
        recipient,
        sender: invoiceSender,
        mailboxRole: invoiceMailboxRole,
        attachmentHash: bufferHash(pdf.buffer),
      });
      if (hash !== approval.contentHash) {
        return { ok: false, error: "This invoice changed after it was bound for approval. Review the updated invoice and approve it again." };
      }
      if (approval.boundRecipient && recipient.toLowerCase() !== approval.boundRecipient.toLowerCase()) {
        return { ok: false, error: "The invoice recipient changed after approval binding. Review and approve it again." };
      }
      if (approval.boundSender && invoiceSender.toLowerCase() !== approval.boundSender.toLowerCase()) {
        return { ok: false, error: "The invoice sender mailbox changed after approval binding. Review and approve it again." };
      }
    }
    const claimed = await db.approval.updateMany({
      where: { id: approval.id, status: "PENDING" },
      data: {
        status: input.decision,
        decidedById: input.userId,
        decidedAt: new Date(),
        reason: input.reason?.trim() || null,
      },
    });
    if (claimed.count === 0) return { ok: false, error: "This item has already been decided." };
    await writeAudit({
      actorId: input.userId,
      actorLabel: input.actorLabel,
      action: `customer_invoice.${input.decision.toLowerCase()}`,
      entityType: "CustomerInvoice",
      entityId: invoice.id,
      meta: { approvalId: approval.id, reason: input.reason ?? null },
    });
    return { ok: true, redirectTo: `/approvals/${approval.id}` };
  }

  // ---- PRICING_OVERRIDE ---------------------------------------------------
  const claimed = await db.approval.updateMany({
    where: { id: approval.id, status: "PENDING" },
    data: {
      status: input.decision,
      decidedById: input.userId,
      decidedAt: new Date(),
      reason: input.reason?.trim() || null,
    },
  });
  if (claimed.count === 0) return { ok: false, error: "This item has already been decided." };

  await writeAudit({
    actorId: input.userId,
    actorLabel: input.actorLabel,
    action: `approval.${input.decision.toLowerCase()}`,
    entityType: approval.type,
    entityId: approval.entityId,
    meta: { approvalId: approval.id, reason: input.reason ?? null },
  });
  return { ok: true, redirectTo: approval.enquiryId ? `/enquiries/${approval.enquiryId}` : "/approvals" };
}

/**
 * Central owner "Approve & Send" command for customer quotations, supplier
 * purchase orders and customer invoices. The decision is recorded first; the
 * shared send command then revalidates the bound approval at dispatch.
 */
export async function approveAndSendApproval(input: {
  approvalId: string;
  userId: string;
  actorLabel: string;
  reason?: string | null;
}): Promise<{ ok: boolean; error?: string; messageStatus?: string | null }> {
  const owner = await db.user.findFirst({ where: { id: input.userId, role: "OWNER", isActive: true }, select: { id: true } });
  if (!owner) return { ok: false, error: "Only an active owner can send a commercial approval." };
  const approval = await db.approval.findUnique({ where: { id: input.approvalId } });
  if (!approval) return { ok: false, error: "Approval not found." };
  if (!["PENDING", "APPROVED"].includes(approval.status)) return { ok: false, error: "This item is not available for sending." };
  if (!["CUSTOMER_QUOTATION", "SUPPLIER_PO", "CUSTOMER_INVOICE"].includes(approval.type)) {
    return { ok: false, error: "This approval type is not a commercial document send." };
  }
  const nativeBlock=await nativeApprovalBlock(db,{organizationId:approval.organizationId,type:approval.type,entityId:approval.entityId,approvalId:approval.id,actorId:input.userId,stage:approval.status==="APPROVED"?"SEND":"APPROVE"});
  if(nativeBlock)return {ok:false,error:nativeBlock};
  if(approval.type==="SUPPLIER_PO"&&approval.enquiryId){const stale=await(await import("../procurement/partnerPurchase")).invalidatePartnerPurchase(approval.organizationId,approval.enquiryId,approval.entityId,approval.id);if(stale)return {ok:false,error:stale};}
  if(approval.type==="CUSTOMER_QUOTATION"&&approval.enquiryId){const guard=await import("../procurement/stockDraftEvidence");const invalid=await guard.invalidateChangedStockDraft(approval.organizationId,approval.enquiryId,approval.entityId,approval.id);if(invalid)return {ok:false,error:invalid};}
  if (approval.status === "PENDING") {
    const decision = await decideApproval({
      approvalId: approval.id,
      decision: "APPROVED",
      userId: input.userId,
      actorLabel: input.actorLabel,
      reason: input.reason ?? null,
    });
    if (!decision.ok) return { ok: false, error: decision.error ?? "Approval could not be recorded." };
  } else {
    if (!approval.contentHash || approval.invalidatedAt ||
        (approval.expiresAt && approval.expiresAt.getTime() < Date.now())) {
      return { ok: false, error: "The approved document is no longer valid. Review and approve it again." };
    }
    const document = approval.type === "CUSTOMER_QUOTATION"
      ? await db.customerQuotation.findUnique({ where: { id: approval.entityId }, select: { status: true, sentAt: true } })
      : approval.type === "SUPPLIER_PO"
        ? await db.purchaseOrder.findUnique({ where: { id: approval.entityId }, select: { status: true, sentAt: true } })
        : await db.customerInvoice.findUnique({ where: { id: approval.entityId }, select: { status: true, sentAt: true } });
    if (!document) return { ok: false, error: "The approved document no longer exists." };
    if (document.sentAt || document.status === "SENT") return { ok: false, error: "This approved document was already sent.", messageStatus: "SENT" };
    const ready = approval.type === "CUSTOMER_INVOICE"
      ? ["AWAITING_APPROVAL", "ISSUED"].includes(document.status)
      : document.status === "APPROVED";
    if (!ready) return { ok: false, error: "The document is no longer ready to send. Review the current draft." };
  }
  const { sendQuotationById, sendPurchaseOrderById, sendInvoiceById } = await import("../commercial/sendFlow");
  const result =
    approval.type === "CUSTOMER_QUOTATION"
      ? await sendQuotationById(approval.entityId)
      : approval.type === "SUPPLIER_PO"
        ? await sendPurchaseOrderById(approval.entityId)
        : await sendInvoiceById(approval.entityId);
  if (!result.ok) return { ok: false, error: result.reason ?? "The document could not be sent.", messageStatus: result.status ?? null };
  return { ok: true, messageStatus: result.status ?? "SENT" };
}

/**
 * Explicit bulk approval for one commercial category only. Expired, changed,
 * incomplete, disputed or blocked records are excluded and reported.
 */
export async function bulkDecideApprovals(input: {
  approvalIds: string[];
  decision: "APPROVED" | "REJECTED";
  userId: string;
  actorLabel: string;
  reason?: string | null;
  sendAfterApprove?: boolean;
}): Promise<{ ok: boolean; error?: string; approved: number; rejected: number; excluded: Array<{ id: string; reason: string }> }> {
  const uniqueIds = [...new Set(input.approvalIds)];
  if (uniqueIds.length === 0) return { ok: false, error: "Select at least one item.", approved: 0, rejected: 0, excluded: [] };
  const approvals = await db.approval.findMany({ where: { id: { in: uniqueIds } } });
  const categories = new Set(approvals.map((row) => row.category ?? row.type));
  const types = new Set(approvals.map((row) => row.type));
  if (types.size > 1 || categories.size > 1) {
    return { ok: false, error: "Customer quotations, supplier purchases, invoices and exceptions cannot be mixed in one bulk action.", approved: 0, rejected: 0, excluded: [] };
  }
  let approved = 0;
  let rejected = 0;
  const excluded: Array<{ id: string; reason: string }> = [];
  for (const id of uniqueIds) {
    const approval = approvals.find((row) => row.id === id);
    if (!approval) {
      excluded.push({ id, reason: "Approval not found." });
      continue;
    }
    if (approval.status !== "PENDING") {
      excluded.push({ id, reason: "Already decided or invalidated." });
      continue;
    }
    if (approval.expiresAt && approval.expiresAt.getTime() < Date.now()) {
      excluded.push({ id, reason: "Approval expired." });
      continue;
    }
    const payload = parseJson<Record<string, unknown>>(approval.payloadJson, {});
    const warnings = Array.isArray(payload.warnings) ? (payload.warnings as string[]) : [];
    if (approval.type === "CUSTOMER_QUOTATION" && warnings.some((w) => /no price|missing/i.test(w))) {
      excluded.push({ id, reason: warnings.join(" ") });
      continue;
    }
    if (approval.type === "SUPPLIER_PO") {
      const po = await db.purchaseOrder.findUnique({ where: { id: approval.entityId }, select: { status: true } });
      if (!po || po.status !== "AWAITING_APPROVAL") {
        excluded.push({ id, reason: "Purchase order is not awaiting approval." });
        continue;
      }
      const acceptance = parseJson<Record<string, unknown>>(approval.payloadJson, {}).customerAcceptanceStatus;
      if (acceptance !== "CONVERTED") {
        excluded.push({ id, reason: "Verified customer acceptance is missing." });
        continue;
      }
    }
    const result = input.sendAfterApprove && input.decision === "APPROVED"
      ? await approveAndSendApproval({ approvalId: id, userId: input.userId, actorLabel: input.actorLabel, reason: input.reason ?? null })
      : await decideApproval({ approvalId: id, decision: input.decision, userId: input.userId, actorLabel: input.actorLabel, reason: input.reason ?? null });
    if (!result.ok) {
      excluded.push({ id, reason: result.error ?? "Could not decide approval." });
      continue;
    }
    if (input.decision === "APPROVED") approved += 1;
    else rejected += 1;
  }
  return { ok: true, approved, rejected, excluded };
}

/** Requests another supplier search for the same item (owner action). */
export async function requestAnotherSearch(enquiryItemId: string) {
  void enquiryItemId;
  throw new Error("Historical per-line sourcing is retired; use the native procurement case.");
}
