import { createHash } from "node:crypto";
import { hasProductEvidence } from "../ai/segmentation";
import type { ExtractedTable } from "../intake/documents-core";
import { procurementUnit } from "../catalog/procurementUnits";
import { visualDemandIssue } from "../intake/procurementPacket";
import type { CardException, passiveImageIntake } from "./passiveImageIntake";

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
function readClosedCard(raw:string){
 if(!raw || raw.length>1200 || /[\u0000-\u0009\u000b-\u000c\u000e-\u001f\u007f-\u009f\uFFFD]/.test(raw))return null;
 const rows=raw.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
 if(rows.length!==4)return null;
 const header=/^Material\s+No\.?\s+([A-Z0-9-]+)\s+Material\s+List[.:]\s*(.+)$/i.exec(rows[0]);
 const title=titleTag.exec(rows[1]);
 const u=/^Unit\s*:?\s*(EA|EACH|NOS|PC|PCS|SET|SETS|KG)(?:\s+each)?$/i.exec(rows[2]);
 return header && title && u && /^End of (?:material |item )?card[.!]?$/i.test(rows[3])
   ? {materialNumber:header[1],headerDescription:header[2],detailDescription:title[1],unit:procurementUnit(u[1])} : null;
}

function readAuthoredCardRequest(body:string){
 if(!body||body.length>650)return null;
 const lines=body.split(/\r?\n/).flatMap((text,i)=>text.trim()?[{line:i+1,text:text.trim()}]:[]);
 if(![4,5].includes(lines.length) || !quote.test(lines[0].text))return null;
 const id=idTag.exec(lines[1].text),title=titleTag.exec(lines[2].text),amount=lines.length===5?amountTag.exec(lines[3].text):null,fileRef=fileTag.exec(lines.at(-1)!.text);
 if(!id||!title||(lines.length===5&&!amount)||!fileRef||!hasProductEvidence(title[1])||
   /\b(?:or|and\/or|instead|except|alternative|equivalent|subject to|not|other|see|refer|etc)\b/i.test(title[1]))return null;
 return {id,title,amount,fileRef,lines};
}

function proveOriginalCard(messageId:string,attachment:Packet["attachments"][number],read:Packet["readings"][number]){
 const a:Analysis=read.analysis,m=a.metadata;
 const png=attachment.filename.toLowerCase().endsWith(".png");
 if(!/\.(?:png|jpe?g)$/i.test(attachment.filename)||attachment.messageId!==messageId||!attachment.id||read.attachmentId!==attachment.id||
    !/^[a-f0-9]{64}$/.test(attachment.sha256)||read.originalBytesVerified!==true||m?.sizeBytes!==attachment.sizeBytes||!Number.isSafeInteger(attachment.sizeBytes)||attachment.sizeBytes<8||
    a.pageCount!==1 || m?.frameCount!==1 || m?.encrypted===true || a.extensionMismatch || a.declaredMimeMismatch ||
    a.format!==(png?"PNG":"JPEG") || a.detectedMime!==(png?"image/png":"image/jpeg") || a.unreadable!==false ||
    !Number.isSafeInteger(m?.width) || !Number.isSafeInteger(m?.height) || (m?.width as number)<320 || (m?.height as number)<120 ||
    a.ocrUsed!==true || a.status!=="OCR_USED" || a.processingStage!=="OCR" || !["PARTIAL","COMPLETED"].includes(a.processingStatus) ||
    typeof m?.ocrConfidence!=="number" || !Number.isFinite(m.ocrConfidence) || m.ocrConfidence<90 || m.ocrConfidence>100 ||
    a.tables?.length)return null;
 const card=readClosedCard(a.text);
 return card? {card,binding:{id:attachment.id,sha256:attachment.sha256,filename:attachment.filename,
   processingStatus:a.processingStatus,sizeBytes:attachment.sizeBytes,confidence:m.ocrConfidence,textSha:createHash("sha256").update(a.text).digest("hex")}} : null;
}

function cardMatches(card:NonNullable<ReturnType<typeof readClosedCard>>,authored:NonNullable<ReturnType<typeof readAuthoredCardRequest>>){
 return same(card.materialNumber,authored.id[1]) && same(card.headerDescription,authored.title[1]) && same(card.detailDescription,authored.title[1]) &&
   (!authored.amount || procurementUnit(authored.amount[2])===card.unit);
}

// Shared deterministic literals for the native locally verified reader. Neither
// helper supplies permission, quantity from the picture, or an OCR confidence claim.
export function authoredSingleCardLiterals(body:string){
 const a=readAuthoredCardRequest(body);if(!a?.amount||!procurementUnit(a.amount[2]))return null;
 const {id,title,amount,fileRef,lines}=a;
 return {materialNumber:id[1],description:title[1],quantityText:amount[1],unitText:amount[2],filename:fileRef[1],idSourceLine:lines[1].line,descriptionSourceLine:lines[2].line,amountSourceLine:lines[3].line,roleSourceLine:lines[4].line};
}
export function corroborateClosedMaterialCard(body:string,filename:string,raw:string){
 const a=readAuthoredCardRequest(body),card=readClosedCard(raw),literals=authoredSingleCardLiterals(body);
 return a&&card&&literals&&same(filename,a.fileRef[1])&&cardMatches(card,a)?{...literals,cardUnit:card.unit}:null;
}
/** Exact positive path: authored role, ID and quantity agree with one original. */
export function proveAuthoredSingleCardDemand(input:{
 messageId:string;body:string;attachments:Packet["attachments"];readings:Packet["readings"];
}){
 if(!input.messageId||input.attachments.length!==1||input.readings.length!==1)return null;
 const authored=readAuthoredCardRequest(input.body);
 if(!authored?.amount||!procurementUnit(authored.amount[2]))return null;
 const {id,title,amount,fileRef,lines}=authored;
 const [attachment]=input.attachments;
 const proof=proveOriginalCard(input.messageId,attachment,input.readings[0]);
 if(!proof || !same(fileRef[1],attachment.filename) || !cardMatches(proof.card,authored))return null;
 const header=["Description","Quantity","Unit"];
 const table:ExtractedTable={id:"email-body:single-bound-card:1",source:"Email body",sheet:null,page:null,slide:null,
   confidence:"HIGH",units:[],header,rows:[{rowNumber:lines[2].line,cells:[title[1],amount[1],amount[2]]}]};
 return {table,span:{from:lines[2].line,to:lines[4].line},card:{id:attachment.id,sha256:attachment.sha256,filename:attachment.filename,
   materialNumber:id[1],idSourceLine:lines[1].line,descriptionSourceLine:lines[2].line,amountSourceLine:lines[3].line,roleSourceLine:lines[4].line,
   role:"MATERIAL_CARD_CORROBORATION" as const,method:"exact_authored_card_and_quantity" as const}};
}

/** The parser proved a specific insufficiency, not an OCR/transport failure.
 * Limited to the exact closed-card request and one or two fully read originals.
 * Neither file is dropped or granted order authority. */
export function provePassiveNamedCardException(input:Packet,originalBody:string,contactId:string){
 const authored=readAuthoredCardRequest(input.body),count=input.attachments.length;
 const rationale="No sufficiently clear procurement schedule or technical-reference structure was found.";
 if(!authored||!originalBody||!contactId||!input.messageId||!input.enquiryId||count<1||count>2||
    input.readings.length!==count||input.roles.length!==count||input.issues.length!==count||
    new Set(input.attachments.map(a=>a.sha256)).size!==count||new Set(input.attachments.map(a=>a.id)).size!==count||
    new Set(input.issues).size!==count)return null;
 const files:NonNullable<ReturnType<typeof proveOriginalCard>>[]=[];
 for(const file of input.attachments){
  const rr=input.readings.filter(r=>r.attachmentId===file.id);
  const role=input.roles.filter(r=>r.sourceDocumentId===file.id);
  if(rr.length!==1||role.length!==1||role[0].filename!==file.filename||role[0].role!=="UNKNOWN")return null;
  const plainReview=role[0].decision==="REVIEW" && role[0].rationale===rationale && input.issues.includes(file.filename+": "+rationale);
  const dueForVision=role[0].decision==="READ_DEMAND" && rr[0].analysis.images?.length===1 && rr[0].analysis.images.every(Boolean) &&
    input.issues.includes(visualDemandIssue(file.filename));
  if(!plainReview && !dueForVision)return null;
  const proof=proveOriginalCard(input.messageId,file,rr[0]);if(!proof)return null;
  files.push(proof);
 }
 const named=files.filter(f=>same(f.binding.filename,authored.fileRef[1]));
 let resolution:CardException;
 if(count===2 && named.length===1 && cardMatches(named[0].card,authored))resolution="ADDITIONAL_CARD_UNASSIGNED";
 else if(count===1 && !named.length)resolution="NAMED_CARD_NOT_MATCHED";
 else if(count===1 && named.length===1 && !cardMatches(named[0].card,authored))resolution="CARD_DETAILS_CONFLICT";
 else if(count===1 && named.length===1 && !authored.amount)resolution="ORDER_QUANTITY_NOT_STATED";
 else return null;
 return {version:1 as const,kind:"ATTACHMENT_CARD_OBSERVED" as const,resolution,enquiryId:input.enquiryId,messageId:input.messageId,contactId,
   sourceBodySha:createHash("sha256").update(originalBody).digest("hex"),attachments:files.map(f=>f.binding)};
}
