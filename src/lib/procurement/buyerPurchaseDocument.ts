import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {assertAllowedUpload,keyBelongsToOrganization,readAttachment} from "../storage";
import {extractExcel,extractPdf} from "../intake/documents-core";
const sha=(raw:string|Buffer)=>createHash("sha256").update(raw).digest("hex");
export type BuyerPurchaseDocument={id:string;filename:string;mimeType:string;bytes:number;sha256:string;textDigest:string;format:"PDF"|"XLSX"};
// Read only complete native document content. An OCR or partial/hidden document
// is never substituted for a verified purchase order. This adapter does not
// grant order authority: the buyer event still checks all commercial terms.
async function textOf(raw:Buffer,filename:string){
 const check=assertAllowedUpload(raw,filename);
 if(!check.ok||check.detection?.extensionMismatch||raw.length<1||raw.length>131072)return null;
 const fmt=check.detection?.format;
 if(fmt==="PDF"){
  const d=await extractPdf(raw,{nativeTextOnly:true,pageLimit:3});
  if(d.status!=="TEXT_OK"||d.unreadable||d.ocrUsed||d.encrypted||!d.pageCount||d.pageCount>3||!d.pages||d.pages.length!==d.pageCount||d.pages.some(p=>p.ocr)||d.metadata?.skippedPages||d.metadata?.textFailurePages||d.images?.length||d.imagePages?.length||d.text.length>24000)return null;
  return {format:"PDF" as const,text:d.pages.map(p=>p.text.trim()).join("\n").trim()};
 }
 if(fmt!=="XLSX")return null;
 const d=await extractExcel(raw);
 if(d.status!=="TEXT_OK"||d.unreadable||d.encrypted||d.ocrUsed||d.pageCount!==1||d.metadata?.skippedSheets||d.metadata?.skippedRows||d.metadata?.formulaCount||d.images?.length||(d.tables?.length??0)!==1)return null;
 const w=d.tables![0].workbook;if(!w||w.hidden||w.rows.length>300||w.rows.some((r,i)=>r.rowNumber!==i+1||r.hidden||Object.values(r.cells).some(c=>c.hidden||c.formula||c.mergedFrom)))return null;
 // Accept the exact two-cell declaration layout (label + value) or the
 // single-cell literal form. All nonempty cells remain in their row order.
 // No hidden, skipped or extra value may disappear from the proof.
 const lines:string[]=[];
 for(const row of w.rows){
  const cells=Object.entries(row.cells).sort(([a],[b])=>Number(a)-Number(b)).map(([,c])=>c.value).filter(v=>v!==null&&String(v).trim()).map(String);
  if(!cells.length)continue;
  if(cells.length>2||cells.some(c=>c.length>600||/[\r\n\x00-\x1f]/.test(c)))return null;
  if(cells.length===2){if(!/^[a-z][a-z ]{0,40}:?$/i.test(cells[0]))return null;lines.push(cells[0].replace(/:$/,"")+": "+cells[1]);}
  else lines.push(cells[0]);
 }
 const text=lines.join("\n").trim();return text&&text.length<=24000?{format:"XLSX" as const,text}:null;
}
export function buyerPurchaseCover(body:string){
 const v=body.trim().replace(/\s+/g," ");
 return !v||/^(?:(?:please|kindly)\s+)?(?:find|see)\s+(?:(?:our|the)\s+)?(?:purchase order|po)\s+attached[.!]?$/i.test(v)||/^(?:(?:please|kindly)\s+)?(?:find|see)\s+attached\s+(?:(?:our|the)\s+)?(?:purchase order|po)[.!]?$/i.test(v);
}
export async function captureBuyerPurchaseDocument(tx:Prisma.TransactionClient,org:string,reviewId:string,file:{filename:string;buffer:Buffer}):Promise<BuyerPurchaseDocument|null>{
 const digest=sha(file.buffer),a=await tx.attachment.findMany({where:{organizationId:org,acceptanceReviewId:reviewId,filename:file.filename,sha256:digest,sizeBytes:file.buffer.length},take:2});
 if(a.length!==1||keyBelongsToOrganization(a[0].storagePath,org).ownership!=="owned")return null;
 const raw=await readAttachment(a[0].storagePath).catch(()=>null);if(!raw||!raw.equals(file.buffer))return null;
 const parsed=await textOf(raw,a[0].filename).catch(()=>null);if(!parsed?.text)return null;
 return {id:a[0].id,filename:a[0].filename,mimeType:a[0].mimeType,bytes:raw.length,sha256:digest,textDigest:sha(parsed.text),format:parsed.format};
}
export async function readCurrentBuyerPurchaseDocument(tx:Prisma.TransactionClient,org:string,reviewId:string,doc:BuyerPurchaseDocument){
 if(!doc||!Number.isInteger(doc.bytes)||doc.bytes<1||doc.bytes>131072||!/^[a-f0-9]{64}$/.test(doc.sha256)||!/^[a-f0-9]{64}$/.test(doc.textDigest))return null;
 const a=await tx.attachment.findFirst({where:{organizationId:org,id:doc.id,acceptanceReviewId:reviewId,filename:doc.filename,mimeType:doc.mimeType,sizeBytes:doc.bytes,sha256:doc.sha256}});
 if(!a||keyBelongsToOrganization(a.storagePath,org).ownership!=="owned")return null;
 const raw=await readAttachment(a.storagePath).catch(()=>null);if(!raw||raw.length!==doc.bytes||sha(raw)!==doc.sha256)return null;
 const parsed=await textOf(raw,a.filename).catch(()=>null);
 return parsed?.format===doc.format&&sha(parsed.text)===doc.textDigest?{text:parsed.text,attachment:{id:a.id,filename:a.filename,mimeType:a.mimeType,sizeBytes:a.sizeBytes,sha256:a.sha256,storagePath:a.storagePath}}:null;
}
