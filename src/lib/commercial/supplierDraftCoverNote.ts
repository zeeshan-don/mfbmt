import {db} from "../db";
import {currentTenant} from "../tenant";
import {nativeApprovalBlock} from "../procurement/nativeApprovalGate";
import {partnerPurchaseBlock,currentPurchaseShipment} from "../procurement/partnerPurchase";
import {lockCommercialEnquiry} from "./enquiryLock";
import {purchaseOrderContentHash} from "./approvalBinding";
import {buildPurchaseOrderPdfBuffer,bufferHash} from "../pdf/documents";
import {bindPurchaseOrderApproval} from "./sendFlow";

export const supplierCoverNote="Administrative cover note (no change to order terms): Thank you for your assistance.";
export const supplierAcknowledgementNote="Administrative cover note (no change to order terms): Please acknowledge receipt of this purchase order.";
export const hasSupplierCoverNote=(notes:string|null)=>[supplierCoverNote,supplierAcknowledgementNote].some(note=>notes?.includes(note));
class CoverNoteError extends Error {}
const refuse=(reason:string):never=>{throw new CoverNoteError(reason)};
export async function addSupplierDraftCoverNote(input:{organizationId:string;actorId:string;approvalId:string;contentHash:string;note:string}):Promise<{ok:true;approvalId:string}|{ok:false;error:string}>{
 const caller=await currentTenant();
 const note=input.note==="THANK_YOU"?supplierCoverNote:input.note==="ACKNOWLEDGE"?supplierAcknowledgementNote:null;
 if(!caller||caller.organizationId!==input.organizationId||(!(caller.source==="test"&&process.env.NODE_ENV==="test")&&(caller.source!=="session"||caller.userId!==input.actorId))||!note||!/^[a-f0-9]{64}$/.test(input.contentHash))return {ok:false,error:"Choose the supported administrative note on the current draft."};
 const org=input.organizationId;
 try{return await db.$transaction(async tx=>{
  const initial=await tx.approval.findFirst({where:{organizationId:org,id:input.approvalId,type:"SUPPLIER_PO",status:"PENDING",contentHash:input.contentHash,invalidatedAt:null}});
  if(!initial?.enquiryId)return refuse("The purchase approval is no longer current.");
  await lockCommercialEnquiry(tx,initial.enquiryId);
  const gate=await nativeApprovalBlock(tx,{organizationId:org,type:"SUPPLIER_PO",entityId:initial.entityId,approvalId:initial.id,actorId:input.actorId,stage:"APPROVE"});
  if(gate)return refuse(gate);
  const po=await tx.purchaseOrder.findFirst({where:{organizationId:org,id:initial.entityId,status:"AWAITING_APPROVAL",sentAt:null,approvedAt:null},include:{lines:{orderBy:{lineNo:"asc"}},supplier:true,salesOrder:true}});
  if(!po||!initial.boundSender||!initial.boundRecipient||initial.documentVersion!==`v${po.version}`)return refuse("The draft changed.");
  if(hasSupplierCoverNote(po.supplierNotes))return refuse("This note is already present.");
  if(await tx.outboundMessage.findFirst({where:{organizationId:org,OR:[{operationKey:{startsWith:`supplier-po:${po.id}`}},{relatedId:po.id},{metadataJson:{contains:po.id}}]},select:{id:true}})||await tx.sourcingMessage.findFirst({where:{organizationId:org,operationKey:{startsWith:`supplier-po:${po.id}`}},select:{id:true}}))return refuse("An outbound record already exists for this purchase.");
  const block=await partnerPurchaseBlock(tx,org,initial.enquiryId,po.id);if(block)return refuse(block);
  const shipment=await currentPurchaseShipment(tx,org,po);if(!shipment.ok)return refuse(shipment.error);
  const oldPdf=await buildPurchaseOrderPdfBuffer(po.id,tx);if(!oldPdf.ok)return refuse(oldPdf.error);
  const oldHash=purchaseOrderContentHash({po,recipient:initial.boundRecipient,sender:initial.boundSender,mailboxRole:"PROCUREMENT",attachmentHash:bufferHash(oldPdf.buffer),shipmentAuthorityDigest:shipment.authorityDigest});
  if(oldHash!==input.contentHash)return refuse("The original approval no longer matches this purchase.");
  const notes=[po.supplierNotes,note].filter(Boolean).join("\n");
  const invalidated=await tx.approval.updateMany({where:{organizationId:org,id:initial.id,status:"PENDING",invalidatedAt:null,contentHash:input.contentHash},data:{status:"INVALIDATED",invalidatedAt:new Date(),invalidatedReason:"Administrative cover note added by owner; review the new draft."}});
  if(invalidated.count!==1)return refuse("The original approval changed.");
  const revised=await tx.purchaseOrder.updateMany({where:{organizationId:org,id:po.id,version:po.version,status:"AWAITING_APPROVAL",sentAt:null,approvedAt:null,supplierNotes:po.supplierNotes},data:{version:{increment:1},supplierNotes:notes,pdfPath:null}});
  if(revised.count!==1)return refuse("The purchase draft changed.");
  if(shipment.authoritySnapshot){const snapshot={...shipment.authoritySnapshot,version:po.version+1,supplierNotes:notes};await tx.purchaseOrderVersion.create({data:{organizationId:org,purchaseOrderId:po.id,version:po.version+1,status:po.status,source:"NATIVE_SHIPMENT_AUTHORITY",reason:"Administrative cover note only; previous exact charge and facts retained",snapshotJson:JSON.stringify(snapshot),changeSummaryJson:JSON.stringify({supplierNotes:{before:po.supplierNotes,after:notes}})}});}
  const rebound=await bindPurchaseOrderApproval(po.id,{client:tx,sender:initial.boundSender});
  if(!rebound.ok||!rebound.approvalId||rebound.approvalId===initial.id)return refuse(rebound.error??"Could not bind the new approval.");
  const fresh=await tx.approval.findFirst({where:{organizationId:org,id:rebound.approvalId,status:"PENDING",documentVersion:`v${po.version+1}`,boundRecipient:initial.boundRecipient,boundSender:initial.boundSender,invalidatedAt:null}});
  if(!fresh?.contentHash||fresh.contentHash===oldHash)return refuse("The new approval could not be verified.");
  const freshGate=await nativeApprovalBlock(tx,{organizationId:org,type:"SUPPLIER_PO",entityId:po.id,approvalId:fresh.id,actorId:input.actorId,stage:"APPROVE"});if(freshGate)return refuse(freshGate);
  await tx.auditLog.create({data:{organizationId:org,actorId:input.actorId,actorLabel:"Owner",action:"purchase_order.administrative_cover_note",entityType:"PurchaseOrder",entityId:po.id,metaJson:JSON.stringify({oldApprovalId:initial.id,newApprovalId:fresh.id,oldHash,newHash:fresh.contentHash,version:po.version+1,note:input.note})}});
  return {ok:true as const,approvalId:fresh.id};
 },{timeout:30000,isolationLevel:"Serializable"});}catch(e){if(e instanceof CoverNoteError)return {ok:false,error:e.message};throw e;}
}
