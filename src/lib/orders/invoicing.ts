import { db } from "../db";
import { writeAudit } from "../audit";
import { sha256 } from "../crypto";
import { requireTenantId } from "../tenant";
import { nextNumber } from "../workflow/sequences";
import { dec, lineTotals, money, qty, sum, toMoneyString } from "./money";
import { orderMetrics } from "./metrics";
import { recordOrderEvent } from "./events";
import { refreshSalesOrderStatus } from "./state";
import { lockSalesOrder, OrderLockError } from "./locks";

/**
 * Customer invoicing.
 *
 * An invoice is issued only for delivered quantity that has not yet been
 * invoiced. The issued lines are an immutable snapshot of the sales-order prices
 * and the configured tax rate; corrections belong in a separate credit or
 * debit record, never an edit of an issued invoice.
 */

export const INVOICE_STATUS_LABELS: Record<string, string> = {
  AWAITING_APPROVAL: "Awaiting approval",
  ISSUED: "Issued",
  PARTIALLY_PAID: "Partly paid",
  PAID: "Paid",
  VOID: "Void",
};

export async function invoicePaymentTermDays(): Promise<number> {
  const organizationId = await requireTenantId();
  const setting = await db.appSetting.findUnique({
    where: { organizationId_key: { organizationId, key: "invoices.paymentTermDays" } },
  });
  const configured = Number(setting?.value);
  return Number.isFinite(configured) && configured > 0 ? Math.round(configured) : 30;
}

export type IssueInvoiceInput = {
  salesOrderId: string;
  lines?: Array<{ salesOrderLineId: string; quantity: number | string }> | null;
  invoiceDate?: Date | string | null;
  dueDate?: Date | string | null;
  notes?: string | null;
  deliveryId?: string | null;
  idempotencyKey?: string | null;
  userId: string;
  actorLabel: string;
};

export type IssueInvoiceResult =
  | { ok: true; invoiceId: string; invoiceNumber: string; total: string; duplicate: boolean; approvalRequired: boolean }
  | { ok: false; error: string; code?: "NO_ELIGIBLE_LINES" };

class NoInvoiceableDelivery extends Error {}

export async function prepareInvoiceApproval(invoiceId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const invoice = await db.customerInvoice.findUnique({
      where: { id: invoiceId },
      select: { id: true, status: true, sentAt: true, pdfPath: true },
    });
    if (!invoice || invoice.status === "VOID") return { ok: false, error: "This invoice draft is no longer available." };
    if (invoice.sentAt) return { ok: true };
    if (invoice.pdfPath && await db.approval.findFirst({
      where: {
        type: "CUSTOMER_INVOICE", entityId: invoice.id, status: { in: ["PENDING", "APPROVED"] },
        contentHash: { not: null }, invalidatedAt: null,
      },
      select: { id: true },
    })) return { ok: true };
    const { bindInvoiceApproval } = await import("../commercial/sendFlow");
    const bound = await bindInvoiceApproval(invoice.id);
    if (!bound.ok || !bound.approvalId) {
      return { ok: false, error: bound.error ?? "The invoice could not be placed in Approvals." };
    }
    return { ok: true };
  } catch (error) {
    console.error("[invoice] approval preparation failed", error);
    return { ok: false, error: "The invoice draft could not be placed in Approvals. Retry preparation from the order." };
  }
}

export async function prepareInvoiceForConfirmedDelivery(input: {
  deliveryId: string;
  userId: string;
  actorLabel: string;
}): Promise<{ ok: true; invoiceNumber?: string } | { ok: false; error: string }> {
  const delivery = await db.delivery.findUnique({
    where: { id: input.deliveryId },
    select: { id: true, status: true, deliveredAt: true, salesOrderId: true, organizationId: true },
  });
  if (!delivery || delivery.status !== "DELIVERED") return { ok: false, error: "Confirm delivery before preparing an invoice." };
  const { commercialWorkflowMode } = await import("../commercial/approvalBinding");
  if ((await commercialWorkflowMode(delivery.organizationId)) !== "OWNER_APPROVAL") return { ok: true };
  const result = await issueCustomerInvoice({
    salesOrderId: delivery.salesOrderId,
    deliveryId: delivery.id,
    invoiceDate: delivery.deliveredAt,
    idempotencyKey: `confirmed-delivery:${delivery.id}`,
    userId: input.userId,
    actorLabel: input.actorLabel,
  });
  if (!result.ok) return result.code === "NO_ELIGIBLE_LINES" ? { ok: true } : result;
  return result.approvalRequired ? { ok: true, invoiceNumber: result.invoiceNumber } : { ok: true };
}

export async function issueCustomerInvoice(input: IssueInvoiceInput): Promise<IssueInvoiceResult> {
  const order = await db.salesOrder.findUnique({ where: { id: input.salesOrderId } });
  if (!order) return { ok: false, error: "Sales order not found." };
  if (order.status === "CLOSED" || order.status === "CANCELLED") {
    return { ok: false, error: "This sales order is closed; no further invoice can be issued." };
  }

  const requested = input.lines ?? null;
  // Each requested order line is checked against one remaining-delivery
  // balance. Reject duplicates so two entries cannot both consume it.
  if (requested && new Set(requested.map((line) => line.salesOrderLineId)).size !== requested.length) {
    return { ok: false, error: "Each sales order line may appear only once in an invoice. Combine the quantities before retrying." };
  }

  const { commercialWorkflowMode } = await import("../commercial/approvalBinding");
  const requiresApproval = (await commercialWorkflowMode(order.organizationId)) === "OWNER_APPROVAL";
  const complete = async (
    invoice: { id: string; invoiceNumber: string; sentAt?: Date | null; total: Parameters<typeof toMoneyString>[0] },
    duplicate: boolean,
  ): Promise<IssueInvoiceResult> => {
    if (requiresApproval) {
      const prepared = await prepareInvoiceApproval(invoice.id);
      if (!prepared.ok) {
        return { ok: false, error: `Invoice ${invoice.invoiceNumber} was saved as a draft, but its approval is not ready: ${prepared.error}` };
      }
    }
    return {
      ok: true, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, total: toMoneyString(invoice.total),
      duplicate, approvalRequired: requiresApproval && !invoice.sentAt,
    };
  };

  const invoiceDateRaw = input.invoiceDate ? new Date(input.invoiceDate) : new Date();
  const invoiceDate = Number.isNaN(invoiceDateRaw.getTime()) ? new Date() : invoiceDateRaw;
  const termDays = await invoicePaymentTermDays();
  const dueDateRaw = input.dueDate ? new Date(input.dueDate) : new Date(invoiceDate.getTime() + termDays * 24 * 60 * 60 * 1000);
  const dueDate = Number.isNaN(dueDateRaw.getTime()) ? null : dueDateRaw;

  const signature = sha256(
    JSON.stringify({
      orderId: order.id,
      deliveryId: input.deliveryId ?? null,
      lines: requested
        ? [...requested].sort((a, b) => a.salesOrderLineId.localeCompare(b.salesOrderLineId)).map((line) => ({ id: line.salesOrderLineId, q: String(line.quantity) }))
        : "ALL_REMAINING",
    }),
  );
  const idempotencyKey = input.idempotencyKey?.trim() || `invoice:${order.id}:${signature.slice(0, 32)}`;
  const existing = await db.customerInvoice.findUnique({
    where: { organizationId_idempotencyKey: { organizationId: order.organizationId, idempotencyKey } },
  });
  if (existing) {
    return complete(existing, true);
  }

  const invoiceNumber = await nextNumber("INV");

  try {
    const created = await db.$transaction(async (tx) => {
      // Serialize invoicing with closure and other invoice attempts, then
      // recompute delivered/uninvoiced quantity under the lock.
      await lockSalesOrder(tx, order.id);
      // A duplicate proof or parallel invoice attempt can reach this point
      // after the first commit. Reuse that same draft under the order lock.
      const current = await tx.customerInvoice.findUnique({
        where: { organizationId_idempotencyKey: { organizationId: order.organizationId, idempotencyKey } },
      });
      if (current) return { invoice: current, duplicate: true };
      const metrics = await orderMetrics(tx, order.id);
      const delivery = input.deliveryId ? await tx.delivery.findFirst({
        where: { id: input.deliveryId, salesOrderId: order.id, status: "DELIVERED" },
        include: { lines: true },
      }) : null;
      if (input.deliveryId && !delivery) throw new Error("Invoice quantities must belong to a confirmed delivery on this order.");
      const deliveryQty = new Map(delivery?.lines.map((line) => [line.salesOrderLineId, qty(line.quantity)]) ?? []);
      const eligibleQty = (metric: (typeof metrics.lines)[number]) => {
        if (!delivery) return metric.remainingToDraft;
        const allowed = deliveryQty.get(metric.id) ?? qty(0);
        return allowed.lt(metric.remainingToDraft) ? allowed : metric.remainingToDraft;
      };
      const targets: Array<{ lineId: string; description: string; unit: string; quantity: ReturnType<typeof qty>; unitPrice: ReturnType<typeof money>; discountPct: ReturnType<typeof dec>; taxRatePct: ReturnType<typeof dec> }> = [];

      if (requested) {
        for (const line of requested) {
          const metric = metrics.lines.find((candidate) => candidate.id === line.salesOrderLineId);
          if (!metric) throw new Error("An invoice line does not belong to this sales order.");
          const quantity = qty(line.quantity);
          if (quantity.lte(0)) throw new Error(`Invoice quantity for "${metric.description}" must be positive.`);
          const remaining = eligibleQty(metric);
          if (quantity.gt(remaining)) {
            throw new Error(
              `Only ${remaining.toFixed(4)} ${metric.unit} of "${metric.description}" is delivered and not yet invoiced.`,
            );
          }
          const orderLine = await tx.salesOrderLine.findUnique({ where: { id: metric.id } });
          if (!orderLine) throw new Error("Sales order line not found.");
          targets.push({
            lineId: metric.id,
            description: metric.description,
            unit: metric.unit,
            quantity,
            unitPrice: money(orderLine.unitPrice),
            discountPct: dec(orderLine.discountPct),
            taxRatePct: dec(orderLine.taxRatePct),
          });
        }
      } else {
        for (const metric of metrics.lines) {
          const remaining = eligibleQty(metric);
          if (remaining.lte(0)) continue;
          const orderLine = await tx.salesOrderLine.findUnique({ where: { id: metric.id } });
          if (!orderLine) throw new Error("Sales order line not found.");
          targets.push({
            lineId: metric.id,
            description: metric.description,
            unit: metric.unit,
            quantity: remaining,
            unitPrice: money(orderLine.unitPrice),
            discountPct: dec(orderLine.discountPct),
            taxRatePct: dec(orderLine.taxRatePct),
          });
        }
      }

      if (targets.length === 0) {
        throw new NoInvoiceableDelivery("Nothing delivered is awaiting an invoice. Dispatch or confirm delivery first.");
      }

      const computed = targets.map((line) => ({ line, totals: lineTotals(line) }));
      const subtotal = money(sum(computed.map(({ totals }) => totals.net)));
      const discountTotal = money(sum(computed.map(({ totals }) => totals.discountAmount)));
      const taxAmount = money(sum(computed.map(({ totals }) => totals.taxAmount)));
      const total = money(subtotal.plus(taxAmount));
      const taxRatePct = subtotal.gt(0) ? dec(money(taxAmount.div(subtotal).times(100))) : dec(0);
      const org = await tx.organization.findUnique({ where: { id: order.organizationId } });

      const invoice = await tx.customerInvoice.create({
        data: {
          invoiceNumber,
          idempotencyKey,
          salesOrderId: order.id,
          customerId: order.customerId,
          status: requiresApproval ? "AWAITING_APPROVAL" : "ISSUED",
          invoiceDate,
          dueDate,
          currency: order.currency,
          subtotal,
          discountTotal,
          taxAmount,
          taxLabel: org?.taxLabel ?? null,
          taxRatePct,
          total,
          deliveryId: input.deliveryId ?? null,
          notes: input.notes?.trim() || null,
          issuedById: input.userId,
          issuedAt: invoiceDate,
          lines: {
            create: computed.map(({ line, totals }) => ({
              salesOrderLineId: line.lineId,
              description: line.description,
              quantity: line.quantity,
              unit: line.unit,
              unitPrice: line.unitPrice,
              discountPct: line.discountPct,
              discountAmount: totals.discountAmount,
              taxRatePct: line.taxRatePct,
              taxAmount: totals.taxAmount,
              lineTotal: totals.net,
            })),
          },
        },
      });

      await recordOrderEvent(tx, {
        entityType: "CustomerInvoice",
        entityId: invoice.id,
        fromStatus: null,
        toStatus: invoice.status,
        actorId: input.userId,
        actorLabel: input.actorLabel,
        reason: requiresApproval ? `Invoice ${invoiceNumber} drafted for approval` : `Invoice ${invoiceNumber} issued`,
        meta: { salesOrderId: order.id, currency: order.currency, total: total.toFixed(4) },
      });
      await refreshSalesOrderStatus(tx, order.id, { id: input.userId, label: input.actorLabel });
      return { invoice, duplicate: false };
    });
    if (created.duplicate) return complete(created.invoice, true);
    const invoice = created.invoice;

    await writeAudit({
      actorId: input.userId,
      actorLabel: input.actorLabel,
      action: requiresApproval ? "customer_invoice.drafted" : "customer_invoice.issued",
      entityType: "CustomerInvoice",
      entityId: invoice.id,
      meta: {
        invoiceNumber: invoice.invoiceNumber,
        salesOrderId: order.id,
        currency: invoice.currency,
        subtotal: invoice.subtotal.toFixed(4),
        taxAmount: invoice.taxAmount.toFixed(4),
        total: invoice.total.toFixed(4),
        dueDate: invoice.dueDate?.toISOString() ?? null,
      },
    });
    return complete(invoice, false);
  } catch (error) {
    if (error instanceof NoInvoiceableDelivery) return { ok: false, error: error.message, code: "NO_ELIGIBLE_LINES" };
    if (error instanceof OrderLockError) return { ok: false, error: error.message };
    if (typeof error === "object" && error && (error as { code?: string }).code === "P2002") {
      const raced = await db.customerInvoice.findUnique({
        where: { organizationId_idempotencyKey: { organizationId: order.organizationId, idempotencyKey } },
      });
      if (raced) {
        return complete(raced, true);
      }
    }
    if (error instanceof Error) return { ok: false, error: error.message };
    throw error;
  }
}

export async function customerInvoicesForOrder(salesOrderId: string) {
  return db.customerInvoice.findMany({
    where: { salesOrderId },
    orderBy: { invoiceDate: "desc" },
    include: {
      lines: { orderBy: { createdAt: "asc" } },
      allocations: { include: { payment: true } },
    },
  });
}

