import type {Prisma} from "@prisma/client";

import {isDeepStrictEqual} from "node:util";
import {procurementUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import {procurementReadiness} from "../workflow/procurementReadiness";
import {attachmentRequestSubject} from "./defaultIntakePolicy";

import {isActiveV2Case} from "./activeCaseOwnership";

const XLSX="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Empty authored body is never a blanket exception. Prove a standalone current
 * authorized XLSX demand, actual original bytes and every saved exact physical
 * row, with complete ordered quantity/unit and a successful native binding
 * receipt. This grants no stock, pricing, recipient, approval or send authority. */
export async function verifiedAttachmentOnlyStockSource(tx:Prisma.TransactionClient,org:string,enquiryId:string,sourceId:string,version:string):Promise<boolean>{
 try{
  if(!await isActiveV2Case(tx,org,enquiryId))return false;
  const src=(await (await import("./responsesAgent")).caseRequestSource(tx,org,{enquiryId,jobId:"",workerId:"",attempt:0})).data;
  if(!src||src.sourceId!==sourceId||src.sourceVersion!==version||src.triage!=="DEMAND"||!src.allowCommercialData||!src.allowDocumentProcessing||src.body.trim()||src.hasQuotedHistory||!attachmentRequestSubject(src.subject)||src.attachments.length!==1)return false;
  const file=src.attachments[0];if(file.mediaType!==XLSX||file.bytes<1||file.bytes>131072)return false;
  const grant=await(await import("./caseOriginalEvidence")).authorizeCaseOriginalSelection(org,enquiryId,src,file,tx);
  if(!grant||grant.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"||!/\.xlsx$/i.test(grant.filename))return false;
  // Reuse the same existing scoped materializer as the native demand binder;
  // it independently downloads the exact authorized bytes, checks SHA/length,
  // decoded format and table scope (including its safe generic XLSX parser).
  const office=await(await import("./responsesDemandOffice")).approvedOfficeDemand(org,enquiryId,src,true,tx);
  if(!office||office.format!=="XLSX"||office.id!==file.id||office.sha256!==file.sha256||office.version!==version||office.mixed||!office.rows.length||office.rows.length>20)return false;
  const rows=office.rows;
  const [saved,receipts]=await Promise.all([
   tx.enquiryItem.findMany({where:{organizationId:org,enquiryId,retiredAt:null},orderBy:{lineNo:"asc"}}),
   tx.sourcingEvent.findMany({where:{organizationId:org,enquiryId,type:"PROC_AGENT_TOOL_RESULT"},select:{payloadJson:true},orderBy:{createdAt:"desc"},take:200}),
  ]);
  if(saved.length!==rows.length)return false;
  const proven=new Set<string>();
  for(const receipt of receipts){const v=parseJson<{sourceId?:string;sourceVersion?:string;tool?:string;code?:string;recordIds?:string[]}>(receipt.payloadJson,{});
   if(v.sourceId===sourceId&&v.sourceVersion===version&&v.tool==="save_extracted_demand"&&v.code==="DEMAND_ROWS_STORED"&&Array.isArray(v.recordIds))for(const id of v.recordIds)proven.add(id);}
  return rows.every((r,i)=>{
   const l=saved[i],unit=procurementUnit(r.cells[3]),quantity=Number(r.cells[2].replace(/,/g,""));
   if(!unit||!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(r.cells[2])||!Number.isFinite(quantity)||quantity<=0||!proven.has(l.id)||l.lineNo!==i+1||l.description!==r.cells[1]||l.rawText!==r.cells.join("\t")||l.quantity!==quantity||l.unit!==unit||l.specSource!=="EXTRACTED"||l.specConfirmedAt||l.reviewStatus!=="PENDING"||!procurementReadiness(l).canRequest||l.sourceKey!=="responses:"+sourceId+":d:"+file.id+":"+(i+1)||l.sourceRef!=="attachment:"+file.id+"#row="+r.locator.row)return false;
   const proof=parseJson<{engine?:string;sourceId?:string;sourceVersion?:string;sourceLine?:number;descriptionEvidence?:string;quantityText?:string;unitText?:string;level?:string;office?:{attachmentId?:string;sha256?:string;format?:string;locator?:unknown;rowDigest?:string}}>(l.extractedJson,{});
   return proof.engine==="RESPONSES"&&proof.level==="VERIFIED_OFFICE_CELLS"&&proof.sourceId===sourceId&&proof.sourceVersion===version&&proof.sourceLine===i+1&&proof.descriptionEvidence===r.cells[1]&&proof.quantityText===r.cells[2]&&proof.unitText===r.cells[3]&&proof.office?.attachmentId===file.id&&proof.office.sha256===file.sha256&&proof.office.format==="XLSX"&&proof.office.rowDigest===r.digest&&isDeepStrictEqual(proof.office.locator,r.locator);
  });
 }catch{return false}
}