import type {Prisma} from "@prisma/client";
import {isDeepStrictEqual} from "node:util";
import {procurementUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import {procurementReadiness} from "../workflow/procurementReadiness";
import {isActiveV2Case} from "./activeCaseOwnership";
import {exactStoredWorkbookQuantities} from "./workbookQuantityProof";
import {rfqLineDescription} from "../unattended/rfqSpecs";

const XLSX="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
type Tx=Prisma.TransactionClient;

/** Independent read-only proof of a single complete, unedited physical workbook
 * row. Neither a model's claimed cell values nor an RFQ snapshot by itself is
 * commercial evidence. Re-read the currently authorized original on freeze AND
 * at downstream revalidation. No authority to take an effect is conferred. */
export async function ordinaryWorkbookBuyerLine(tx:Tx,org:string,enquiryId:string,sourceId:string,version:string,itemId:string,frozenQuantity:number,unit:string){
 try{
  if(!await isActiveV2Case(tx,org,enquiryId))return null;
  const src=(await (await import("./responsesAgent")).caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0})).data;
  if(!src||src.sourceId!==sourceId||src.sourceVersion!==version||src.triage!=="DEMAND"||!src.allowCommercialData||!src.allowDocumentProcessing||src.hasQuotedHistory||src.attachments.length!==1)return null;
  const file=src.attachments[0];
  if(file.mediaType!==XLSX||file.bytes<1||file.bytes>131072||!await (await import("./caseOriginalEvidence")).authorizeCaseOriginalSelection(org,enquiryId,src,file,tx))return null;
  const office=await (await import("./responsesDemandOffice")).approvedOfficeDemand(org,enquiryId,src,true,tx);
  if(!office||office.format!=="XLSX"||office.id!==file.id||office.sha256!==file.sha256||office.version!==version||office.mixed||office.packetScoped||office.deterministicPacket||!office.rows.length)return null;
  const item=await tx.enquiryItem.findFirst({where:{organizationId:org,enquiryId,id:itemId,retiredAt:null}});
  if(!item||item.specSource!=="EXTRACTED"||item.specConfirmedAt||item.reviewStatus!=="PENDING")return null;
  const proof=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string;sourceLine?:number;descriptionEvidence?:string;quantityText?:string;unitText?:string;level?:string;office?:{attachmentId?:string;sha256?:string;format?:string;locator?:unknown;rowDigest?:string;sourceQuantityText?:string}}>(item.extractedJson,{});
  const ordinal=proof.sourceLine;
  if(typeof ordinal!=="number"||!Number.isSafeInteger(ordinal)||ordinal<1||ordinal>office.rows.length)return null;
  const row=office.rows[ordinal-1],quantity=Number(row.cells[2].replace(/,/g,""));
  if(row.quantityUnstated||!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(row.cells[2])||!Number.isFinite(quantity)||quantity<=0||quantity>Number.MAX_SAFE_INTEGER||quantity!==frozenQuantity||procurementUnit(row.cells[3])!==unit||item.unit!==unit||item.lineNo!==ordinal||item.description!==row.cells[1]||item.rawText!==row.cells.join("\t")||item.sourceKey!=="responses:"+sourceId+":d:"+file.id+":"+ordinal||item.sourceRef!=="attachment:"+file.id+"#row="+row.locator.row||!procurementReadiness({...item,quantity}).canRequest)return null;
  if(proof.engine!=="RESPONSES"||proof.level!=="VERIFIED_OFFICE_CELLS"||proof.sourceId!==sourceId||proof.sourceVersion!==version||proof.descriptionEvidence!==row.cells[1]||proof.quantityText!==row.cells[2]||proof.unitText!==row.cells[3]||proof.office?.attachmentId!==file.id||proof.office.sha256!==file.sha256||proof.office.format!=="XLSX"||proof.office.rowDigest!==row.digest||proof.office.sourceQuantityText!==row.sourceQuantityText||!isDeepStrictEqual(proof.office.locator,row.locator))return null;
  if(row.technical&&Object.entries(row.technical).some(([key,value])=>!isDeepStrictEqual(item[key as keyof typeof item],value)))return null;
  // Mirror only the deterministic original workbook binder's identity fields
  // and row-scoped technical extraction. No later model/owner-added attributes
  // can enter an ordinary firm-offer scope via RFQ presentation.
  const identity=(await import("./responsesDemand")).extractEvidencedLineIdentity(row.cells[1],row.cells.join("\t"));
  const technical={description:row.cells[1],brand:identity.brand??null,size:row.technical?.size??null,schedule:row.technical?.schedule??null,industrialSpecJson:row.technical?.industrialSpecJson??identity.industrialSpecJson??null,extractedJson:null};
  if(item.brand!==technical.brand||item.size!==technical.size||item.schedule!==technical.schedule||item.industrialSpecJson!==technical.industrialSpecJson||parseJson<{otherSpecs?:unknown}>(item.extractedJson,{}).otherSpecs!==undefined)return null;
  const rfqDescription=rfqLineDescription(technical);if(rfqDescription!==rfqLineDescription(item))return null;
  if((await exactStoredWorkbookQuantities(tx,org,enquiryId,[itemId])).get(itemId)!==quantity)return null;
  const receipts=await tx.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PROC_AGENT_TOOL_RESULT"},select:{payloadJson:true},orderBy:{createdAt:"desc"},take:200});
  if(!receipts.some(r=>{const v=parseJson<{sourceId?:string;sourceVersion?:string;tool?:string;code?:string;recordIds?:string[]}>(r.payloadJson,{});return v.sourceId===sourceId&&v.sourceVersion===version&&v.tool==="save_extracted_demand"&&["DEMAND_ROWS_STORED","SOURCE_ROWS_PARTIALLY_BOUND"].includes(v.code??"")&&Array.isArray(v.recordIds)&&v.recordIds.includes(itemId)}))return null;
  return {fileId:file.id,sha256:file.sha256,bytes:file.bytes,sourceLine:ordinal,locator:row.locator,rowDigest:row.digest,sourceQuantityText:row.sourceQuantityText??null,cells:row.cells,rfqDescription};
 }catch{return null}
}
