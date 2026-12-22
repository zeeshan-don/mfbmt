import {createHash} from "node:crypto";
import {parse} from "csv-parse/sync";
import {db} from "../db";
import {assertAllowedUpload,keyBelongsToOrganization,readAttachment,storageDriver} from "../storage";
import {readOfficeOptionTable} from "../unattended/sourceOptionsOfficeTable";
import {readOptionMatrices} from "../unattended/sourceOptionsReplyRows";

export type DocumentRef={id:string;sha256:string;size:number;format:"CSV"|"TSV"|"PDF"|"XLSX"};
type Line={id:string;lineNo:number;description:string;quantity:number;unit:string;sourceKey:string|null};
export const isCover=(body:string)=>/^(?:(?:please|kindly)\s+)?(?:find (?:our |the )?(?:quotation|offer|quote) attached|(?:see|find) attached (?:our |the )?(?:quotation|quote|offer)|(?:our |the )?(?:quotation|quote|offer) (?:is )?attached)[.!\s]*$/i.test(body.trim());
// Only read an original attached to the matched supplier event. The model has no path or URL tool.
export async function verifiedOfferDocument(org:string,replyId:string,r:DocumentRef,lines:Line[]){
 if(storageDriver!=="local"||r.size<1||r.size>131072||!lines.length||lines.some(l=>!l.sourceKey))return null;
 const f=await db.attachment.findFirst({where:{id:r.id,organizationId:org,supplierReplyId:replyId,sha256:r.sha256,sizeBytes:r.size},select:{storagePath:true,filename:true}});
 if(!f||keyBelongsToOrganization(f.storagePath,org).ownership!=="owned")return null;
 try{
  const raw=await readAttachment(f.storagePath);
  if(raw.length!==r.size||createHash("sha256").update(raw).digest("hex")!==r.sha256)return null;
  const check=assertAllowedUpload(raw,f.filename);if(!check.ok||check.detection?.format!==r.format||check.detection.extensionMismatch)return null;
  let matrix:string[][],locators:Record<string,unknown>[]=[];
  if(r.format==="PDF"||r.format==="XLSX"){
   const native=await readOfficeOptionTable(raw,r.format);if(!native.ok)return null;
   matrix=native.matrix;locators=native.rows.map(x=>({tableId:x.tableId,sheet:x.sheet,page:x.page,row:x.row,address:x.cells.map(c=>c.address)}));
  }else {
   const text=new TextDecoder("utf-8",{fatal:true}).decode(raw);matrix=parse(text,{bom:true,delimiter:r.format==="CSV"?",":"\t",relax_column_count:false,skip_empty_lines:false,max_record_size:12000});
  }
  if(matrix.length<2||matrix.length>151||matrix[0].length<5||matrix[0].length>35||matrix.some(row=>row.length!==matrix[0].length||row.some(s=>typeof s!=="string"||s.length>500||/^[=+@]/.test(s.trim())||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s))))return null;
  const parsed=readOptionMatrices([matrix],lines.map(l=>({lineId:l.id,lineNo:l.lineNo,description:l.description,sourceLineKey:l.sourceKey!,requestedQuantity:l.quantity,requestUnit:l.unit})));
  const rows=parsed.rows.map(x=>({sourceLine:x.locator.row,lineId:x.lineId,lineNo:x.lineNo,description:x.description,quotedQty:x.quotedQty,unit:x.quotedUnit,unitPrice:x.unitPrice,currency:x.currency,available:x.availableQty,moq:x.moq,pack:x.packSize,lead:x.leadTime,validUntil:x.validUntil,freight:x.freight,terms:x.deliveryTerms,deviations:x.deviations,locator:locators[x.locator.row-2]??{table:1,row:x.locator.row},rowDigest:createHash("sha256").update(JSON.stringify([x.rawHeader,x.rawCells])).digest("hex")}));
  if(!rows.length)return null;
  return {ref:r,rows,sourceLineCount:matrix.length-1,unbound:parsed.unboundRows};
 }catch{return null;}
}
export type VerifiedOfferDocument=NonNullable<Awaited<ReturnType<typeof verifiedOfferDocument>>>;
