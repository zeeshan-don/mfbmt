import { nativeApprovalBlock } from "../procurement/nativeApprovalGate";
import { createHash } from "node:crypto";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import { supervise, checkApprovalBinding } from "../supervisor";
import { sourcingNow } from "../unattended/clock";

/**
 * Version-aware approval binding.
 *
 * An approval is bound to the exact recipient, sender, document version,
 * attachment contents and financial/commercial terms. Any change invalidates
 * the old approval and requires a fresh owner decision.
 */
export function stableHash(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export type QuotationForHash = {
  id: string;
  organizationId: string;
  enquiryId: string;
  quoteNumber: string;
  version: number;
  customerName: string;
  customerEmail: string | null;
  customerPhone: string | null;
  currency: string;
  subtotal: number;
  taxAmount: number;
  total: number;
  internalCostTotal: number | null;
  paymentTerms: string | null;
  deliveryTerms: string | null;
  deliveryAddress: string | null;
  validityDate: Date | null;
  notes: string | null;
  status: string;
  items: Array<{
    description: string;
    specs: string | null;
    quantity: number;
    unit: string;
    unitPrice: number | null;
    lineTotal: number | null;
    leadTimeDays: number | null;
    certification: string | null;
    countryOfOrigin: string | null;
  }>;
};

export function quotationContentHash(input: {
  quotation: QuotationForHash;
  recipient: string;
  sender: string;
  mailboxRole?: string | null;
  attachmentHash?: string | null;
}): string {
  const q = input.quotation;
  return stableHash({
    kind: "CUSTOMER_QUOTATION",
    version: q.version,
    quoteNumber: q.quoteNumber,
    recipient: input.recipient.trim().toLowerCase(),
    sender: input.sender.trim().toLowerCase(),
    mailboxRole: input.mailboxRole ?? null,
    customerName: q.customerName,
    currency: q.currency,
    subtotal: q.subtotal,
    taxAmount: q.taxAmount,
    total: q.total,
    internalCostTotal: q.internalCostTotal,
    paymentTerms: q.paymentTerms,
    deliveryTerms: q.deliveryTerms,
    deliveryAddress: q.deliveryAddress,
    validityDate: q.validityDate?.toISOString() ?? null,
    notes: q.notes,
    attachmentHash: input.attachmentHash ?? null,
    items: q.items.map((item) => ({
      description: item.description,
      specs: item.specs,
      quantity: item.quantity,
      unit: item.unit,
      unitPrice: item.unitPrice,
      lineTotal: item.lineTotal,
      leadTimeDays: item.leadTimeDays,
      certification: item.certification,
      countryOfOrigin: item.countryOfOrigin,
    })),
  });
}

export type PurchaseOrderForHash = {
  id: string;
  organizationId: string;
  poNumber: string;
  version: number;
  supplierId: string;
  currency: string;
  subtotal: unknown;
  taxAmount: unknown;
  total: unknown;
  paymentTerms: string | null;
  deliveryTerms: string | null;
  deliveryLocation: string | null;
  expectedDeliveryDate: Date | null;
  supplierNotes: string | null;
  lines: Array<{
    lineNo: number;
    description: string;
    specs: string | null;
    quantity: unknown;
    unit: string;
    unitPrice: unknown;
    taxRatePct: unknown;
    lineTotal: unknown;
  }>;
};

export function purchaseOrderContentHash(input: {
  po: PurchaseOrderForHash;
  recipient: string;
  sender: string;
  mailboxRole?: string | null;
  attachmentHash?: string | null;
  shipmentAuthorityDigest?:string;
}): string {
  const po = input.po;
  return stableHash({
    kind: "SUPPLIER_PO",
    ...(input.shipmentAuthorityDigest?{shipmentAuthorityDigest:input.shipmentAuthorityDigest}:{}),
    version: po.version,
    poNumber: po.poNumber,
    supplierId: po.supplierId,
    recipient: input.recipient.trim().toLowerCase(),
    sender: input.sender.trim().toLowerCase(),
    mailboxRole: input.mailboxRole ?? null,
    currency: po.currency,
    subtotal: String(po.subtotal),
    taxAmount: String(po.taxAmount),
    total: String(po.total),
    paymentTerms: po.paymentTerms,
    deliveryTerms: po.deliveryTerms,
    deliveryLocation: po.deliveryLocation,
    expectedDeliveryDate: po.expectedDeliveryDate?.toISOString() ?? null,
    supplierNotes: po.supplierNotes,
    attachmentHash: input.attachmentHash ?? null,
    lines: po.lines.map((line) => ({
      lineNo: line.lineNo,
      description: line.description,
      specs: line.specs,
      quantity: String(line.quantity),
      unit: line.unit,
      unitPrice: String(line.unitPrice),
      taxRatePct: String(line.taxRatePct),
      lineTotal: String(line.lineTotal),
    })),
  });
}

export type InvoiceForHash = {
  id: string;
  invoiceNumber: string;
  currency: string;
  subtotal: unknown;
  discountTotal: unknown;
  taxAmount: unknown;
  total: unknown;
  invoiceDate: Date;
  dueDate: Date | null;
  notes: string | null;
  lines: Array<{
    description: string;
    quantity: unknown;
    unit: string;
    unitPrice: unknown;
    lineTotal: unknown;
  }>;
};

export function invoiceContentHash(input: {
  invoice: InvoiceForHash;
  recipient: string;
  sender: string;
  mailboxRole?: string | null;
  attachmentHash?: string | null;
}): string {
  const invoice = input.invoice;
  return stableHash({
    kind: "CUSTOMER_INVOICE",
    invoiceNumber: invoice.invoiceNumber,
    recipient: input.recipient.trim().toLowerCase(),
    sender: input.sender.trim().toLowerCase(),
    mailboxRole: input.mailboxRole ?? null,
    currency: invoice.currency,
    subtotal: String(invoice.subtotal),
    discountTotal: String(invoice.discountTotal),
    taxAmount: String(invoice.taxAmount),
    total: String(invoice.total),
    invoiceDate: invoice.invoiceDate.toISOString(),
    dueDate: invoice.dueDate?.toISOString() ?? null,
    notes: invoice.notes,
    attachmentHash: input.attachmentHash ?? null,
    lines: invoice.lines.map((line) => ({
      description: line.description,
      quantity: String(line.quantity),
      unit: line.unit,
      unitPrice: String(line.unitPrice),
      lineTotal: String(line.lineTotal),
    })),
  });
}

export const APPROVAL_CATEGORY: Record<string, string> = {
  CUSTOMER_QUOTATION: "CUSTOMER_QUOTATION",
  SUPPLIER_PO: "SUPPLIER_PURCHASE",
  CUSTOMER_INVOICE: "CUSTOMER_INVOICE",
  SOURCING: "EXCEPTION",
  SUPPLIER_QUOTE_SEND: "EXCEPTION",
  PRICING_OVERRIDE: "EXCEPTION",
};

/**
 * Create or refresh a pending approval bound to current content. A decided
 * approval for changed content is invalidated and a fresh pending row is made.
 */
export async function bindApproval(input: {
  organizationId: string;
  type: string;
  entityType: string;
  entityId: string;
  enquiryId?: string | null;
  category?: string | null;
  contentHash: string;
  boundRecipient: string | null;
  boundSender: string | null;
  boundMailboxRole?: string | null;
  documentVersion?: string | null;
  expiresAt?: Date | null;
  requestedBy?: string;
  payload: Record<string, unknown>;
  riskNotes?: string | null;
  client?: Pick<typeof db, "approval">;
}): Promise<{ id: string; created: boolean; rebound: boolean; invalidated: number }> {
  if (!input.client) {
    return db.$transaction((tx) => bindApproval({ ...input, client: tx }));
  }
  const client = input.client;
  const scope = { organizationId: input.organizationId, type: input.type, entityId: input.entityId };
  const latest = await client.approval.findFirst({
    where: scope,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const sameBinding = latest && !latest.invalidatedAt &&
    latest.contentHash === input.contentHash &&
    latest.boundRecipient === input.boundRecipient &&
    latest.boundSender === input.boundSender &&
    latest.boundMailboxRole === (input.boundMailboxRole ?? null);
  if (sameBinding && ["PENDING", "APPROVED"].includes(latest.status)) {
    // Automated preparation must not undo "Approve without sending".
    return { id: latest.id, created: false, rebound: false, invalidated: 0 };
  }
  const pending = await client.approval.findFirst({ where: { ...scope, status: "PENDING" }, select: { id: true } });
  // Do not revise the row behind a button that an owner may already be looking
  // at. A different hash needs a different approval ID, and the old button
  // must keep referring to an invalid approval.
  if (pending) {
    await client.approval.updateMany({
      where: { ...scope, status: "PENDING" },
      data: {
        status: "INVALIDATED",
        invalidatedAt: sourcingNow(),
        invalidatedReason: "Content changed while awaiting approval. Review the new document.",
      },
    });
  }
  const decided = await client.approval.findMany({
    where: { organizationId: input.organizationId, type: input.type, entityId: input.entityId, status: { in: ["APPROVED", "CHANGES_REQUESTED"] } },
  });
  let invalidated = 0;
  for (const row of decided) {
    if (row.status === "APPROVED" && row.contentHash && row.contentHash !== input.contentHash) {
      await client.approval.update({
        where: { id: row.id },
        data: {
          status: "INVALIDATED",
          invalidatedAt: sourcingNow(),
          invalidatedReason: "Approved content changed; a fresh owner approval is required.",
        },
      });
      invalidated += 1;
    }
  }
  const created = await client.approval.create({
    data: {
      organizationId: input.organizationId,
      type: input.type,
      entityType: input.entityType,
      entityId: input.entityId,
      enquiryId: input.enquiryId ?? null,
      requestedBy: input.requestedBy ?? "SYSTEM",
      status: "PENDING",
      category: input.category ?? APPROVAL_CATEGORY[input.type] ?? "EXCEPTION",
      contentHash: input.contentHash,
      boundRecipient: input.boundRecipient,
      boundSender: input.boundSender,
      boundMailboxRole: input.boundMailboxRole ?? null,
      documentVersion: input.documentVersion ?? null,
      expiresAt: input.expiresAt ?? null,
      payloadJson: stringifyJson(input.payload),
      riskNotes: input.riskNotes ?? null,
    },
  });
  return { id: created.id, created: true, rebound: Boolean(pending), invalidated };
}

export async function invalidateApprovalsForEntity(input: {
  organizationId: string;
  type: string;
  entityId: string;
  reason: string;
}): Promise<number> {
  const now = sourcingNow();
  const rows = await db.approval.findMany({
    where: { organizationId: input.organizationId, type: input.type, entityId: input.entityId, status: "PENDING" },
    select: { id: true },
  });
  if (rows.length > 0) {
    await db.approval.updateMany({
      where: { id: { in: rows.map((row) => row.id) }, status: "PENDING" },
      data: {
        status: "CHANGES_REQUESTED",
        invalidatedAt: now,
        invalidatedReason: input.reason,
      },
    });
  }
  await supervise({
    organizationId: input.organizationId,
    subjectType: input.type,
    subjectId: input.entityId,
    checkType: "approval.invalidated_pending",
    status: "WARN",
    inputs: { reason: input.reason },
    output: { invalidatedPending: rows.length },
  });
  return rows.length;
}

export async function commercialWorkflowMode(organizationId: string): Promise<"LEGACY_STANDING" | "OWNER_APPROVAL"> {
  const policy = await db.sourcingPolicy.findUnique({ where: { organizationId }, select: { commercialWorkflow: true } });
  return policy?.commercialWorkflow === "OWNER_APPROVAL" ? "OWNER_APPROVAL" : "LEGACY_STANDING";
}

export async function assertCommercialSendAllowed(input: {
  organizationId: string;
  type: "CUSTOMER_QUOTATION" | "SUPPLIER_PO" | "CUSTOMER_INVOICE";
  entityId: string;
  currentHash: string;
  currentRecipient: string;
  currentSender?: string | null;
  currentMailboxRole?: string | null;
  actorId?: string | null;
}): Promise<{ ok: boolean; approvalId?: string | null; reason?: string }> {
  const nativeBlock=await nativeApprovalBlock(db,{organizationId:input.organizationId,type:input.type,entityId:input.entityId,stage:"SEND"});
  if(nativeBlock)return {ok:false,reason:nativeBlock};
  const mode = await commercialWorkflowMode(input.organizationId);
  const approval = await db.approval.findFirst({
    where: { organizationId: input.organizationId, type: input.type, entityId: input.entityId },
    orderBy: { createdAt: "desc" },
  });
  const requiresApproval = mode === "OWNER_APPROVAL";
  if (!approval) {
    if (!requiresApproval) return { ok: true, approvalId: null };
    const reason = "Owner approval is required before this commercial document can be sent.";
    await supervise({
      organizationId: input.organizationId,
      subjectType: input.type,
      subjectId: input.entityId,
      checkType: "approval.missing_at_dispatch",
      status: "FAIL",
      inputs: { mode, recipient: input.currentRecipient },
      output: { blocked: true, reason },
      decision: "BLOCK_SEND",
    });
    return { ok: false, reason };
  }
  // Historical or legacy approvals without a binding hash keep legacy behaviour.
  if (!approval.contentHash && !requiresApproval) return { ok: true, approvalId: approval.id };
  const check = checkApprovalBinding({
    approvalStatus: approval.status,
    approvedHash: approval.contentHash,
    currentHash: input.currentHash,
    approvedRecipient: approval.boundRecipient,
    currentRecipient: input.currentRecipient,
    expiresAt: approval.expiresAt,
    invalidatedAt: approval.invalidatedAt,
    now: sourcingNow(),
  });
  let reason = check.ok ? undefined : check.reason;
  if (
    !reason &&
    input.currentSender != null &&
    approval.boundSender != null &&
    input.currentSender.trim().toLowerCase() !== approval.boundSender.trim().toLowerCase()
  ) {
    reason = "Approved sender mailbox no longer matches the current sender. Review and approve again.";
  }
  if (
    !reason &&
    input.currentMailboxRole != null &&
    approval.boundMailboxRole != null &&
    input.currentMailboxRole !== approval.boundMailboxRole
  ) {
    reason = "Approved mailbox identity no longer matches the current mailbox. Review and approve again.";
  }
  const allowed = !reason;
  await supervise({
    organizationId: input.organizationId,
    subjectType: input.type,
    subjectId: input.entityId,
    checkType: "approval.revalidated_at_dispatch",
    status: allowed ? "PASS" : "FAIL",
    inputs: {
      mode,
      approvalId: approval.id,
      approvedHash: approval.contentHash,
      currentHash: input.currentHash,
      approvedRecipient: approval.boundRecipient,
      currentRecipient: input.currentRecipient,
      approvedSender: approval.boundSender,
      currentSender: input.currentSender ?? null,
      mailboxRole: input.currentMailboxRole ?? approval.boundMailboxRole ?? null,
      actorId: input.actorId ?? null,
    },
    output: { allowed, reason: reason ?? null },
    decision: allowed ? "ALLOW_SEND" : "BLOCK_SEND",
  });
  return allowed ? { ok: true, approvalId: approval.id } : { ok: false, approvalId: approval.id, reason };
}

export function approvalPayloadForQuotation(input: {
  quotation: {
    id: string;
    quoteNumber: string;
    version: number;
    customerName: string;
    subtotal: number;
    total: number;
    internalCostTotal: number | null;
    currency: string;
    validityDate: Date | null;
    deliveryTerms: string | null;
    enquiry?: { publicRef: string } | null;
  };
  itemCount: number;
  expectedGrossProfit: number | null;
  grossMarginPct: number | null;
  recipient: string;
  sender: string;
}): Record<string, unknown> {
  return {
    category: "CUSTOMER_QUOTATION",
    quotationId: input.quotation.id,
    quoteNumber: input.quotation.quoteNumber,
    version: input.quotation.version,
    customerName: input.quotation.customerName,
    enquiryRef: input.quotation.enquiry?.publicRef ?? null,
    itemCount: input.itemCount,
    recommendedSellingPrice: input.quotation.total,
    internalPurchasingCost: input.quotation.internalCostTotal,
    expectedGrossProfit: input.expectedGrossProfit,
    grossMarginPct: input.grossMarginPct,
    delivery: input.quotation.deliveryTerms,
    validity: input.quotation.validityDate?.toISOString() ?? null,
    currency: input.quotation.currency,
    recipient: input.recipient,
    sender: input.sender,
  };
}

export function approvalPayloadForPurchaseOrder(input: {
  po: {
    id: string;
    poNumber: string;
    version: number;
    currency: string;
    total: unknown;
    expectedDeliveryDate: Date | null;
    supplierNotes: string | null;
  };
  supplierName: string;
  relatedCustomerOrders: string[];
  itemCount: number;
  originalComparableTotal: number | null;
  finalNegotiatedCost: number;
  negotiatedReduction: number;
  recipient: string;
  sender: string;
  specificationVerified: boolean;
  customerAcceptanceStatus: string;
  evidence: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    category: "SUPPLIER_PURCHASE",
    purchaseOrderId: input.po.id,
    poNumber: input.po.poNumber,
    version: input.po.version,
    supplierName: input.supplierName,
    relatedCustomerOrders: input.relatedCustomerOrders,
    itemCount: input.itemCount,
    originalComparableQuotation: input.originalComparableTotal,
    finalNegotiatedPurchasingCost: input.finalNegotiatedCost,
    negotiatedReduction: input.negotiatedReduction,
    deliveryCommitment: input.po.expectedDeliveryDate?.toISOString() ?? null,
    specificationVerification: input.specificationVerified ? "VERIFIED" : "UNVERIFIED",
    customerAcceptanceStatus: input.customerAcceptanceStatus,
    currency: input.po.currency,
    recipient: input.recipient,
    sender: input.sender,
    evidence: input.evidence,
  };
}

export function parseApprovalPayload(payloadJson: string): Record<string, unknown> {
  return parseJson<Record<string, unknown>>(payloadJson, {});
}
