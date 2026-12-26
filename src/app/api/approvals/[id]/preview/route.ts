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
  if(approval.type==="CUSTOMER_QUOTATION"&&approval.documentVersion){
    const preview=await db.$transaction(async tx=>{
      const current=await tx.approval.findFirst({where:{organizationId:user.organizationId,id:approval.id,invalidatedAt:null,status:{in:["PENDING","APPROVED"]}}});
      const q=await tx.customerQuotation.findFirst({where:{organizationId:user.organizationId,id:approval.entityId,enquiryId:approval.enquiryId??""},include:{items:{orderBy:{id:"asc"}}}});
      if(!current?.contentHash||!current.boundRecipient||!current.boundSender||current.boundMailboxRole!=="SALES"||!q||current.documentVersion!==("v"+q.version)||q.customerEmail?.trim().toLowerCase()!==current.boundRecipient.trim().toLowerCase())return null;
      const pdf=await buildQuotationPdfBuffer(q.id,tx);if(!pdf.ok)return null;
      const {quotationContentHash}=await import("@/lib/commercial/approvalBinding"),{bufferHash}=await import("@/lib/pdf/documents");
      if(quotationContentHash({quotation:q,recipient:current.boundRecipient,sender:current.boundSender,mailboxRole:current.boundMailboxRole,attachmentHash:bufferHash(pdf.buffer)})!==current.contentHash)return null;
      const {correlationReference,correlationTokenFor}=await import("@/lib/orders/tokens"),reference=correlationReference("QTN",q.correlationToken??correlationTokenFor("QTN",q.id));
      const body=["Dear "+q.customerName+",","Please find our quotation "+q.quoteNumber+" attached.","Total: "+q.currency+" "+Number(q.total).toFixed(2),"Reference: "+reference,q.notes?"\n"+q.notes:"","Thank you,"].filter(Boolean).join("\n");
      return {text:"To: "+current.boundRecipient+"\nFrom: "+current.boundSender+"\n\n"+body,buffer:pdf.buffer};
    },{isolationLevel:"RepeatableRead",timeout:30000});
    if(!preview)return NextResponse.json({error:"This quotation changed or was superseded. Open the current approval."},{status:409});
    if(url.searchParams.get("format")==="email")return new NextResponse(preview.text,{status:200,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"private, no-store"}});
    return new NextResponse(new Uint8Array(preview.buffer),{status:200,headers:{"content-type":"application/pdf","content-disposition":"inline; filename=\"approval-preview.pdf\"","cache-control":"private, no-store"}});
  }
  if(approval.type==="SUPPLIER_PO"&&approval.documentVersion){
    const preview=await db.$transaction(async tx=>{
      const current=await tx.approval.findFirst({where:{organizationId:user.organizationId,id:approval.id,invalidatedAt:null}});
      const po=await tx.purchaseOrder.findFirst({where:{organizationId:user.organizationId,id:approval.entityId},include:{lines:{orderBy:{lineNo:"asc"}},supplier:true,salesOrder:true}});
      if(!current?.contentHash||!current.boundRecipient||!current.boundSender||current.boundMailboxRole!=="PROCUREMENT"||!po||current.documentVersion!==`v${po.version}`||po.supplier.email?.trim().toLowerCase()!==current.boundRecipient.trim().toLowerCase())return null;
      const shipment=await(await import("@/lib/procurement/partnerPurchase")).currentPurchaseShipment(tx,po.organizationId,po);
      const pdf=await buildPurchaseOrderPdfBuffer(po.id,tx);if(!shipment.ok||!pdf.ok)return null;
      const {purchaseOrderContentHash}=await import("@/lib/commercial/approvalBinding"),{bufferHash}=await import("@/lib/pdf/documents");
      if(purchaseOrderContentHash({po,recipient:current.boundRecipient,sender:current.boundSender,mailboxRole:current.boundMailboxRole,attachmentHash:bufferHash(pdf.buffer),shipmentAuthorityDigest:shipment.authorityDigest})!==current.contentHash)return null;
      const org=await tx.organization.findUnique({where:{id:po.organizationId},select:{name:true}}),{purchaseOrderBody}=await import("@/lib/orders/purchaseOrders"),{correlationReference,correlationTokenFor}=await import("@/lib/orders/tokens");
      const text=purchaseOrderBody({organizationName:org?.name??"Procurement",poNumber:po.poNumber,supplierName:po.supplier.name,salesOrderNumber:po.salesOrder.orderNumber,currency:po.currency,deliveryLocation:po.deliveryLocation,expectedDeliveryDate:po.expectedDeliveryDate,paymentTerms:po.paymentTerms,lines:po.lines.map(l=>({description:l.description,specs:l.specs,quantity:Number(l.quantity),unit:l.unit,unitPrice:Number(l.unitPrice),lineTotal:Number(l.lineTotal)})),subtotal:Number(po.subtotal),...(shipment.charge?{shipmentCharge:Number(shipment.charge.amount)}:{}),taxAmount:Number(po.taxAmount),total:Number(po.total),supplierNotes:po.supplierNotes,reference:correlationReference("PO",po.correlationToken??correlationTokenFor("PO",po.id))});
      return {text:`To: ${current.boundRecipient}\nFrom: ${current.boundSender}\n\n${text}`,buffer:pdf.buffer};
    },{isolationLevel:"RepeatableRead",timeout:30000});
    if(!preview)return NextResponse.json({error:"This purchase draft changed or was superseded. Open the current approval."},{status:409});
    if(url.searchParams.get("format")==="email")return new NextResponse(preview.text,{status:200,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"private, no-store"}});
    return new NextResponse(new Uint8Array(preview.buffer),{status:200,headers:{"content-type":"application/pdf","content-disposition":"inline; filename=\"approval-preview.pdf\"","cache-control":"private, no-store"}});
  }
  if (url.searchParams.get("format") === "email") {
    const payload = parseJson<Record<string, unknown>>(approval.payloadJson, {});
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
