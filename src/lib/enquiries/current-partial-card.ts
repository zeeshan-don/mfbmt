import { createHash } from "node:crypto";
import { db } from "../db";
import { parseJson } from "../json";
import { parseEmailAddress } from "../intake/identity";
import { integrityContactSelect,integrityFilesSelect,integrityMessageSelect } from "../workflow/attachmentIntegrityDiagnostic";
import { readPassiveImageIntake } from "../workflow/passiveImageIntake";
type RecordShape=Parameters<typeof readPassiveImageIntake>[0] & {channel:string;classification:string;contactId:string|null;items?:readonly {id?:string}[]};

export async function currentPartialCardIds(rows:readonly RecordShape[]):Promise<ReadonlySet<string>>{
 const result=new Set<string>();
 const candidates=rows.filter(r=>r.channel==="EMAIL" && r.classification==="RFQ" && r.contactId && Array.isArray(r.items) && !r.items.length && readPassiveImageIntake(r)?.kind==="ATTACHMENT_CARD_OBSERVED");
 if(!candidates.length || (await db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null))?.commercialWorkflow!=="OWNER_APPROVAL")return result;
 const sources=await db.enquiry.findMany({where:{id:{in:candidates.map(r=>r.id)}},select:{id:true,Message:{select:integrityMessageSelect},contact:{select:integrityContactSelect},attachments:{select:{...integrityFilesSelect,filename:true,textExtract:true,extractionStatus:true,processingStage:true}}}}).catch(()=>[]);
 for(const row of candidates){
  const p=readPassiveImageIntake(row),source=sources.find(s=>s.id===row.id),m=source?.Message,c=source?.contact;
  if(!p || !m || !c || !Array.isArray(source?.attachments)|| m.id!==p.messageId || m.channel!=="EMAIL" || m.direction!=="INBOUND" || m.classification!=="RFQ" || m.processingStatus!=="NEEDS_REVIEW" || !m.bodyRetained || !m.body ||
    p.sourceBodySha!==createHash("sha256").update(m.body).digest("hex") || c.id!==row.contactId || p.contactId!==c.id || c.kind!=="CUSTOMER" || typeof c.email!=="string" || typeof m.fromAddress!=="string") continue;
  const from=parseEmailAddress(m.fromAddress);const raw=parseJson<{attachmentFetchIncomplete?:boolean;bodyTruncated?:boolean;authoredInlineAttachmentAmbiguous?:boolean;emailHeaders?:Record<string,string>}>(m.rawMeta,{})??{};
  if(!from || from!==parseEmailAddress(c.email) || raw.attachmentFetchIncomplete || raw.bodyTruncated || raw.authoredInlineAttachmentAmbiguous ||
    Object.entries(raw.emailHeaders??{}).some(([k,v])=>/^from$/i.test(k.trim()) && (typeof v!=="string" || parseEmailAddress(v)!==from)) ||
    source.attachments.length!==p.attachments.length)continue;
  if(p.attachments.every(a=>source.attachments.some(f=>{const meta=parseJson<{sizeBytes?:number;frameCount?:number;ocrConfidence?:number}>(f.metadataJson,{})??{};return f.id===a.id && f.messageId===m.id && f.sha256===a.sha256 && f.processingStatus===a.processingStatus && f.sizeBytes===a.sizeBytes && meta.sizeBytes===a.sizeBytes && meta.frameCount===1 && meta.ocrConfidence===a.confidence &&
       (!p.resolution || (f.filename===a.filename && f.extractionStatus==="OCR_USED" && f.processingStage==="OCR" && typeof f.textExtract==="string" && createHash("sha256").update(f.textExtract).digest("hex")===a.textSha));})))result.add(row.id);
 }
 return result;
}
