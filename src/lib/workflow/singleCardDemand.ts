import { hasProductEvidence } from "../ai/segmentation";
import type { ExtractedTable } from "../intake/documents-core";
import { procurementUnit } from "../catalog/procurementUnits";
import type { passiveImageIntake } from "./passiveImageIntake";

const same=(a:string,b:string)=>a.replace(/\s+/g," ").trim().toLowerCase()===b.replace(/\s+/g," ").trim().toLowerCase();
const quote=/^(?:please|kindly)\s+(?:quote|provide (?:a )?quotation for) (?:the|this) (?:following|single product|one item)[.!:]?$/i;
const idTag=/^Material (?:No\.?|Number|Code)\s*:\s*([A-Z0-9][A-Z0-9-]{2,31})$/i;
const titleTag=/^Description\s*:\s*([A-Z0-9][A-Z0-9 .()/-]{4,119})$/i;
const amountTag=/^(?:Qty|Quantity)\s*:\s*([1-9]\d{0,7})\s+(EA|EACH|NOS|PC|PCS|SET|SETS|KG)$/i;
const fileTag=/^(?:Attachment|Material card|Item card)\s*:\s*([A-Z0-9][A-Z0-9_.-]{0,65}\.(?:png|jpe?g))$/i;
type Packet=Parameters<typeof passiveImageIntake>[0];
type Analysis=Packet["readings"][number]["analysis"] & {status?:string;ocrUsed?:boolean;processingStage?:string;unreadable?:boolean};

/** A whole, closed material-card format. Do not strip surplus lines or accept
 * a clean-looking selected region: clipped text, notes and fields that don't
 * agree with the authored record can change what the customer is asking for. */
function corroboratesNamedCard(raw:string,materialNumber:string,description:string,unit:string){
 if(!raw || raw.length>1200 || /[\u0000-\u0009\u000b-\u000c\u000e-\u001f\u007f-\u009f\uFFFD]/.test(raw))return false;
 const rows=raw.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
 if(rows.length!==4)return false;
 const header=/^Material\s+No\.?\s+([A-Z0-9-]+)\s+Material\s+List[.:]\s*(.+)$/i.exec(rows[0]);
 const title=titleTag.exec(rows[1]);
 const u=/^Unit\s*:?\s*(EA|EACH|NOS|PC|PCS|SET|SETS|KG)(?:\s+each)?$/i.exec(rows[2]);
 return !!(header && title && u && /^End of (?:material |item )?card[.!]?$/i.test(rows[3]) &&
   same(header[1],materialNumber) && same(header[2],description) && same(title[1],description) && procurementUnit(u[1])===unit);
}

/**
 * The requested number and identity must be present in THIS message, not in
 * the card. A complete single-photo card corroborates the selected identity;
 * material master units, other files and quoted emails never supply demand.
 * This generic path does not fit historical snapshots missing current scope.
 */
export function proveAuthoredSingleCardDemand(input:{
 messageId:string;body:string;attachments:Packet["attachments"];readings:Packet["readings"];
}){
 if(!input.messageId||!input.body||input.body.length>650||input.attachments.length!==1||input.readings.length!==1)return null;
 const lines=input.body.split(/\r?\n/).flatMap((text,i)=>text.trim()?[{line:i+1,text:text.trim()}]:[]);
 if(lines.length!==5 || !quote.test(lines[0].text))return null;
 const id=idTag.exec(lines[1].text),title=titleTag.exec(lines[2].text),amount=amountTag.exec(lines[3].text),fileRef=fileTag.exec(lines[4].text);
 if(!id||!title||!amount||!fileRef||!hasProductEvidence(title[1])||
   /\b(?:or|and\/or|instead|except|alternative|equivalent|subject to|not|other|see|refer|etc)\b/i.test(title[1]))return null;
 const [attachment]=input.attachments,[read]=input.readings,a:Analysis=read.analysis,m=a.metadata;
 const png=attachment.filename.toLowerCase().endsWith(".png");
 const unit=procurementUnit(amount[2]);
 if(!unit||!same(fileRef[1],attachment.filename)||attachment.messageId!==input.messageId||!attachment.id||read.attachmentId!==attachment.id||
    !/^[a-f0-9]{64}$/.test(attachment.sha256)||read.originalBytesVerified!==true||m?.sizeBytes!==attachment.sizeBytes||!Number.isSafeInteger(attachment.sizeBytes)||attachment.sizeBytes<8||
    a.pageCount!==1 || m?.frameCount!==1 || m?.encrypted===true || a.extensionMismatch || a.declaredMimeMismatch ||
    a.format!==(png?"PNG":"JPEG") || a.detectedMime!==(png?"image/png":"image/jpeg") || a.unreadable!==false ||
    !Number.isSafeInteger(m?.width) || !Number.isSafeInteger(m?.height) || (m?.width as number)<320 || (m?.height as number)<120 ||
    a.ocrUsed!==true || a.status!=="OCR_USED" || a.processingStage!=="OCR" || !["PARTIAL","COMPLETED"].includes(a.processingStatus) ||
    typeof m?.ocrConfidence!=="number" || !Number.isFinite(m.ocrConfidence) || m.ocrConfidence<90 || m.ocrConfidence>100 ||
    a.tables?.length || !corroboratesNamedCard(a.text,id[1],title[1],unit))return null;
 const header=["Description","Quantity","Unit"];
 const table:ExtractedTable={id:"email-body:single-bound-card:1",source:"Email body",sheet:null,page:null,slide:null,
   confidence:"HIGH",units:[],header,rows:[{rowNumber:lines[2].line,cells:[title[1],amount[1],amount[2]]}]};
 return {table,span:{from:lines[2].line,to:lines[4].line},card:{id:attachment.id,sha256:attachment.sha256,filename:attachment.filename,
   materialNumber:id[1],idSourceLine:lines[1].line,descriptionSourceLine:lines[2].line,amountSourceLine:lines[3].line,roleSourceLine:lines[4].line,
   role:"MATERIAL_CARD_CORROBORATION" as const,method:"exact_authored_card_and_quantity" as const}};
}
