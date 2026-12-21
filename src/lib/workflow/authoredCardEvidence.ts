import { currentImageQuoteWithoutProductRows, type passiveImageIntake } from "./passiveImageIntake";

type Source = Parameters<typeof passiveImageIntake>[0];
type Reading = Source["readings"][number]["analysis"] & {ocrUsed?:boolean; status?:string; processingStage?:string};
const atom=(t:string)=>t.toUpperCase().replace(/[^A-Z0-9.]+/g," ").trim().replace(/\s+/g," ");
const bounded=(t:string)=>t.length>0 && t.length<=140 && !/[<>{}]/.test(t);

/** Keep OCR observations distinct from a purchase request. Only repeated fields
 * in a single labelled material-master card may enter these observational notes.
 * The source still contains clipped/uncorroborated text. Never infer demand
 * from a material card's EA, Qty. grade, shelf life, part number, or dimensions. */
export function readMaterialCardObservation(raw:string) {
 if(!raw || raw.length>18000)return null;
 const lines=raw.split(/\r?\n/).map(t=>t.trim()).filter(Boolean);
 const headers=lines.map((text,index)=>({text,index,hit:/^Material\s+No\.?\s+([A-Z0-9-]{3,32})\s+Material\s+List\s*[:.]?\s*(.+)$/i.exec(text)})).filter(x=>x.hit);
 if(headers.length!==1 || headers[0].index!==0 || lines.length<8)return null;
 const {hit}=headers[0];const [,materialNumber,title]=hit!;
 if(!bounded(title) || !/\b[A-Z]{3,}\b/i.test(title))return null;
 const cells=title.split(",").map(atom).filter(Boolean);
 const fields: { label:string;value:string;headerExcerpt:string;detailExcerpt:string }[]=[];
 const seen=new Set<string>();
 for(const line of lines.slice(1)){
   const m=/^([A-Z][A-Z /-]{1,32}):\s*([A-Z0-9][A-Z0-9 ./+-]{0,40})$/i.exec(line);
   if(!m)continue;
   const label=atom(m[1]),value=atom(m[2]);
   if(!/^(?:thread size|thread pitch|thread length|nominal size|diameter|length|pitch|size|standard|grade)$/i.test(label))continue;
   if(seen.has(label))return null;seen.add(label);
   const head=cells.filter(c=>c===value);
   if(head.length===1 && /\d/.test(value))fields.push({label:m[1],value:m[2],headerExcerpt:title,detailExcerpt:line});
 }
 if(fields.length<2)return null;
 return {materialNumber,headerExcerpt:headers[0].text,headerTitle:title,corroboratedFields:fields,scope:"PARTIAL_OCR_REFERENCE" as const};
}

export function observeAuthoredCardPacket(input:Source){
 if(!input.messageId || !input.enquiryId || !currentImageQuoteWithoutProductRows(input.body) ||
    !Array.isArray(input.attachments) || input.attachments.length<1 || input.attachments.length>12||
    input.readings.length!==input.attachments.length||new Set(input.attachments.map(a=>a.id)).size!==input.attachments.length ||
    new Set(input.attachments.map(a=>a.sha256)).size!==input.attachments.length)return null;
 const bodyLines=input.body.split(/\r?\n/);
 const amounts=bodyLines.map((line,i)=>({line:i+1,text:line.trim(),m:/^\s*qty\s*:\s*([1-9]\d{0,7})\s+(nos|pcs|ea|sets?|kg)\s*\.?\s*$/i.exec(line)})).filter(e=>e.m);
 if(amounts.length>1)return null;
 const observations=[];
 for(const file of input.attachments){
   if(!file.id || file.messageId!==input.messageId || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.sizeBytes)||file.sizeBytes<=0)return null;
   const readings=input.readings.filter(x=>x.attachmentId===file.id);
   if(readings.length!==1||readings[0].originalBytesVerified!==true)return null;
   const a:Reading=readings[0].analysis,m=a.metadata;
   if(!((a.format==="PNG" && a.detectedMime==="image/png") || (a.format==="JPEG" && a.detectedMime==="image/jpeg"))
     || a.extensionMismatch||a.declaredMimeMismatch||a.pageCount!==1||m?.frameCount!==1||m?.sizeBytes!==file.sizeBytes||m?.encrypted===true)return null;
   if(a.ocrUsed!==true || a.status!=="OCR_USED" || a.processingStage!=="OCR" || !["PARTIAL","COMPLETED"].includes(a.processingStatus) ||
      typeof m?.ocrConfidence!=="number" || !Number.isFinite(m.ocrConfidence) || m.ocrConfidence<80 || m.ocrConfidence>100)continue;
   const card=readMaterialCardObservation(a.text);
   if(card)observations.push({attachmentId:file.id,sha256:file.sha256,...card});
 }
 if(!observations.length)return null;
 const supplied=amounts[0];
 return {version:1,kind:"UNASSIGNED_IMAGE_CARD_EVIDENCE" as const,enquiryId:input.enquiryId,messageId:input.messageId,
   observations,unassignedAttachments:input.attachments.filter(f=>!observations.some(o=>o.attachmentId===f.id)).map(f=>({id:f.id,sha256:f.sha256})),
   authoredAmount:supplied?{scope:"BODY_ONLY" as const,line:supplied.line,quote:supplied.text,value:Number(supplied.m![1]),unit:supplied.m![2]}:null,
   quantityAssociated:false,completeDemand:false};
}
