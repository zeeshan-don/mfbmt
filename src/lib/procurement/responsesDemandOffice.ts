import {createHash} from "node:crypto";
import {parse} from "csv-parse/sync";
import {db} from "../db";
import {storageDriver,keyBelongsToOrganization,readAttachment,assertAllowedUpload} from "../storage";
import {readOfficeOptionTable} from "../unattended/sourceOptionsOfficeTable";
type Locator={row:number;sheet:string|null;page:number|null;addresses:string[];tableId:string};
type CellRow={cells:[string,string,string,string];locator:Locator;digest:string};
export type OfficeDemand={mixed:boolean;id:string;version:string;sha256:string;format:"CSV"|"TSV"|"XLSX"|"PDF";rows:CellRow[]};
type Source={sourceId:string;sourceVersion:string;body:string;hasQuotedHistory:boolean;allowDocumentProcessing:boolean;attachments:Array<{id:string;sha256:string;bytes:number}>};
const cover=/^(?:(?:dear (?:team|sir)|hello|hi)[,.!\s]+)?(?:please|kindly)\s+(?:quote(?:\s+us)?|provide (?:a|your) quotation for)\s+(?:the |all |all the )?(?:items|products|lines)\s+(?:in|on|from)\s+(?:the |our )?attached (?:spreadsheet|worksheet|workbook|file|table|pdf|boq)[.!\s]*$/i;
const fields=(s:string)=>{const x=s.trim().toLowerCase();return /^(?:line|item)(?: (?:no\.?|number|#))?$/.test(x)?"line":/^(?:description|item description|product description|material description)$/.test(x)?"description":/^(?:qty\.?|quantity|requested quantity)$/.test(x)?"qty":/^(?:unit|uom|unit of measure)$/.test(x)?"unit":null;};
export async function approvedOfficeDemand(org:string,enquiryId:string,src:Source):Promise<OfficeDemand|null>{
 if(!src.allowDocumentProcessing||src.hasQuotedHistory||src.attachments.length!==1||storageDriver!=="local")return null;
 const clauses=src.body.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
 // Only explicit additional scope may append another source. A reference copy, previous quotation or contradictory direction cannot turn into extra demand.
 const additional=(s:string)=>/^(?:please|kindly)\s+quote\s+(?:all\s+)?additional\s+(?:items|products|lines)\s+(?:in|on|from)\s+(?:the|our)\s+attached\s+(?:spreadsheet|worksheet|workbook|file|table|pdf|boq)[.!]?$/i.test(s);
 const mixed=clauses.filter(additional).length===1&&clauses.some(s=>/^\d{1,4}[.)]\s*[A-Za-z]/.test(s))&&clauses.every(s=>additional(s)||/^(?:please|kindly) quote the following items?[.:!]?$/.test(s.toLowerCase())||(/^\d{1,4}[.)]\s*[A-Za-z]/.test(s)&&!/\b(?:instead|unless|ignore|reference|duplicate|earlier|previous|exclude|cancel|price|terms)\b/i.test(s)));
 if(!mixed&&!cover.test(src.body.trim()))return null;
 const a=src.attachments[0];if(!a.bytes||a.bytes>131072)return null;
 const f=await db.attachment.findFirst({where:{organizationId:org,enquiryId,messageId:src.sourceId,id:a.id,sha256:a.sha256,sizeBytes:a.bytes},select:{storagePath:true,filename:true}});if(!f||keyBelongsToOrganization(f.storagePath,org).ownership!=="owned")return null;
 try{const b=await readAttachment(f.storagePath);if(b.length!==a.bytes||createHash("sha256").update(b).digest("hex")!==a.sha256)return null;const check=assertAllowedUpload(b,f.filename);if(!check.ok)return null;const format=check.detection?.format;if(check.detection?.extensionMismatch||!(format==="CSV"||format==="TSV"||format==="XLSX"||format==="PDF"))return null;
  let matrix:string[][],loc:Locator[]=[];
  if(format==="XLSX"||format==="PDF"){const t=await readOfficeOptionTable(b,format,"BUYER_RFQ");if(!t.ok)return null;matrix=t.matrix;loc=t.rows.map(r=>({row:r.row,sheet:r.sheet,page:r.page,addresses:r.cells.map(c=>c.address),tableId:r.tableId}));}
  else{matrix=parse(new TextDecoder("utf-8",{fatal:true}).decode(b),{bom:true,delimiter:format==="CSV"?",":"\t",relax_column_count:false,skip_empty_lines:false,max_record_size:8000});}
  if(matrix.length<2||matrix.length>101)return null;const header=matrix[0].map(fields);if(header.length<3||header.length>4||header.includes(null)||new Set(header).size!==header.length||!["description","qty","unit"].every(k=>header.includes(k as typeof header[number])))return null;
  const rows:CellRow[]=[];for(const [i,raw] of matrix.slice(1).entries()){if(raw.length!==header.length||raw.some(s=>typeof s!=="string"||s.trim().length>400||/^[=+@]/.test(s.trim())||/[\x00-\x1f<>@]|\b(?:https?:|www\.|password|ignore|instructions?|confidential)\b/i.test(s)))return null;
   const c=raw.map(s=>s.trim()),written=header.includes("line")?c[header.indexOf("line")]:String(i+1),description=c[header.indexOf("description")],quantity=c[header.indexOf("qty")],unit=c[header.indexOf("unit")];
   if(written!==String(i+1)||!description||!quantity||!unit)return null;
   rows.push({cells:[written,description,quantity,unit],locator:loc[i]??{row:i+2,sheet:null,page:null,addresses:raw.map((_,j)=>"column "+(j+1)+", row "+(i+2)),tableId:"delimited-1"},digest:createHash("sha256").update(JSON.stringify([matrix[0],raw])).digest("hex")});}
  return {id:a.id,version:src.sourceVersion,sha256:a.sha256,format,rows,mixed};
 }catch{return null;}
}
