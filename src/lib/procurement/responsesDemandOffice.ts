import {createHash} from "node:crypto";
import {authoredPacketScope} from "../intake/authoredPacketScope";
import {attachmentRequestSubject} from "./defaultIntakePolicy";
import {boundedMsgDemand,isSoleMsgRequest} from "./boundedMsgDemand";
import {boundedBuyerWorkbook} from "./buyerWorkbookCells";
import {parse} from "csv-parse/sync";
import {db} from "../db";
import {storageDriver,keyBelongsToOrganization,readAttachment,assertAllowedUpload} from "../storage";
import {scopeRetainedCustomerEmail,type StoredHtmlReplyScope} from "../email/inboundBody";
import {authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {parseJson} from "../json";
import {parseEmailAddress} from "../intake/identity";
import {readOfficeOptionTable} from "../unattended/sourceOptionsOfficeTable";
import {buyerOfficeCover as cover,buyerDemandHeaderRole as fields,standaloneBuyerOfficeCover,soleBuyerWorkbookCover,isolatedBuyerPdfHeadingPermitted,standaloneBuyerOriginalFilenameAllowed} from "./buyerOfficeRequestScope";
type Locator={row:number;sheet:string|null;page:number|null;addresses:string[];tableId:string};
type CellRow={cells:[string,string,string,string];locator:Locator;digest:string;sourceQuantityText?:string;quantityUnstated?:boolean;technical?:import("./workbookTechnicalFields").WorkbookTechnicalFields;packetItem?:import("../intake/procurementPacket").PacketItem};
export type OfficeDemand={mixed:boolean;packetScoped?:boolean;deterministicPacket?:boolean;packetContext?:import("../ai/extract").ExtractionOutput["extraction"];referenceDigest?:string;id:string;version:string;sha256:string;format:"CSV"|"TSV"|"XLSX"|"PDF"|"MSG";rows:CellRow[]};
type Source={sourceId:string;sourceVersion:string;body:string;subject?:string;hasQuotedHistory:boolean;allowDocumentProcessing:boolean;allowImageProcessing?:boolean;attachments:Array<{id:string;sha256:string;bytes:number;mediaType:string}>};
// A forward does not turn quoted demand into current demand. Its authored clause must
// expressly isolate the sole *new* file. The native source, mailbox and grant are
// independently revalidated; a repeated digest or historical attachment reference
// makes the association ambiguous. Never treat model-selected filenames as proof.
const freshCover=/^(?:(?:good morning|good afternoon|good evening|hello|hi|dear team)[,.!]?\s*\r?\n+\s*)?(?:please|kindly)\s+(?:quote(?:\s+us)?|provide (?:a|your) quotation for)\s+only\s+(?:the |our )?attached\s+new\s+(?:schedule|spreadsheet|worksheet|workbook|table|pdf|boq)[.!]?$/i;
async function verifiedForwardOffice(org:string,enquiryId:string,src:Source,a:Source["attachments"][number],filename:string){
 if(!freshCover.test(src.body.trim())||!/\.(?:xlsx|csv|tsv|pdf)$/i.test(filename)||/\b(?:reference|old|previous|sample|quotation|quote|offer|invoice|price)\b/i.test(filename))return false;
 const auth=await authorizeCaseOriginalSelection(org,enquiryId,{...src,allowImageProcessing:src.allowImageProcessing===true},a);
 if(!auth||auth.filename!==filename)return false;
 const current=await db.message.findFirst({where:{organizationId:org,id:src.sourceId,enquiryId,channel:"EMAIL",direction:"INBOUND",bodyRetained:true,skipReason:null},select:{body:true,bodyHash:true,subject:true,toAddress:true,rawMeta:true}});
 if(!current||current.body===null||createHash("sha256").update(current.body).digest("hex")!==current.bodyHash)return false;
 const meta=parseJson<{htmlReplyScope?:StoredHtmlReplyScope;nativeSalesOrigin?:{provider?:string;address?:string};bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean}>(current.rawMeta,{});
 if(!["GMAIL","MICROSOFT365"].includes(meta.nativeSalesOrigin?.provider??"")||!parseEmailAddress(current.toAddress)||parseEmailAddress(current.toAddress)!==parseEmailAddress(meta.nativeSalesOrigin?.address)||meta.bodyTruncated||meta.attachmentFetchIncomplete||meta.authoredInlineAttachmentAmbiguous)return false;
 const scoped=scopeRetainedCustomerEmail(current.body,current.subject,meta.htmlReplyScope);
 if(!scoped.hasHistoricalBody||scoped.ambiguousHtml||scoped.body!==src.body||!freshCover.test(scoped.body.trim()))return false;
 // A forward which itself references other attached files (including this exact
 // filename), has nested/unsupported parts, or reuses byte-identical material is
 // not eligible for the exception. Existing intake independently holds incomplete
 // or ambiguous MIME packets.
 const historical=current.body.slice(scoped.body.length);
 if(historical.toLowerCase().includes(filename.toLowerCase())||/\b(?:attach(?:ed|ment|ments)?|enclosed)\b|\.(?:pdf|csv|tsv|xlsx|xls|msg|eml)\b/i.test(historical))return false;
 if(await db.attachment.findFirst({where:{organizationId:org,sha256:a.sha256,NOT:{id:a.id}},select:{id:true}}))return false;
 return true;
}
export async function approvedOfficeDemand(org:string,enquiryId:string,src:Source,verifiedOriginal=false,tx?:import("@prisma/client").Prisma.TransactionClient):Promise<OfficeDemand|null>{
 if(verifiedOriginal&&src.allowDocumentProcessing&&authoredPacketScope(src.body).kind!=="absent"){const packet=await (await import("./authoredOfficePacket")).resolveAuthoredOfficePacket(org,enquiryId,{...src,allowImageProcessing:src.allowImageProcessing===true});if(packet.kind==="verified")return packet.office;if(packet.kind==="blocked")return null;}
 if(verifiedOriginal&&src.allowDocumentProcessing&&src.attachments.length===2&&authoredPacketScope(src.body).kind==="absent"){const packet=await (await import("./deterministicOfficePacket")).resolveDeterministicOfficePacket(org,enquiryId,{...src,allowImageProcessing:src.allowImageProcessing===true},tx);if(packet)return packet.office;}
 if(!src.allowDocumentProcessing||src.attachments.length!==1||src.hasQuotedHistory&&!verifiedOriginal||(!verifiedOriginal&&storageDriver!=="local"))return null;
 // A wholly blank email may bind worksheet rows only after Sol has recorded a
 // current attachment disposition backed by the independently verified original
 // unpriced request schedule. Never manufacture an authored cover or rely on a
 // filename/previous case. Reprove every source identity and row digest.
 if(verifiedOriginal&&!src.body.trim()&&!attachmentRequestSubject(src.subject)){
  const c=tx??db,keys=await import("./caseTriage");
  const [r,t]=await Promise.all([c.appSetting.findFirst({where:{organizationId:org,key:keys.attachmentIntentKey(enquiryId)},select:{value:true}}),c.appSetting.findFirst({where:{organizationId:org,key:keys.caseTriageKey(enquiryId)},select:{value:true}})]);
  const marker=parseJson<{v?:number;kind?:string;sourceId?:string;sourceVersion?:string;attachmentId?:string;sha256?:string;proofDigest?:string;rowCount?:number;disposition?:string;quoteHash?:string}>(r?.value??null,{}),triage=parseJson<{sourceId?:string;sourceVersion?:string;state?:string;quoteHash?:string}>(t?.value??null,{});
  if(marker.v!==1||marker.kind!=="ATTACHMENT_ONLY_WORKBOOK_REQUEST"||marker.disposition!=="DEMAND"||marker.sourceId!==src.sourceId||marker.sourceVersion!==src.sourceVersion||triage.state!=="DEMAND"||triage.sourceId!==src.sourceId||triage.sourceVersion!==src.sourceVersion||triage.quoteHash!==marker.quoteHash||marker.quoteHash!==createHash("sha256").update("attachment-intent:"+marker.proofDigest).digest("hex"))return null;
  const proof=await(await import("./attachmentOnlyWorkbookIntent")).proveAttachmentOnlyWorkbookIntent(c,org,enquiryId,{...src,hasQuotedHistory:src.hasQuotedHistory===true});
  if(!proof||proof.attachmentId!==marker.attachmentId||proof.sha256!==marker.sha256||proof.proofDigest!==marker.proofDigest||proof.rowCount!==marker.rowCount)return null;
  return {id:proof.attachmentId,version:proof.sourceVersion,sha256:proof.sha256,format:"XLSX",rows:proof.rows,mixed:false};
 }
 const clauses=src.body.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
 // Only explicit additional scope may append another source. A reference copy, previous quotation or contradictory direction cannot turn into extra demand.
 const additional=(s:string)=>/^(?:please|kindly)\s+quote\s+(?:all\s+)?additional\s+(?:items|products|lines)\s+(?:in|on|from)\s+(?:the|our)\s+attached\s+(?:spreadsheet|worksheet|workbook|file|table|pdf|boq)[.!]?$/i.test(s);
 const mixed=clauses.filter(additional).length===1&&clauses.some(s=>/^\d{1,4}[.)]\s*[A-Za-z]/.test(s))&&clauses.every(s=>additional(s)||/^(?:please|kindly) quote the following items?[.:!]?$/.test(s.toLowerCase())||(/^\d{1,4}[.)]\s*[A-Za-z]/.test(s)&&!/\b(?:instead|unless|ignore|reference|duplicate|earlier|previous|exclude|cancel|price|terms)\b/i.test(s)));
 const msg=src.attachments[0].mediaType==="application/vnd.ms-outlook";
 if(msg&&(!verifiedOriginal||!isSoleMsgRequest(src.body,src.hasQuotedHistory)))return null;
 const standaloneSchedule=verifiedOriginal&&!src.hasQuotedHistory&&(standaloneBuyerOfficeCover.test(src.body.trim())||soleBuyerWorkbookCover(src));
 if(!msg&&!mixed&&!cover.test(src.body.trim())&&!standaloneSchedule&&!(verifiedOriginal&&src.hasQuotedHistory&&freshCover.test(src.body.trim()))&&!(verifiedOriginal&&!src.body.trim()&&attachmentRequestSubject(src.subject)))return null;
 const a=src.attachments[0];if(!a.bytes||a.bytes>131072)return null;
 const f=await (tx??db).attachment.findFirst({where:{organizationId:org,enquiryId,messageId:src.sourceId,id:a.id,sha256:a.sha256,sizeBytes:a.bytes},select:{storagePath:true,filename:true}});if(!f||keyBelongsToOrganization(f.storagePath,org).ownership!=="owned"||standaloneSchedule&&!standaloneBuyerOriginalFilenameAllowed(f.filename))return null;
 try{if(src.hasQuotedHistory&&!await verifiedForwardOffice(org,enquiryId,src,a,f.filename))return null;const b=await readAttachment(f.storagePath);if(b.length!==a.bytes||createHash("sha256").update(b).digest("hex")!==a.sha256)return null;const check=assertAllowedUpload(b,f.filename);if(!check.ok)return null;const format=check.detection?.format;if(check.detection?.extensionMismatch||!(format==="CSV"||format==="TSV"||format==="XLSX"||format==="PDF"||msg&&format==="MSG"))return null;
  if(msg){if(format!=="MSG"||!await authorizeCaseOriginalSelection(org,enquiryId,{...src,allowImageProcessing:src.allowImageProcessing===true},a))return null;const rows=await boundedMsgDemand(b);return rows?{id:a.id,version:src.sourceVersion,sha256:a.sha256,format,rows,mixed:false}:null;}
  if(verifiedOriginal&&format==="XLSX"){const structured=await boundedBuyerWorkbook(b);if(structured)return {id:a.id,version:src.sourceVersion,sha256:a.sha256,format,rows:structured,mixed};}
  let matrix:string[][],loc:Locator[]=[];
  if(format==="XLSX"||format==="PDF"){const isolatedHeading=verifiedOriginal&&format==="PDF"&&isolatedBuyerPdfHeadingPermitted(src,f.filename)&&!!await authorizeCaseOriginalSelection(org,enquiryId,{...src,allowImageProcessing:src.allowImageProcessing===true},a,tx);const t=await readOfficeOptionTable(b,format,"BUYER_RFQ",isolatedHeading);if(!t.ok)return null;matrix=t.matrix;loc=t.rows.map(r=>({row:r.row,sheet:r.sheet,page:r.page,addresses:r.cells.map(c=>c.address),tableId:r.tableId}));}
  else{matrix=parse(new TextDecoder("utf-8",{fatal:true}).decode(b),{bom:true,delimiter:format==="CSV"?",":"\t",relax_column_count:false,skip_empty_lines:false,max_record_size:8000});}
  if(matrix.length<2||matrix.length>101)return null;const header=matrix[0].map(fields);if(header.length<3||header.length>4||header.includes(null)||new Set(header).size!==header.length||!["description","qty","unit"].every(k=>header.includes(k as typeof header[number])))return null;
  const rows:CellRow[]=[];for(const [i,raw] of matrix.slice(1).entries()){if(raw.length!==header.length||raw.some(s=>typeof s!=="string"||s.trim().length>400||/^[=+@]/.test(s.trim())||/[\x00-\x1f<>@]|\b(?:https?:|www\.|password|ignore|instructions?|confidential)\b/i.test(s)))return null;
   const c=raw.map(s=>s.trim()),written=header.includes("line")?c[header.indexOf("line")]:String(i+1),description=c[header.indexOf("description")],quantity=c[header.indexOf("qty")],unit=c[header.indexOf("unit")];
   if(written!==String(i+1)||!description||!quantity||!unit)return null;
   rows.push({cells:[written,description,quantity,unit],locator:loc[i]??{row:i+2,sheet:null,page:null,addresses:raw.map((_,j)=>"column "+(j+1)+", row "+(i+2)),tableId:"delimited-1"},digest:createHash("sha256").update(JSON.stringify([matrix[0],raw])).digest("hex")});}
  return {id:a.id,version:src.sourceVersion,sha256:a.sha256,format,rows,mixed};
 }catch{return null;}
}
