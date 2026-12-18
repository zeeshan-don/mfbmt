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
