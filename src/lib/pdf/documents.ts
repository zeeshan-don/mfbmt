import PDFDocument from "pdfkit";
import { db } from "../db";
import { sha256 } from "../crypto";
import { saveBuffer } from "../storage";

type OrgLike = {
  name: string;
  legalName?: string | null;
  taxRegistrationNumber?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  timezone?: string | null;
  taxLabel?: string | null;
};

function money(value: number | string, currency: string): string {
  const number = Number(value ?? 0);
  return `${currency} ${number.toLocaleString("en-AE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function renderPdf(input: {
  title: string;
  documentNumber: string;
  dateLabel: string;
  metaLines: string[];
  party: { label: string; name: string; lines: string[] };
  lines: Array<{ description: string; detail?: string | null; quantity: string; unit: string; unitPrice: string; lineTotal: string }>;
  currency: string;
  subtotal: number;
  supplierShipment?:number;
  taxLabel?: string | null;
  taxAmount: number;
  total: number;
  terms: string[];
  footer: string;
  fixedDate: Date;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margin: 48,
        bufferPages: true,
        info: {
          Title: input.title,
          Author: input.footer,
          Creator: "Argus",
          Producer: "Argus",
          CreationDate: input.fixedDate,
          ModDate: input.fixedDate,
        },
      });
      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
      const left = doc.page.margins.left;
      doc.fillColor("#1d4ed8").fontSize(9).font("Helvetica-Bold").text(input.footer);
      doc.moveDown(0.2);
      doc.fillColor("#0f172a").fontSize(16).font("Helvetica-Bold").text(input.footer);
      doc.moveDown(0.5);
      doc.fontSize(14).fillColor("#0f172a").text(input.title, { align: "right" });
      doc.fontSize(8.5).font("Helvetica").fillColor("#475569");
      doc.text(`No. ${input.documentNumber}`, { align: "right" });
      doc.text(input.dateLabel, { align: "right" });
      for (const meta of input.metaLines) doc.text(meta, { align: "right" });
      doc.moveDown(1);
      const partyTop = doc.y;
      doc.fontSize(8).fillColor("#475569").text(input.party.label, left, partyTop);
      doc.fontSize(10).font("Helvetica-Bold").fillColor("#0f172a").text(input.party.name, left, partyTop + 12);
      doc.font("Helvetica").fontSize(8.5).fillColor("#475569");
      input.party.lines.filter(Boolean).forEach((line, index) => doc.text(line, left, partyTop + 26 + index * 12));
      let y = partyTop + 26 + input.party.lines.filter(Boolean).length * 12 + 24;
      const descWidth = 245;
      const qtyWidth = 45;
      const unitWidth = 35;
      const priceWidth = 82;
      const amountWidth = pageWidth - descWidth - qtyWidth - unitWidth - priceWidth - 18;
      const cols = {
        item: left,
        qty: left + descWidth + 4,
        unit: left + descWidth + qtyWidth + 8,
        price: left + descWidth + qtyWidth + unitWidth + 14,
        total: left + descWidth + qtyWidth + unitWidth + priceWidth + 18,
      };
      doc.moveTo(left, y).lineTo(left + pageWidth, y).lineWidth(0.8).strokeColor("#cbd5e1").stroke();
      y += 8;
      doc.fontSize(7.5).font("Helvetica-Bold").fillColor("#475569");
      doc.text("DESCRIPTION", cols.item, y, { width: descWidth });
      doc.text("QTY", cols.qty, y, { width: qtyWidth, align: "right" });
      doc.text("UNIT", cols.unit, y, { width: unitWidth });
      doc.text("UNIT PRICE", cols.price, y, { width: priceWidth, align: "right" });
      doc.text("AMOUNT", cols.total, y, { width: amountWidth, align: "right" });
      y += 16;
      for (const line of input.lines) {
        if (y > doc.page.height - 160) {
          doc.addPage();
          y = doc.page.margins.top;
        }
        doc.moveTo(left, y).lineTo(left + pageWidth, y).lineWidth(0.4).strokeColor("#cbd5e1").stroke();
        y += 6;
        doc.fillColor("#0f172a").fontSize(8.5).font("Helvetica-Bold").text(line.description.slice(0, 120), cols.item, y, { width: descWidth });
        const itemHeight = doc.heightOfString(line.description.slice(0, 120), { width: descWidth });
        let detailHeight = 0;
        if (line.detail) {
          doc.font("Helvetica").fontSize(7.5).fillColor("#475569").text(line.detail.slice(0, 240), cols.item, y + itemHeight + 1, { width: descWidth });
          detailHeight = doc.heightOfString(line.detail.slice(0, 240), { width: descWidth });
        }
        doc.fillColor("#0f172a").fontSize(8.5).font("Helvetica");
        doc.text(line.quantity, cols.qty, y, { width: qtyWidth, align: "right" });
        doc.text(line.unit, cols.unit, y, { width: unitWidth });
        doc.text(line.unitPrice, cols.price, y, { width: priceWidth, align: "right" });
        doc.text(line.lineTotal, cols.total, y, { width: amountWidth, align: "right" });
        y += Math.max(22, itemHeight + detailHeight + 12);
      }
      doc.moveTo(left, y).lineTo(left + pageWidth, y).lineWidth(0.8).strokeColor("#cbd5e1").stroke();
      y += 12;
      const totalsX = left + pageWidth * 0.62;
      const totalsWidth = pageWidth * 0.38;
      doc.font("Helvetica").fontSize(9).fillColor("#475569");
      doc.text("Subtotal", totalsX, y, { width: totalsWidth * 0.5 });
      doc.text(money(input.subtotal, input.currency), totalsX, y, { width: totalsWidth, align: "right" });
      y += 14;
      if(input.supplierShipment!==undefined){doc.text("Supplier freight",totalsX,y,{width:totalsWidth*0.5});doc.text(money(input.supplierShipment,input.currency),totalsX,y,{width:totalsWidth,align:"right"});y+=14;}
      if (input.taxAmount > 0 || input.supplierShipment!==undefined) {
        doc.text(input.taxLabel || "Tax", totalsX, y, { width: totalsWidth * 0.5 });
        doc.text(money(input.taxAmount, input.currency), totalsX, y, { width: totalsWidth, align: "right" });
        y += 14;
      }
      doc.font("Helvetica-Bold").fontSize(11).fillColor("#0f172a");
      doc.text("Total", totalsX, y, { width: totalsWidth * 0.5 });
      doc.text(money(input.total, input.currency), totalsX, y, { width: totalsWidth, align: "right" });
      y += 28;
      if (input.terms.filter(Boolean).length > 0) {
        doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#475569").text("TERMS", left, y);
        y += 12;
        doc.font("Helvetica").fontSize(8.5).fillColor("#0f172a");
        for (const term of input.terms.filter(Boolean)) {
          doc.text(term, left, y, { width: pageWidth });
          y = doc.y + 2;
        }
      }
      const pages = doc.bufferedPageRange();
      for (let i = 0; i < pages.count; i += 1) {
        doc.switchToPage(i);
        doc.font("Helvetica").fontSize(7.5).fillColor("#475569").text(
          `${input.footer} · ${input.documentNumber} · Page ${i + 1} of ${pages.count}`,
          left,
          doc.page.height - 64,
          { width: pageWidth, align: "center", lineBreak: false },
        );
      }
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

export async function buildQuotationPdfBuffer(quotationId: string, client: import("@prisma/client").Prisma.TransactionClient = db): Promise<{ ok: true; buffer: Buffer; recipient: string } | { ok: false; error: string }> {
  const quotation = await client.customerQuotation.findUnique({
    where: { id: quotationId },
    include: { items: {orderBy:{id:"asc"}}, enquiry: true },
  });
  if (!quotation) return { ok: false, error: "Quotation not found." };
  const org = await client.organization.findUnique({ where: { id: quotation.organizationId } });
  if (!org) return { ok: false, error: "Organization not found." };
  const { generateQuotationPdf } = await import("./quote");
  const buffer = await generateQuotationPdf({
    org: {
      name: org.name,
      timezone: org.timezone,
      legalName: org.legalName,
      taxRegistrationNumber: org.taxRegistrationNumber,
      brandLabel: org.name,
      email: org.email,
      phone: org.phone,
      address: org.address,
      taxLabel: org.taxLabel,
      taxEnabled: org.taxEnabled,
    },
    quotation: {
      quoteNumber: quotation.quoteNumber,
      date: quotation.createdAt,
      validityDate: quotation.validityDate,
      customerName: quotation.customerName,
      customerPhone: quotation.customerPhone,
      customerEmail: quotation.customerEmail,
      currency: quotation.currency,
      subtotal: quotation.subtotal,
      taxAmount: quotation.taxAmount,
      total: quotation.total,
      terms: quotation.terms,
      paymentTerms: quotation.paymentTerms,
      deliveryTerms: quotation.deliveryTerms,
      deliveryAddress: quotation.deliveryAddress,
      notes: quotation.notes,
      items: quotation.items.map((item) => ({
        description: item.description,
        specs: item.specs,
        quantity: item.quantity,
        unit: item.unit,
        unitPrice: item.unitPrice ?? 0,
        lineTotal: item.lineTotal ?? 0,
        countryOfOrigin: item.countryOfOrigin,
        certification: item.certification,
        leadTimeDays: item.leadTimeDays,
        deliveryTerms: item.deliveryTerms,
        deliveryLocation: item.deliveryLocation,
        validityDate: item.validityDate,
        technicalNotes: item.technicalNotes,
      })),
    },
  });
  return { ok: true, buffer, recipient: (quotation.customerEmail ?? "").trim() };
}

export async function buildPurchaseOrderPdfBuffer(purchaseOrderId: string, client: import("@prisma/client").Prisma.TransactionClient = db): Promise<{ ok: true; buffer: Buffer; recipient: string } | { ok: false; error: string }> {
  const po = await client.purchaseOrder.findUnique({
    where: { id: purchaseOrderId },
    include: { lines: { orderBy: { lineNo: "asc" } }, supplier: true, salesOrder: true },
  });
  if (!po) return { ok: false, error: "Purchase order not found." };
  const shipment=await(await import("../procurement/partnerPurchase")).currentPurchaseShipment(client,po.organizationId,po);if(!shipment.ok)return {ok:false,error:shipment.error};
  const org = await client.organization.findUnique({ where: { id: po.organizationId } });
  if (!org) return { ok: false, error: "Organization not found." };
  const buffer = await renderPdf({
    title: "PURCHASE ORDER",
    documentNumber: po.poNumber,
    dateLabel: `Date: ${po.createdAt.toISOString().slice(0, 10)}`,
    metaLines: [
      po.expectedDeliveryDate ? `Required delivery: ${po.expectedDeliveryDate.toISOString().slice(0, 10)}` : "",
      `Currency: ${po.currency}`,
    ].filter(Boolean),
    party: {
      label: "SUPPLIER",
      name: po.supplier.name,
      lines: [po.deliveryLocation ? `Deliver to: ${po.deliveryLocation}` : "", po.paymentTerms ? `Payment: ${po.paymentTerms}` : ""],
    },
    lines: po.lines.map((line) => ({
      description: line.description,
      detail: line.specs,
      quantity: String(Number(line.quantity)),
      unit: line.unit,
      unitPrice: money(line.unitPrice.toString(), po.currency),
      lineTotal: money(line.lineTotal.toString(), po.currency),
    })),
    currency: po.currency,
    subtotal: Number(po.subtotal),
    ...(shipment.charge?{supplierShipment:Number(shipment.charge.amount)}:{}),
    taxLabel: org.taxLabel,
    taxAmount: Number(po.taxAmount),
    total: Number(po.total),
    terms: [
      po.paymentTerms ? `Payment terms: ${po.paymentTerms}` : "",
      po.deliveryTerms ? `Delivery terms: ${po.deliveryTerms}` : "",
      po.supplierNotes ? `Notes: ${po.supplierNotes}` : "",
    ],
    footer: org.name,
    fixedDate: po.createdAt,
  });
  return { ok: true, buffer, recipient: (po.supplier.email ?? "").trim() };
}

export async function buildInvoicePdfBuffer(invoiceId: string): Promise<{ ok: true; buffer: Buffer; recipient: string } | { ok: false; error: string }> {
  const invoice = await db.customerInvoice.findUnique({
    where: { id: invoiceId },
    include: { lines: true, salesOrder: true, customer: true },
  });
  if (!invoice) return { ok: false, error: "Invoice not found." };
  const org = await db.organization.findUnique({ where: { id: invoice.organizationId } });
  if (!org) return { ok: false, error: "Organization not found." };
  const recipient = (invoice.salesOrder.customerEmail ?? "").trim();
  const buffer = await renderPdf({
    title: "TAX INVOICE",
    documentNumber: invoice.invoiceNumber,
    dateLabel: `Invoice date: ${invoice.invoiceDate.toISOString().slice(0, 10)}`,
    metaLines: [invoice.dueDate ? `Due: ${invoice.dueDate.toISOString().slice(0, 10)}` : ""].filter(Boolean),
    party: {
      label: "BILL TO",
      name: invoice.salesOrder.customerName,
      lines: [recipient, invoice.customer?.taxNumber ? `TRN: ${invoice.customer.taxNumber}` : ""],
    },
    lines: invoice.lines.map((line) => ({
      description: line.description,
      detail: null,
      quantity: String(Number(line.quantity)),
      unit: line.unit,
      unitPrice: money(line.unitPrice.toString(), invoice.currency),
      lineTotal: money(line.lineTotal.toString(), invoice.currency),
    })),
    currency: invoice.currency,
    subtotal: Number(invoice.subtotal),
    taxLabel: invoice.taxLabel ?? org.taxLabel,
    taxAmount: Number(invoice.taxAmount),
    total: Number(invoice.total),
    terms: [invoice.notes ? `Notes: ${invoice.notes}` : "", "Please quote the invoice number with your payment."].filter(Boolean),
    footer: org.name,
    fixedDate: invoice.createdAt,
  });
  return { ok: true, buffer, recipient };
}

export async function storeDeterministicPdf(input: {
  kind: "quotation" | "purchase-order" | "invoice";
  number: string;
  version: number;
  organizationId: string;
  buffer: Buffer;
}): Promise<{ storagePath: string; sha256: string; sizeBytes: number }> {
  const safe = input.number.replace(/[^A-Za-z0-9._-]/g, "_");
  const path = `organizations/${input.organizationId}/${input.kind}/${safe}-v${input.version}.pdf`;
  return saveBuffer(input.buffer, path, "application/pdf");
}

export function bufferHash(buffer: Buffer): string {
  return sha256(buffer);
}
