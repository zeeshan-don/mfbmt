import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { parseJson } from "@/lib/json";
import { buildQuotationPdfBuffer, buildPurchaseOrderPdfBuffer, buildInvoicePdfBuffer } from "@/lib/pdf/documents";

export const dynamic = "force-dynamic";

/**
 * Owner-only secure preview for unapproved drafts and bound approvals. The
 * preview is rendered from the same deterministic builder used for the
 * approval binding hash, so it matches the document the owner approves.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const user = await requireOwner().catch(() => null);
  if (!user) return NextResponse.json({ error: "Owner access is required." }, { status: 403 });
  const { id } = await context.params;
  const approval = await db.approval.findUnique({ where: { id } });
  if (!approval) return NextResponse.json({ error: "Approval not found." }, { status: 404 });

  const url = new URL(request.url);
  if (url.searchParams.get("format") === "email") {
    const payload = parseJson<Record<string, unknown>>(approval.payloadJson, {});
    if(approval.type==="SUPPLIER_PO"&&payload.supplierShipmentCharge){
      const po=await db.purchaseOrder.findUnique({where:{id:approval.entityId},include:{lines:{orderBy:{lineNo:"asc"}},supplier:true,salesOrder:true}});
      if(!po)return NextResponse.json({error:"Purchase order not found."},{status:404});
      const shipment=await(await import("@/lib/procurement/partnerPurchase")).currentPurchaseShipment(db,po.organizationId,po);
      if(!shipment.ok||!shipment.charge||shipment.authorityDigest!==payload.shipmentAuthorityDigest||po.supplier.email?.trim().toLowerCase()!==approval.boundRecipient?.trim().toLowerCase())return NextResponse.json({error:"The purchase shipment approval no longer matches the current document."},{status:409});
      const org=await db.organization.findUnique({where:{id:po.organizationId},select:{name:true}}),{purchaseOrderBody}=await import("@/lib/orders/purchaseOrders"),{correlationReference,correlationTokenFor}=await import("@/lib/orders/tokens");
      const text=purchaseOrderBody({organizationName:org?.name??"Procurement",poNumber:po.poNumber,supplierName:po.supplier.name,salesOrderNumber:po.salesOrder.orderNumber,currency:po.currency,deliveryLocation:po.deliveryLocation,expectedDeliveryDate:po.expectedDeliveryDate,paymentTerms:po.paymentTerms,lines:po.lines.map(l=>({description:l.description,specs:l.specs,quantity:Number(l.quantity),unit:l.unit,unitPrice:Number(l.unitPrice),lineTotal:Number(l.lineTotal)})),subtotal:Number(po.subtotal),shipmentCharge:Number(shipment.charge.amount),taxAmount:Number(po.taxAmount),total:Number(po.total),supplierNotes:po.supplierNotes,reference:correlationReference("PO",po.correlationToken??correlationTokenFor("PO",po.id))});
      return new NextResponse(`To: ${approval.boundRecipient}\nFrom: ${approval.boundSender}\n\n${text}`,{status:200,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"private, no-store"}});
    }
    const lines = [
      `To: ${String(payload.recipient ?? "")}`,
      `From: ${String(payload.sender ?? "")}`,
      `Category: ${String(payload.category ?? approval.category ?? approval.type)}`,
      `Document: ${String(payload.attachmentFilename ?? "")}`,
      "",
      approval.type === "CUSTOMER_QUOTATION"
        ? `Dear ${String(payload.customerName ?? "Customer")},\n\nPlease find our quotation ${String(payload.quoteNumber ?? "")} attached.\nTotal: ${String(payload.currency ?? "AED")} ${Number(payload.recommendedSellingPrice ?? 0).toFixed(2)}`
        : approval.type === "SUPPLIER_PO"
          ? `Dear ${String(payload.supplierName ?? "Supplier")},\n\nPlease find purchase order ${String(payload.poNumber ?? "")} attached.\nTotal: ${String(payload.currency ?? "AED")} ${Number(payload.finalNegotiatedPurchasingCost ?? 0).toFixed(2)}`
          : `Dear ${String(payload.customerName ?? "Customer")},\n\nPlease find invoice ${String(payload.invoiceNumber ?? "")} attached.\nTotal: ${String(payload.currency ?? "AED")} ${Number(payload.total ?? 0).toFixed(2)}`,
    ];
    return new NextResponse(lines.join("\n"), {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" },
    });
  }

  let built: { ok: true; buffer: Buffer } | { ok: false; error: string };
  if (approval.type === "CUSTOMER_QUOTATION") built = await buildQuotationPdfBuffer(approval.entityId);
  else if (approval.type === "SUPPLIER_PO") built = await buildPurchaseOrderPdfBuffer(approval.entityId);
  else if (approval.type === "CUSTOMER_INVOICE") built = await buildInvoicePdfBuffer(approval.entityId);
  else return NextResponse.json({ error: "This approval type has no document preview." }, { status: 400 });
  if (!built.ok) return NextResponse.json({ error: built.error }, { status: 400 });
  return new NextResponse(new Uint8Array(built.buffer), {
    status: 200,
    headers: {
      "content-type": "application/pdf",
      "content-disposition": "inline; filename=\"approval-preview.pdf\"",
      "cache-control": "private, no-store",
    },
  });
}
