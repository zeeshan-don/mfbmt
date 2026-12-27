import { NextResponse } from "next/server";
import { rawDb } from "@/lib/db-base";
import { getCurrentUser } from "@/lib/auth";
import { keyBelongsToOrganization, readAttachment, verifyDownloadToken } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Attachment download: authenticated staff or an HMAC-signed expiring link. */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const url = new URL(request.url);
  const token = url.searchParams.get("token");

  // An expiring signed token is a capability for exactly this attachment; an
  // authenticated user must belong to the attachment's organization.
  const attachment = await rawDb.attachment.findUnique({ where: { id } });
  if (!attachment) return NextResponse.json({ error: "Not found." }, { status: 404 });

  const user = await getCurrentUser();
  const tokenValid = token ? verifyDownloadToken(id, token) : false;
  if (!tokenValid && (!user || user.organizationId !== attachment.organizationId)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  let verifyNativeOriginalBytes=false;
  // Supplemental unmatched originals have narrower owner-only authority than
  // general tenant attachments. A signed URL cannot bypass current mailbox or
  // sender privacy revocation for this specific parked source.
  if(attachment.messageId){
    const source=await rawDb.message.findFirst({where:{organizationId:attachment.organizationId,id:attachment.messageId},select:{externalMessageId:true,rawMeta:true}});
    const meta=source?(await import("@/lib/json")).parseJson<{parkedProcurementReceipt?:{provider?:string;legacySingleMailboxV1?:unknown};parkedManualSource?:unknown;historicalBuyerOriginalV1?:unknown}>(source.rawMeta,{}):{};
    if(meta.parkedManualSource){
      if(!user||user.role!=="OWNER"||user.organizationId!==attachment.organizationId)return NextResponse.json({error:"Unauthorized."},{status:401});
      const {runWithTenant}=await import("@/lib/tenant"),{readParkedManualSources}=await import("@/lib/procurement/retainedManualSourceView");
      const [allowed]=await runWithTenant({organizationId:user.organizationId,source:"explicit"},()=>readParkedManualSources(user.organizationId,user.id,attachment.messageId!));
      if(!allowed?.attachments.some(a=>a.id===attachment.id))return NextResponse.json({error:"Not found."},{status:404});
    }
    if(meta.parkedProcurementReceipt?.legacySingleMailboxV1){
      if(!user||user.role!=="OWNER"||user.organizationId!==attachment.organizationId)return NextResponse.json({error:"Unauthorized."},{status:401});
      const {runWithTenant}=await import("@/lib/tenant"),{readLegacySingleMailboxSources}=await import("@/lib/email/legacySingleMailboxSource");
      const [allowed]=await runWithTenant({organizationId:user.organizationId,source:"explicit"},()=>readLegacySingleMailboxSources(user.organizationId,user.id,attachment.messageId!));
      if(!allowed?.attachments.some(a=>a.id===attachment.id))return NextResponse.json({error:"Not found."},{status:404});
    }
    if(meta.historicalBuyerOriginalV1){
      if(!user||user.role!=="OWNER"||user.organizationId!==attachment.organizationId)return NextResponse.json({error:"Unauthorized."},{status:401});
      const {runWithTenant}=await import("@/lib/tenant"),{readParkedBuyerSources}=await import("@/lib/procurement/historicalBuyerOriginal");
      const [allowed]=await runWithTenant({organizationId:user.organizationId,source:"explicit"},()=>readParkedBuyerSources(user.organizationId,user.id,attachment.messageId!));
      if(!allowed?.attachments.some(a=>a.id===attachment.id))return NextResponse.json({error:"Not found."},{status:404});
    }else if(meta.parkedProcurementReceipt&&!meta.parkedProcurementReceipt.legacySingleMailboxV1){
      if(!user||user.role!=="OWNER"||user.organizationId!==attachment.organizationId)return NextResponse.json({error:"Unauthorized."},{status:401});
      const reply=await rawDb.supplierEmailReply.findFirst({where:{organizationId:attachment.organizationId,externalMessageId:source!.externalMessageId,provider:meta.parkedProcurementReceipt.provider??"",matchingStatus:{in:["UNMATCHED","MATCHED"]}},select:{id:true,matchingStatus:true}});
      if(!reply)return NextResponse.json({error:"Not found."},{status:404});
      const {runWithTenant}=await import("@/lib/tenant");
      const allowed=await runWithTenant({organizationId:user.organizationId,source:"explicit"},async()=>reply.matchingStatus==="UNMATCHED"
        ?(await import("@/lib/procurement/retainedSupplierSourceView")).readRetainedUnmatchedSupplierSource(user.organizationId,user.id,reply.id)
        :(await import("@/lib/procurement/supplierCorrespondenceView")).readNativePreliminaryCorrespondence(user.organizationId,user.id,reply.id));
      if(!allowed?.attachments.some(a=>a.id===attachment.id))return NextResponse.json({error:"Not found."},{status:404});
      if(reply.matchingStatus==="MATCHED")verifyNativeOriginalBytes=true;
    }
  }

  // Defence in depth: a new tenant-scoped key must carry the record's own
  // organization prefix. Legacy keys have no tenant prefix, so their ownership
  // is established by the database row checked above.
  const keyOwnership = keyBelongsToOrganization(attachment.storagePath, attachment.organizationId);
  if (!keyOwnership.ok || (verifyNativeOriginalBytes && keyOwnership.ownership !== "owned")) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  try {
    const buffer = await readAttachment(attachment.storagePath);
    if(verifyNativeOriginalBytes&&(buffer.length!==attachment.sizeBytes||(await import("node:crypto")).createHash("sha256").update(buffer).digest("hex")!==attachment.sha256))return NextResponse.json({error:"Not found."},{status:404});
    const inline = attachment.mimeType.startsWith("image/") || attachment.mimeType === "application/pdf";
    return new NextResponse(new Uint8Array(buffer), {
      headers: {
        "Content-Type": attachment.mimeType,
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${attachment.filename.replace(/["\\\r\n]/g, "")}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; object-src 'none'",
        "Cache-Control": "private, max-age=60",
      },
    });
  } catch {
    return NextResponse.json({ error: "The file could not be read." }, { status: 500 });
  }
}
