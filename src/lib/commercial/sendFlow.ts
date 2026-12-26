import {nativeApprovalBlock} from "../procurement/nativeApprovalGate";
import {stockQuoteBlock} from "../procurement/stockDraftEvidence";
import { commercialProposalBlock, procurementOfferIds } from "./proposalDispatchEvidence";
import { db } from "../db";
import { stringifyJson } from "../json";
import {
  bindApproval,
  quotationContentHash,
  purchaseOrderContentHash,
  invoiceContentHash,
  approvalPayloadForQuotation,
  approvalPayloadForPurchaseOrder,
  assertCommercialSendAllowed,
  commercialWorkflowMode,
} from "./approvalBinding";
import {
  buildQuotationPdfBuffer,
  buildPurchaseOrderPdfBuffer,
  buildInvoicePdfBuffer,
  storeDeterministicPdf,
  bufferHash,
} from "../pdf/documents";
import { dispatchPendingForEnquiry } from "../unattended/planning";
import { enqueueReviewedCommercialMessage } from "./approvedQueue";
import { sourcingNow } from "../unattended/clock";
import { purchaseOrderBody } from "../orders/purchaseOrders";
import { lockCustomerInvoice } from "../orders/locks";
import { correlationTokenFor, correlationReference } from "../orders/tokens";
import { mailboxAddressForRole, mailboxRoleForApprovalType } from "../email/mailboxes";

const round2 = (value: number) => Math.round(value * 100) / 100;

export async function bindQuotationApproval(quotationId: string, client: import("@prisma/client").Prisma.TransactionClient = db): Promise<{ ok: boolean; approvalId?: string; error?: string }> {
  const quotation = await client.customerQuotation.findUnique({
    where: { id: quotationId },
    include: { items: {orderBy:{id:"asc"}}, enquiry: { select: { publicRef: true, organizationId: true } } },
  });
  if (!quotation) return { ok: false, error: "Quotation not found." };
  const stockBlock=await stockQuoteBlock(client,quotation.organizationId,quotation.enquiryId,quotation.id);if(stockBlock)return {ok:false,error:stockBlock};
  const org = await client.organization.findUnique({ where: { id: quotation.organizationId }, select: { email: true, name: true } });
  const recipient = (quotation.customerEmail ?? "").trim();
  const mailboxRole = mailboxRoleForApprovalType("CUSTOMER_QUOTATION");
  const sender = client===db ? (await mailboxAddressForRole(mailboxRole)) ?? (org?.email ?? "").trim() : (await client.mailboxConnection.findFirst({where:{organizationId:quotation.organizationId,role:"SALES",status:"CONNECTED"},select:{address:true}}))?.address ?? "";
  const pdf = await buildQuotationPdfBuffer(quotation.id, client);
  if (!pdf.ok) return { ok: false, error: pdf.error };
  const attachmentHash = bufferHash(pdf.buffer);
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
    attachmentHash,
  });
  const cost = quotation.internalCostComplete && quotation.internalCostTotal != null ? Number(quotation.internalCostTotal) : null;
  const subtotal = Number(quotation.subtotal);
  const expectedGrossProfit = cost == null ? null : round2(subtotal - cost);
  const grossMarginPct = cost != null && subtotal > 0 && expectedGrossProfit != null ? round2((expectedGrossProfit / subtotal) * 100) : null;
  const warnings: string[] = [];
  const unpriced = quotation.items.filter((item) => item.unitPrice == null || item.unitPrice <= 0);
  if (unpriced.length > 0) warnings.push(`${unpriced.length} line(s) have no price.`);
  if (cost == null) warnings.push("Internal purchasing cost is incomplete.");
  if (!recipient) warnings.push("Customer email address is missing.");
  if (quotation.validityDate && quotation.validityDate.getTime() < sourcingNow().getTime()) warnings.push("Quotation validity date has passed.");
  const payload = {
    ...approvalPayloadForQuotation({
      quotation: {
        id: quotation.id,
        quoteNumber: quotation.quoteNumber,
        version: quotation.version,
        customerName: quotation.customerName,
        subtotal,
        total: Number(quotation.total),
        internalCostTotal: cost,
        currency: quotation.currency,
        validityDate: quotation.validityDate,
        deliveryTerms: quotation.deliveryTerms,
        enquiry: quotation.enquiry,
      },
      itemCount: quotation.items.length,
      expectedGrossProfit,
      grossMarginPct,
      recipient,
      sender,
    }),
    attachmentSha256: attachmentHash,
    attachmentFilename: `${quotation.quoteNumber}.pdf`,
    mailboxRole,
    warnings,
    items: quotation.items.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unit: item.unit,
      unitPrice: item.unitPrice == null ? null : Number(item.unitPrice),
      costPrice: item.costPrice == null ? null : Number(item.costPrice),
      lineTotal: item.lineTotal == null ? null : Number(item.lineTotal),
      leadTimeDays: item.leadTimeDays,
    })),
  };
  const bound = await bindApproval({
    organizationId: quotation.organizationId,
    type: "CUSTOMER_QUOTATION",
    entityType: "CustomerQuotation",
    entityId: quotation.id,
    enquiryId: quotation.enquiryId,
    contentHash: hash,
    boundRecipient: recipient,
    boundSender: sender,
    boundMailboxRole: mailboxRole,
    documentVersion: `v${quotation.version}`,
    expiresAt: quotation.validityDate,
    payload,
    riskNotes: warnings.join(" "),
    client:client===db?undefined:client,
  });
  if (bound.created && quotation.status === "APPROVED") {
    // Approved content changed: the old approval was invalidated and a fresh
    // pending approval exists, so the quotation is no longer sendable until the
    // owner approves the new bound version.
    await client.customerQuotation.update({
      where: { id: quotation.id },
      data: { status: "AWAITING_APPROVAL", approvedAt: null, approvedById: null },
    });
  }
  // Keep a secure preview path available for unapproved drafts. The approval
  // payload and binding hash are generated from the exact same PDF bytes.
  const stored = await storeDeterministicPdf({
    kind: "quotation",
    number: quotation.quoteNumber,
    version: quotation.version,
    organizationId: quotation.organizationId,
    buffer: pdf.buffer,
  });
  await client.customerQuotation.update({ where: { id: quotation.id }, data: { pdfPath: stored.storagePath, pdfGeneratedAt: sourcingNow() } });
  return { ok: true, approvalId: bound.id };
}

export async function bindPurchaseOrderApproval(poId: string, edit?: {client: import("@prisma/client").Prisma.TransactionClient; sender: string}): Promise<{ ok: boolean; approvalId?: string; error?: string }> {
  const client=edit?.client??db;
  const po = await client.purchaseOrder.findUnique({
    where: { id: poId },
    include: { lines: { orderBy: { lineNo: "asc" }, include: { supplierOffer: { select: { sourcingOfferVersionId: true } } } }, supplier: true, salesOrder: { include: { quotation: true } } },
  });
  if (!po) return { ok: false, error: "Purchase order not found." };
  const shipment=await(await import("../procurement/partnerPurchase")).currentPurchaseShipment(client,po.organizationId,po);if(!shipment.ok)return {ok:false,error:shipment.error};if(shipment.charge&&po.supplier.email?.trim().toLowerCase()!==shipment.charge.supplierAddress.toLowerCase())return {ok:false,error:"Supplier shipment payee changed."};
  const org = await client.organization.findUnique({ where: { id: po.organizationId }, select: { email: true, name: true } });
  const recipient = (po.supplier.email ?? "").trim();
  const mailboxRole = mailboxRoleForApprovalType("SUPPLIER_PO");
  const sender = edit?.sender ?? (await mailboxAddressForRole(mailboxRole)) ?? (org?.email ?? "").trim();
  const pdf = await buildPurchaseOrderPdfBuffer(po.id,client);
  if (!pdf.ok) return { ok: false, error: pdf.error };
  const attachmentHash = bufferHash(pdf.buffer);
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
    attachmentHash,
  });
  const originalTotal = po.lines.reduce((sum, line) => sum + Number(line.quantity) * Number(line.unitPrice), 0)+(shipment.charge?Number(shipment.charge.amount):0);
  const finalTotal = shipment.charge?Number(po.total):Number(po.subtotal);
  const evidence = await Promise.all(
    po.lines.map(async (line) => {
      const versionId = line.supplierOffer?.sourcingOfferVersionId;
      const sourceLine = versionId
        ? await client.sourcingOfferVersion.findFirst({
            where: { id: versionId, supplierId: po.supplierId, organizationId: po.organizationId },
          })
        : null;
      return {
        lineNo: line.lineNo,
        description: line.description,
        offerVersionId: sourceLine?.id ?? null,
        sourceReplyId: sourceLine?.sourceReplyId ?? null,
        batchId: sourceLine?.batchId ?? null,
        batchLineId: sourceLine?.batchLineId ?? null,
        originalUnitPrice: sourceLine?.unitPrice == null ? null : Number(sourceLine.unitPrice),
        finalUnitPrice: Number(line.unitPrice),
        evidenceJson: sourceLine?.evidenceJson ?? null,
      };
    }),
  );
  const review = await client.customerAcceptanceReview.findFirst({
    where: { salesOrderId: po.salesOrderId, status: "CONVERTED" },
    orderBy: { createdAt: "desc" },
  });
  const payload = {
    ...approvalPayloadForPurchaseOrder({
      po: {
        id: po.id,
        poNumber: po.poNumber,
        version: po.version,
        currency: po.currency,
        total: po.total,
        expectedDeliveryDate: po.expectedDeliveryDate,
        supplierNotes: po.supplierNotes,
      },
      supplierName: po.supplier.name,
      relatedCustomerOrders: [po.salesOrder.orderNumber],
      itemCount: po.lines.length,
      originalComparableTotal: round2(originalTotal),
      finalNegotiatedCost: round2(finalTotal),
      negotiatedReduction: round2(Math.max(0, originalTotal - finalTotal)),
      recipient,
      sender,
      specificationVerified: true,
      customerAcceptanceStatus: review?.status ?? "MISSING",
      evidence: { lines: evidence, customerAcceptanceReviewId: review?.id ?? null, quotationVersion: po.salesOrder.quotationVersion },
    }),
    ...(shipment.charge?{goodsSubtotal:Number(po.subtotal),supplierShipmentCharge:shipment.charge,taxAmount:Number(po.taxAmount),shipmentAuthorityDigest:shipment.authorityDigest}:{}),
    attachmentSha256: attachmentHash,
    attachmentFilename: `${po.poNumber}.pdf`,
    mailboxRole,
    warnings: recipient ? [] : ["Supplier email address is missing."],
    items: po.lines.map((line) => ({
      description: line.description,
      quantity: Number(line.quantity),
      unit: line.unit,
      unitPrice: Number(line.unitPrice),
      lineTotal: Number(line.lineTotal),
      leadTimeDays: null,
    })),
    evidenceLines: evidence,
  };
  const bound = await bindApproval({
    ...(edit?{client}:{}),
    organizationId: po.organizationId,
    type: "SUPPLIER_PO",
    entityType: "PurchaseOrder",
    entityId: po.id,
    enquiryId: po.salesOrder.enquiryId ?? po.salesOrder.quotation.enquiryId,
    contentHash: hash,
    boundRecipient: recipient,
    boundSender: sender,
    boundMailboxRole: mailboxRole,
    documentVersion: `v${po.version}`,
    payload,
    riskNotes: recipient ? null : "Supplier email address is missing.",
  });
  if (bound.created && po.status === "APPROVED") {
    await client.purchaseOrder.update({
      where: { id: po.id },
      data: { status: "AWAITING_APPROVAL", approvedAt: null, approvedById: null },
    });
  }
  if(edit)return {ok:true,approvalId:bound.id};
  const stored = await storeDeterministicPdf({
    kind: "purchase-order",
    number: po.poNumber,
    version: po.version,
    organizationId: po.organizationId,
    buffer: pdf.buffer,
  });
  await client.purchaseOrder.update({ where: { id: po.id }, data: { pdfPath: stored.storagePath } });
  return { ok: true, approvalId: bound.id };
}

export async function bindInvoiceApproval(invoiceId: string): Promise<{ ok: boolean; approvalId?: string; error?: string }> {
  const invoice = await db.customerInvoice.findUnique({
    where: { id: invoiceId },
    include: { lines: true, salesOrder: true, customer: true },
  });
  if (!invoice) return { ok: false, error: "Invoice not found." };
  const org = await db.organization.findUnique({ where: { id: invoice.organizationId }, select: { email: true, name: true } });
  const recipient = (invoice.salesOrder.customerEmail ?? "").trim();
  if (!recipient) return { ok: false, error: "The accepted sales order has no buyer email. Invoice approval was not created." };
  if (invoice.status === "VOID" || invoice.sentAt) return { ok: false, error: "Only an unsent invoice can be prepared for approval." };
  const mailboxRole = mailboxRoleForApprovalType("CUSTOMER_INVOICE");
  const sender = (await mailboxAddressForRole(mailboxRole)) ?? (org?.email ?? "").trim();
  const pdf = await buildInvoicePdfBuffer(invoice.id);
  if (!pdf.ok) return { ok: false, error: pdf.error };
  const attachmentHash = bufferHash(pdf.buffer);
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
    sender,
    mailboxRole,
    attachmentHash,
  });
  const payload = {
    category: "CUSTOMER_INVOICE",
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    salesOrderNumber: invoice.salesOrder.orderNumber,
    customerName: invoice.customer?.name ?? invoice.salesOrder.customerName,
    itemCount: invoice.lines.length,
    total: Number(invoice.total),
    currency: invoice.currency,
    invoiceDate: invoice.invoiceDate.toISOString(),
    dueDate: invoice.dueDate?.toISOString() ?? null,
    recipient,
    sender,
    mailboxRole,
    attachmentSha256: attachmentHash,
    attachmentFilename: `${invoice.invoiceNumber}.pdf`,
    warnings: recipient ? [] : ["Customer email address is missing."],
    items: invoice.lines.map((line) => ({
      description: line.description,
      quantity: Number(line.quantity),
      unit: line.unit,
      unitPrice: Number(line.unitPrice),
      lineTotal: Number(line.lineTotal),
    })),
  };
  // PDF storage may involve network I/O. Complete it before the transaction
  // that serializes duplicate delivery callbacks and binds the approval.
  const stored = await storeDeterministicPdf({
    kind: "invoice",
    number: invoice.invoiceNumber,
    version: 1,
    organizationId: invoice.organizationId,
    buffer: pdf.buffer,
  });
  return db.$transaction(async (tx) => {
    await lockCustomerInvoice(tx, invoice.id);
    const current = await tx.customerInvoice.findUnique({ where: { id: invoice.id }, select: { sentAt: true, status: true } });
    if (!current || current.status === "VOID") return { ok: false, error: "This invoice draft is no longer available." };
    const existing = await tx.approval.findFirst({
      where: { type: "CUSTOMER_INVOICE", entityId: invoice.id, status: { in: ["PENDING", "APPROVED"] }, invalidatedAt: null },
      orderBy: { createdAt: "desc" },
    });
    if (current.sentAt) return existing ? { ok: true, approvalId: existing.id } : { ok: false, error: "This invoice was already sent." };
    if (existing?.contentHash === hash) {
      await tx.customerInvoice.update({ where: { id: invoice.id }, data: { pdfPath: stored.storagePath } });
      return { ok: true, approvalId: existing.id };
    }
    // A generic or obsolete pending row is not the approval of this exact
    // version; retire it instead of reusing an invalidated pending decision.
    await tx.approval.updateMany({
      where: { type: "CUSTOMER_INVOICE", entityId: invoice.id, status: "PENDING" },
      data: { status: "CANCELLED", invalidatedAt: sourcingNow(), invalidatedReason: "Replaced by a fresh invoice approval." },
    });
    const bound = await bindApproval({
      client: tx,
      organizationId: invoice.organizationId,
      type: "CUSTOMER_INVOICE",
      entityType: "CustomerInvoice",
      entityId: invoice.id,
      enquiryId: invoice.salesOrder.enquiryId,
      contentHash: hash,
      boundRecipient: recipient,
      boundSender: sender,
      boundMailboxRole: mailboxRole,
      documentVersion: "v1",
      payload,
    });
    await tx.customerInvoice.update({ where: { id: invoice.id }, data: { pdfPath: stored.storagePath } });
    return { ok: true, approvalId: bound.id };
  });
}

/**
 * Shared version-aware commercial send command used by manual, automated and
 * bulk paths. Enqueue is idempotent by operation key; dispatch revalidates the
 * owner approval against the exact document content before transmission.
 */
export async function sendQuotationById(quotationId: string, policyVersion: number | null = null): Promise<{ ok: boolean; status?: string | null; reason?: string }> {
  const quotation = await db.customerQuotation.findUnique({ where: { id: quotationId }, include: { items: {orderBy:{id:"asc"}}, enquiry: { select: { publicRef: true } } } });
  if (!quotation) return { ok: false, reason: "Quotation not found." };
  const nativeBlock=await nativeApprovalBlock(db,{organizationId:quotation.organizationId,type:"CUSTOMER_QUOTATION",entityId:quotation.id,stage:"SEND"});
  if(nativeBlock)return {ok:false,status:"BLOCKED",reason:nativeBlock};
  const stockBlock=await stockQuoteBlock(db,quotation.organizationId,quotation.enquiryId,quotation.id);if(stockBlock)return {ok:false,status:"BLOCKED",reason:stockBlock};
  const offerIds = procurementOfferIds(quotation.items);
  if (offerIds.some(Boolean)) {
    const sourceBlock = await commercialProposalBlock(db, { organizationId: quotation.organizationId, enquiryId: quotation.enquiryId,
      ownerWorkflow: await commercialWorkflowMode(quotation.organizationId) === "OWNER_APPROVAL", offerIds,quoteId:quotation.id });
    if (sourceBlock) return { ok: false, status: "BLOCKED", reason: sourceBlock };
  }
  const org = await db.organization.findUnique({ where: { id: quotation.organizationId }, select: { email: true, name: true } });
  const recipient = (quotation.customerEmail ?? "").trim();
  if (!recipient) return { ok: false, reason: "Quotation has no customer email." };
  const mailboxRole = mailboxRoleForApprovalType("CUSTOMER_QUOTATION");
  const senderAddress = (await mailboxAddressForRole(mailboxRole)) ?? (org?.email ?? "").trim();
  const pdf = await buildQuotationPdfBuffer(quotation.id);
  if (!pdf.ok) return { ok: false, reason: pdf.error };
  const stored = await storeDeterministicPdf({ kind: "quotation", number: quotation.quoteNumber, version: quotation.version, organizationId: quotation.organizationId, buffer: pdf.buffer });
  const attachmentHash = bufferHash(pdf.buffer);
  await db.customerQuotation.update({ where: { id: quotation.id }, data: { pdfPath: stored.storagePath, pdfGeneratedAt: sourcingNow() } });
  const hash = quotationContentHash({
    quotation: {
      ...quotation,
      subtotal: Number(quotation.subtotal),
      taxAmount: Number(quotation.taxAmount),
      total: Number(quotation.total),
      internalCostTotal: quotation.internalCostTotal == null ? null : Number(quotation.internalCostTotal),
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
    sender: senderAddress,
    mailboxRole,
    attachmentHash,
  });
  const preflight = await assertCommercialSendAllowed({
    organizationId: quotation.organizationId,
    type: "CUSTOMER_QUOTATION",
    entityId: quotation.id,
    currentHash: hash,
    currentRecipient: recipient,
    currentSender: senderAddress,
    currentMailboxRole: mailboxRole,
  });
  if (!preflight.ok) return { ok: false, status: "BLOCKED", reason: preflight.reason ?? "Owner approval is required before sending." };
  const token = quotation.correlationToken ?? correlationTokenFor("QTN", quotation.id);
  await db.customerQuotation.update({ where: { id: quotation.id }, data: { correlationToken: token } });
  const reference = correlationReference("QTN", token);
  const subject = `Quotation ${quotation.quoteNumber} [${reference}]`;
  const body = [
    `Dear ${quotation.customerName},`,
    "",
    `Please find our quotation ${quotation.quoteNumber} attached.`,
    `Total: ${quotation.currency} ${Number(quotation.total).toFixed(2)}`,
    `Reference: ${reference}`,
    quotation.notes ? `\n${quotation.notes}` : "",
    "",
    "Thank you,",
  ].filter((line) => line !== "").join("\n");
  const operationKey = `customer-quote:${quotation.id}:v${quotation.version}`;
  await enqueueReviewedCommercialMessage({
    enquiryId: quotation.enquiryId,
    threadId: null,
    kind: "CUSTOMER_QUOTE",
    round: quotation.version,
    operationKey,
    recipient,
    subject,
    body,
    policyVersion,
    attachmentStorage: [{ filename: `${quotation.quoteNumber}.pdf`, contentType: "application/pdf", storagePath: stored.storagePath, sha256: attachmentHash, sizeBytes: pdf.buffer.length }],
    decision: { relatedId: quotation.id, correlationToken: token, version: quotation.version, attachmentSha256: attachmentHash, expectedHashPreview: hash, pdfPath: stored.storagePath, simulatedClock: sourcingNow().toISOString() },
    metadata: { quotationId: quotation.id, quoteNumber: quotation.quoteNumber, pdfPath: stored.storagePath, correlationToken: token },
  }, { organizationId: quotation.organizationId, entityId: quotation.id, approvalId: preflight.approvalId, hash: hash, approvedSender: senderAddress });
  await dispatchPendingForEnquiry(quotation.enquiryId,{exactCommercialOperationKey:operationKey});
  const message = await db.sourcingMessage.findUnique({ where: { organizationId_operationKey: { organizationId: quotation.organizationId, operationKey } } });
  if (message?.status === "CANCELLED") return { ok: false, status: message.status, reason: message.error ?? "Approval is not valid for the current document." };
  if (message?.status === "UNCERTAIN") return { ok: false, status: message.status, reason: "Provider outcome is uncertain and requires reconciliation." };
  return { ok: message?.status === "SENT", status: message?.status ?? null, reason: message?.status === "SENT" ? undefined : message?.error ?? "Message was not sent." };
}

export async function sendPurchaseOrderById(poId: string, policyVersion: number | null = null): Promise<{ ok: boolean; status?: string | null; reason?: string }> {
  const po = await db.purchaseOrder.findUnique({ where: { id: poId }, include: { lines: { orderBy: { lineNo: "asc" } }, supplier: true, salesOrder: true } });
  if (!po) return { ok: false, reason: "Purchase order not found." };
  const shipment=await(await import("../procurement/partnerPurchase")).currentPurchaseShipment(db,po.organizationId,po);if(!shipment.ok)return {ok:false,reason:shipment.error};
  const nativeBlock=await nativeApprovalBlock(db,{organizationId:po.organizationId,type:"SUPPLIER_PO",entityId:po.id,stage:"SEND"});
  if(nativeBlock)return {ok:false,status:"BLOCKED",reason:nativeBlock};
  const recipient = (po.supplier.email ?? "").trim();
  if (!recipient) return { ok: false, reason: "Supplier has no email address." };
  const order = await db.salesOrder.findUnique({ where: { id: po.salesOrderId }, select: { enquiryId: true, quotation: { select: { enquiryId: true } } } });
  const scopedEnquiryId = order?.enquiryId ?? order?.quotation.enquiryId;
  if (!scopedEnquiryId) return { ok: false, reason: "Purchase order is not linked to an enquiry." };
  const partnerHold=await(await import("../procurement/partnerPurchase")).partnerPurchaseBlock(db,po.organizationId,scopedEnquiryId,po.id);if(partnerHold)return {ok:false,status:"BLOCKED",reason:partnerHold};
  const offerIds = po.lines.map(line => line.supplierOfferId);
  if (offerIds.some(Boolean)) {
    const sourceBlock = await commercialProposalBlock(db, { organizationId: po.organizationId, enquiryId: scopedEnquiryId,
      ownerWorkflow: await commercialWorkflowMode(po.organizationId) === "OWNER_APPROVAL", offerIds,quoteId:po.salesOrder.quotationId });
    if (sourceBlock) return { ok: false, status: "BLOCKED", reason: sourceBlock };
  }
  const org = await db.organization.findUnique({ where: { id: po.organizationId }, select: { email: true, name: true } });
  const pdf = await buildPurchaseOrderPdfBuffer(po.id);
  if (!pdf.ok) return { ok: false, reason: pdf.error };
  const stored = await storeDeterministicPdf({ kind: "purchase-order", number: po.poNumber, version: po.version, organizationId: po.organizationId, buffer: pdf.buffer });
  await db.purchaseOrder.update({ where: { id: po.id }, data: { pdfPath: stored.storagePath } });
  const poAttachmentHash = bufferHash(pdf.buffer);
  const poRecipient = recipient;
  const poMailboxRole = mailboxRoleForApprovalType("SUPPLIER_PO");
  const poSender = (await mailboxAddressForRole(poMailboxRole)) ?? (org?.email ?? "").trim();
  const poHash = purchaseOrderContentHash({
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
    recipient: poRecipient,
    sender: poSender,
    mailboxRole: poMailboxRole,
    attachmentHash: poAttachmentHash,
  });
  const poPreflight = await assertCommercialSendAllowed({
    organizationId: po.organizationId,
    type: "SUPPLIER_PO",
    entityId: po.id,
    currentHash: poHash,
    currentRecipient: poRecipient,
    currentSender: poSender,
    currentMailboxRole: poMailboxRole,
  });
  if (!poPreflight.ok) return { ok: false, status: "BLOCKED", reason: poPreflight.reason ?? "Owner approval is required before sending." };
  const token = po.correlationToken ?? correlationTokenFor("PO", po.id);
  await db.purchaseOrder.update({ where: { id: po.id }, data: { correlationToken: token } });
  const reference = correlationReference("PO", token);
  const subject = `Purchase Order ${po.poNumber} [${reference}]`;
  const body = purchaseOrderBody({
    organizationName: org?.name ?? "Procurement",
    poNumber: po.poNumber,
    supplierName: po.supplier.name,
    salesOrderNumber: po.salesOrder.orderNumber,
    currency: po.currency,
    deliveryLocation: po.deliveryLocation,
    expectedDeliveryDate: po.expectedDeliveryDate,
    paymentTerms: po.paymentTerms,
    lines: po.lines.map((line) => ({
      description: line.description,
      specs: line.specs,
      quantity: Number(line.quantity),
      unit: line.unit,
      unitPrice: Number(line.unitPrice),
      lineTotal: Number(line.lineTotal),
    })),
    subtotal: Number(po.subtotal),
    ...(shipment.charge?{shipmentCharge:Number(shipment.charge.amount)}:{}),
    taxAmount: Number(po.taxAmount),
    total: Number(po.total),
    supplierNotes: po.supplierNotes,
    reference,
  });
  const operationKey = `supplier-po:${po.id}`;
  await enqueueReviewedCommercialMessage({
    enquiryId: scopedEnquiryId,
    threadId: null,
    kind: "CUSTOMER_PO",
    round: 1,
    operationKey,
    recipient,
    subject,
    body,
    policyVersion,
    attachmentStorage: [{ filename: `${po.poNumber}.pdf`, contentType: "application/pdf", storagePath: stored.storagePath, sha256: bufferHash(pdf.buffer), sizeBytes: pdf.buffer.length }],
    decision: { relatedId: po.id, correlationToken: token, attachmentSha256: bufferHash(pdf.buffer), pdfPath: stored.storagePath, simulatedClock: sourcingNow().toISOString() },
    metadata: { purchaseOrderId: po.id, poNumber: po.poNumber, supplierId: po.supplierId, correlationToken: token },
  }, { organizationId: po.organizationId, entityId: po.id, approvalId: poPreflight.approvalId, hash: poHash, approvedSender: poSender });
  await dispatchPendingForEnquiry(scopedEnquiryId,{exactCommercialOperationKey:operationKey});
  const message = await db.sourcingMessage.findUnique({ where: { organizationId_operationKey: { organizationId: po.organizationId, operationKey } } });
  if (message?.status === "CANCELLED") return { ok: false, status: message.status, reason: message.error ?? "Approval is not valid for the current document." };
  if (message?.status === "UNCERTAIN") return { ok: false, status: message.status, reason: "Provider outcome is uncertain and requires reconciliation." };
  return { ok: message?.status === "SENT", status: message?.status ?? null, reason: message?.status === "SENT" ? undefined : message?.error ?? "Message was not sent." };
}

export async function sendInvoiceById(invoiceId: string, policyVersion: number | null = null): Promise<{ ok: boolean; status?: string | null; reason?: string }> {
  const invoice = await db.customerInvoice.findUnique({ where: { id: invoiceId }, include: { lines: true, salesOrder: true, customer: true } });
  if (!invoice) return { ok: false, reason: "Invoice not found." };
  if (invoice.status === "VOID") return { ok: false, status: "BLOCKED", reason: "A void invoice cannot be sent." };
  const recipient = (invoice.salesOrder.customerEmail ?? "").trim();
  if (!recipient) return { ok: false, reason: "Invoice has no customer email." };
  const org = await db.organization.findUnique({ where: { id: invoice.organizationId }, select: { email: true, name: true } });
  const invoiceMailboxRole = mailboxRoleForApprovalType("CUSTOMER_INVOICE");
  const invoiceSender = (await mailboxAddressForRole(invoiceMailboxRole)) ?? (org?.email ?? "").trim();
  const pdf = await buildInvoicePdfBuffer(invoice.id);
  if (!pdf.ok) return { ok: false, reason: pdf.error };
  const stored = await storeDeterministicPdf({ kind: "invoice", number: invoice.invoiceNumber, version: 1, organizationId: invoice.organizationId, buffer: pdf.buffer });
  await db.customerInvoice.update({ where: { id: invoice.id }, data: { pdfPath: stored.storagePath } });
  const order = await db.salesOrder.findUnique({ where: { id: invoice.salesOrderId }, select: { enquiryId: true, quotation: { select: { enquiryId: true } } } });
  const scopedEnquiryId = order?.enquiryId ?? order?.quotation.enquiryId;
  if (!scopedEnquiryId) return { ok: false, reason: "Invoice is not linked to an enquiry." };
  const invoiceAttachmentHash = bufferHash(pdf.buffer);
  const invoiceHash = invoiceContentHash({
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
    attachmentHash: invoiceAttachmentHash,
  });
  const invoicePreflight = await assertCommercialSendAllowed({
    organizationId: invoice.organizationId,
    type: "CUSTOMER_INVOICE",
    entityId: invoice.id,
    currentHash: invoiceHash,
    currentRecipient: recipient,
    currentSender: invoiceSender,
    currentMailboxRole: invoiceMailboxRole,
  });
  if (!invoicePreflight.ok || (invoice.status === "AWAITING_APPROVAL" && !invoicePreflight.approvalId)) {
    return { ok: false, status: "BLOCKED", reason: invoicePreflight.reason ?? "Owner approval is required before sending." };
  }
  const operationKey = `customer-invoice:${invoice.id}`;
  const subject = `Invoice ${invoice.invoiceNumber} — ${org?.name ?? ""}`.trim();
  const body = [
    `Dear ${invoice.customer?.name ?? invoice.salesOrder.customerName},`,
    "",
    `Please find invoice ${invoice.invoiceNumber} attached.`,
    `Total: ${invoice.currency} ${Number(invoice.total).toFixed(2)}`,
    invoice.dueDate ? `Due date: ${invoice.dueDate.toISOString().slice(0, 10)}` : "",
    "",
    "Thank you,",
  ].filter((line) => line !== "").join("\n");
  await enqueueReviewedCommercialMessage({
    enquiryId: scopedEnquiryId,
    threadId: null,
    kind: "CUSTOMER_INVOICE",
    round: 1,
    operationKey,
    recipient,
    subject,
    body,
    policyVersion,
    attachmentStorage: [{ filename: `${invoice.invoiceNumber}.pdf`, contentType: "application/pdf", storagePath: stored.storagePath, sha256: bufferHash(pdf.buffer), sizeBytes: pdf.buffer.length }],
    decision: { relatedId: invoice.id, attachmentSha256: bufferHash(pdf.buffer), pdfPath: stored.storagePath, simulatedClock: sourcingNow().toISOString() },
    metadata: { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, pdfPath: stored.storagePath },
  }, { organizationId: invoice.organizationId, entityId: invoice.id, approvalId: invoicePreflight.approvalId, hash: invoiceHash, approvedSender: invoiceSender });
  await dispatchPendingForEnquiry(scopedEnquiryId,{exactCommercialOperationKey:operationKey});
  const message = await db.sourcingMessage.findUnique({ where: { organizationId_operationKey: { organizationId: invoice.organizationId, operationKey } } });
  if (message?.status === "CANCELLED") return { ok: false, status: message.status, reason: message.error ?? "Approval is not valid for the current document." };
  if (message?.status === "UNCERTAIN") return { ok: false, status: message.status, reason: "Provider outcome is uncertain and requires reconciliation." };
  return { ok: message?.status === "SENT", status: message?.status ?? null, reason: message?.status === "SENT" ? undefined : message?.error ?? "Message was not sent." };
}

export function approvalDebugJson(approvalId: string) {
  return db.approval.findUnique({ where: { id: approvalId }, select: { id: true, payloadJson: true, contentHash: true } }).then((row) => (row ? stringifyJson(row) : null));
}
