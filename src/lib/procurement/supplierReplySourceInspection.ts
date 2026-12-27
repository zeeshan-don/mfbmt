import {readEffectiveNativePolicyJson} from "./nativeCommercialConsent";
import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {parseJson} from "../json";
import type {ExtractedTable} from "../intake/documents-core";
import {readMailboxSetupState} from "../onboarding/readiness";
import {isSenderExcluded} from "../workflow/enquiry";
import {isActiveV2Case} from "./activeCaseOwnership";
import {retainedSourceDigest} from "./retiredInbound";
import {canonicalCommercialCurrency,commercialPriceDecimal,ordinaryQuoteColumn} from "./commercialLiterals";
import type {UnattendedReplyInput} from "../unattended/replies";

type Tx=Prisma.TransactionClient;
const sha=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const address=(s:string|null|undefined)=>(s??"").trim().toLowerCase();
const MAX_BYTES=131072,MAX_VALUES=120,MAX_OBSERVATION_BYTES=192000;
export type SourceIdentity={org:string;enquiryId:string;threadId:string;supplierId:string;sender:string;mailbox:string;connectionId:string;provider:string;requestId:string;nativeId:string};
type LiteralAmount={written:string;normalized:string;currency:string|null;currencyWritten?:string};
type Observation={source:"BODY"|"HTML_TABLE"|"DOCUMENT";locator:string;literal:string[];description?:string;amount:LiteralAmount|null;pricingEligible:false};
type FileObservation={filename:string;sha256:string;bytes:number;status:"READ"|"UNREADABLE"|"NOT_INSPECTED"|"UNSUPPORTED";attachmentId?:string};
export type SourceInspection={kind:"NATIVE_SUPPLIER_SOURCE_INSPECTION_V1";identity:SourceIdentity;packetDigest:string;bodyDigest:string;htmlDigest:string|null;tables:ExtractedTable[];observations:Observation[];files:FileObservation[];complete:boolean;warnings:string[];fragments?:{source:"BODY"|"DOCUMENT";locator:string;literal:string;interpretation:"LITERAL"|"OCR_PROPOSAL"}[];pricingEligible:false};
export const inspectionDigest=(s:unknown)=>sha(JSON.stringify(s));
type Input=UnattendedReplyInput&{sourcePacketComplete?:boolean};
const ascii=(s:string)=>s.replace(/[٠-٩۰-۹]/g,c=>String(c.charCodeAt(0)-(c.charCodeAt(0)>=0x6f0?0x6f0:0x660))).replace(/٫/g,".");
const currency=(s:string)=>{const x=s.trim().toUpperCase();return /^(AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD)$/.test(x)?x:/^(?:درهم إماراتي|د\.إ\.?|AED)$/.test(x)?"AED":null;};
function amount(raw:string,c:string):LiteralAmount|null {
 const code=canonicalCommercialCurrency(c)??currency(c),n=commercialPriceDecimal(ascii(raw.trim()))??ascii(raw.trim());
 if(!/^\d{1,10}(?:\.\d{1,6})?$/.test(n)||!Number.isFinite(Number(n))||Number(n)<=0)return null;
 if(!code&&c.trim()!=="درهم")return null;
 return {written:raw.trim(),normalized:n,currency:code,...(!code?{currencyWritten:c.trim()}: {})};
}
const priceHeader=/^(?:unit price|price\/unit|price per unit|unit rate|سعر الوحدة|السعر للوحدة|سعر القطعة|السعر للقطعة|السعر لكل قطعة)$/iu;
const currencies="AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD|درهم إماراتي|درهم|د\\.إ\\.?";
const number="[0-9٠-٩۰-۹]{1,10}(?:[.٫][0-9٠-٩۰-۹]{1,6})?";
// Entire explicitly labelled price only; no implicit currency, thousands, totals or quantities.
const inlinePrice=new RegExp("^(?:unit price|price per unit|unit rate|سعر الوحدة|السعر للوحدة|سعر القطعة|السعر للقطعة|السعر لكل قطعة)\\s*[:：]\\s*(?:("+currencies+")\\s*("+number+")|("+number+")\\s*("+currencies+"))(?:\\s*/\\s*[\\p{L}]{1,12})?\\s*[.]?$","iu");
function linePrice(line:string):LiteralAmount|null {
 const m=inlinePrice.exec(line.trim());return m?amount(m[2]??m[3],m[1]??m[4]):null;
}
const cap=(s:string)=>s.length<=1000?s:null;
function tableObservations(input:string[][],source:Observation["source"],locator:string,physicalRows?:number[]):Observation[]{
 if(input.length<2||input.length>151||input[0].length<2||input[0].length>35)return [];
 const headers=input[0].map(s=>s.trim()),prices=headers.flatMap((s,k)=>(priceHeader.test(s)||ordinaryQuoteColumn(s)==="unit price")?[k]:[]),curr=headers.flatMap((s,k)=>/^(?:currency|العملة)$/iu.test(s)?[k]:[]),desc=headers.flatMap((s,k)=>/^(?:description|item description|product description|product|الوصف)$/iu.test(s)?[k]:[]);
 if(prices.length!==1)return [];
 const k=prices[0],c=curr.length===1?curr[0]:-1;
 return input.slice(1).flatMap((r,j)=>{if(r.length!==headers.length||r.some(s=>cap(s)===null))return [];const written=r[k];
  const a=c>=0?amount(written,r[c]):linePrice("Unit price: "+written);
  return [{source,locator:locator+" row "+(physicalRows?.[j]??j+2),literal:r,description:desc.length===1?r[desc[0]]:undefined,amount:a,pricingEligible:false as const}];
 });
}
function lineObservations(body:string,source:Observation["source"],prefix:string):Observation[]{
 const lines=body.split(/\r?\n/),out:Observation[]=[];
 for(let j=0;j<lines.length&&out.length<MAX_VALUES;j++){const line=lines[j];if(cap(line)===null)continue;
  const prose=/\b(AED|DHS\.?|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD)\s+([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,4})?)\s+(?:each|per (?:piece|unit|set|kg|metre|meter))\b/i.exec(line);
  const a=linePrice(line)??(prose?amount(prose[2],prose[1]):null);if(a)out.push({source,locator:prefix+" line "+(j+1),literal:[line],amount:a,pricingEligible:false});
  if(!line.includes("|"))continue;
  const matrix=[line.split("|").map(s=>s.trim())];if(!matrix[0].some(x=>priceHeader.test(x)))continue;
  let i=j+1;while(i<lines.length&&lines[i].includes("|")&&matrix.length<=150){matrix.push(lines[i++].split("|").map(s=>s.trim()));}
  out.push(...tableObservations(matrix,source,prefix+" starting at line "+(j+1)));j=i-1;
 }return out;
}

/** Scope only the already-authenticated current native request and its original receiving mailbox.
 * This is local reading permission; not supplier contact/offer/payment authority. */
export async function sourceInspectionAllowed(tx:Tx,i:SourceIdentity,documents:boolean){
 if(!await isActiveV2Case(tx,i.org,i.enquiryId))return false;
 const [box,p,policy,supplier,thread,request,contacts]=await Promise.all([
  tx.mailboxConnection.findFirst({where:{organizationId:i.org,id:i.connectionId,provider:i.provider,role:"PROCUREMENT",status:"CONNECTED",address:{equals:i.mailbox,mode:"insensitive"}}}),
  readEffectiveNativePolicyJson(tx,i.org),
  tx.sourcingPolicy.findFirst({where:{organizationId:i.org},select:{pausedAt:true,commercialWorkflow:true}}),
  tx.supplier.findFirst({where:{organizationId:i.org,id:i.supplierId,email:{equals:i.sender,mode:"insensitive"},identityStatus:"VERIFIED",status:"ACTIVE",doNotContact:false,bouncedAt:null},select:{id:true}}),
  tx.supplierThread.findFirst({where:{organizationId:i.org,id:i.threadId,enquiryId:i.enquiryId,supplierId:i.supplierId,supplierEmail:{equals:i.sender,mode:"insensitive"}},select:{id:true}}),
  tx.sourcingMessage.findFirst({where:{organizationId:i.org,id:i.requestId,enquiryId:i.enquiryId,threadId:i.threadId,status:"SENT",mailboxRole:"PROCUREMENT",senderAddress:{equals:i.mailbox,mode:"insensitive"},recipient:{equals:i.sender,mode:"insensitive"},kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},outboundMessageId:{not:null}},select:{id:true,outboundMessageId:true,providerMessageId:true,operationKey:true}}),
  tx.contact.findMany({where:{organizationId:i.org,email:{equals:i.sender,mode:"insensitive"}},select:{kind:true,phone:true},take:3})
 ]);
 const scope=parseJson<{enabled?:boolean;processor?:string;allowProcurementText?:boolean;allowProcurementDocuments?:boolean;procurementMailbox?:string}|null>(p,null);
 if(!box||!(await readMailboxSetupState(box)).connected||!scope?.enabled||scope.processor!=="OPENAI_RESPONSES"||scope.allowProcurementText!==true||address(scope.procurementMailbox)!==address(i.mailbox)||documents&&scope.allowProcurementDocuments!==true||!policy||policy.pausedAt||policy.commercialWorkflow!=="OWNER_APPROVAL"||!supplier||!thread||!request||contacts.length>1||contacts.some(c=>c.kind==="CUSTOMER")||(await isSenderExcluded({channel:"EMAIL",from:i.sender})).excluded)return false;
 for(const c of contacts)if(c.phone&&(await isSenderExcluded({channel:"WHATSAPP",from:c.phone})).excluded)return false;
 return !!await tx.outboundMessage.findFirst({where:{organizationId:i.org,id:request.outboundMessageId!,status:"SENT",kind:"SUPPLIER_RFQ",operationKey:request.operationKey,providerMessageId:request.providerMessageId,recipient:{equals:i.sender,mode:"insensitive"}},select:{id:true}});
}
export function sourceInspectionPacketDigest(i:Input){return retainedSourceDigest(i);}
export function validInspectionInput(i:Input){return i.sourcePacketComplete===true&&i.attachmentFetchIncomplete===false&&!i.providerAuthFailed&&!!i.internetMessageId&&i.externalMessageId===i.internetMessageId&&i.body.length<=100000&&(i.bodyHtml?.length??0)<=MAX_BYTES&&(i.attachments??[]).length<=20;}
export async function inspectSupplierSource(identity:SourceIdentity,i:Input,body:string,tables:ExtractedTable[],allowDocs:boolean):Promise<SourceInspection>{
 const observations=lineObservations(body,"BODY","Current authored email"),warnings:string[]=[],files:FileObservation[]=[],fragments:NonNullable<SourceInspection["fragments"]>=[];
 const retainText=(value:string,source:"BODY"|"DOCUMENT",locator:string,interpretation:"LITERAL"|"OCR_PROPOSAL"="LITERAL")=>{for(const [k,line] of value.split(/\r?\n/).entries()){if(fragments.length>=120||Buffer.byteLength(JSON.stringify(fragments))+Buffer.byteLength(line)>48000)break;if(line.trim()&&line.length<=1000)fragments.push({source,locator:locator+" line "+(k+1),literal:line,interpretation});}};
 retainText(body,"BODY","Current authored email");
 const keptTables=tables.filter(t=>t.header.length<=35&&t.rows.length<=150&&t.header.every(s=>cap(s)!==null)&&t.rows.every(r=>r.cells.length===t.header.length&&r.cells.every(s=>cap(s)!==null))).slice(0,8);
 for(const [k,t] of keptTables.entries())observations.push(...tableObservations([t.header,...t.rows.map(r=>r.cells)],"HTML_TABLE","Authored HTML table "+(k+1)));
 if(keptTables.length!==tables.length)warnings.push("Some authored tables exceed safe inspection bounds.");
 for(const file of i.attachments??[]){
  const f:FileObservation={filename:file.filename,sha256:sha(file.buffer),bytes:file.buffer.length,status:"NOT_INSPECTED"};files.push(f);
  if(!allowDocs||file.buffer.length>MAX_BYTES||files.length>4)continue;
  const {assertAllowedUpload}=await import("../storage"),checked=assertAllowedUpload(file.buffer,file.filename);
  const fmt=checked.ok?checked.detection?.format:undefined;
  if(!checked.ok){f.status="UNSUPPORTED";continue;}
  if(checked.detection?.extensionMismatch){f.status="UNSUPPORTED";continue;}
  if(fmt==="PNG"||fmt==="JPEG"){
   // Local bounded OCR is interpretation only. It never authorizes a price or
   // quantity; retain the exact original image and flag every OCR observation.
   try{const {extractImage}=await import("../intake/documents-core"),image=await extractImage(file.buffer);if(image.text&&image.text.length<=24000){retainText(image.text,"DOCUMENT",file.filename,"OCR_PROPOSAL");observations.push(...lineObservations(image.text,"DOCUMENT",file.filename+" OCR"));}f.status="UNREADABLE";warnings.push("Image text is a proposal, not independently verified commercial evidence.");}catch{f.status="UNREADABLE";}continue;
  }
  if(fmt!=="PDF"&&fmt!=="XLSX"){f.status="UNSUPPORTED";continue;}
  try{
   const {readOfficeOptionTable}=await import("../unattended/sourceOptionsOfficeTable"),matrix=await readOfficeOptionTable(file.buffer,fmt);
   if(matrix.ok){retainText(matrix.matrix.map(r=>r.join(" | ")).join("\n"),"DOCUMENT",file.filename);observations.push(...tableObservations(matrix.matrix,"DOCUMENT",file.filename+(matrix.rows[0]?.sheet?" worksheet "+matrix.rows[0].sheet:" page "+(matrix.rows[0]?.page??1)),matrix.rows.map(r=>r.row)));f.status="READ";continue;}
   // Strict native single-page PDF text only, no OCR, formula, remote model or alternative parser.
   if(fmt==="PDF"){
    const {extractPdf}=await import("../intake/documents-core"),pdf=await extractPdf(file.buffer,{nativeTextOnly:true,pageLimit:1});
    if(pdf.status==="TEXT_OK"&&!pdf.unreadable&&!pdf.ocrUsed&&!pdf.encrypted&&pdf.pageCount===1&&pdf.pages?.length===1&&!pdf.pages[0].ocr&&pdf.text.length<=24000&&!pdf.metadata?.skippedPages&&!pdf.metadata?.textFailurePages){retainText(pdf.pages[0].text,"DOCUMENT",file.filename+" page 1");observations.push(...lineObservations(pdf.pages[0].text,"DOCUMENT",file.filename+" page 1"));f.status="READ";continue;}
   } f.status="UNREADABLE";
  }catch{f.status="UNREADABLE";}
 }
 if(files.some(f=>f.status!=="READ"))warnings.push("One or more original files could not be safely read; no missing terms were inferred.");
 let byteCount=0;const bounded:Observation[]=[];for(const row of observations){byteCount+=Buffer.byteLength(JSON.stringify(row));if(bounded.length>=MAX_VALUES||byteCount>MAX_OBSERVATION_BYTES)break;bounded.push(row);}
 if(bounded.length!==observations.length)warnings.push("The bounded observation list is incomplete.");
 const bodyAmounts=observations.filter(r=>r.source==="BODY"&&r.amount&&!r.description),docAmounts=observations.filter(r=>r.source==="DOCUMENT"&&r.amount&&!r.description);
 if(bodyAmounts.some(b=>docAmounts.some(d=>d.amount!.currency===b.amount!.currency&&Number(d.amount!.normalized)!==Number(b.amount!.normalized))))warnings.push("Body and document contain different explicitly labelled unit prices. Retained both; no choice was made.");
 if(!observations.length)warnings.push("No explicit bounded price observation was established.");
 return {kind:"NATIVE_SUPPLIER_SOURCE_INSPECTION_V1",identity,packetDigest:sourceInspectionPacketDigest(i),bodyDigest:sha(body),htmlDigest:i.bodyHtml?sha(i.bodyHtml):null,tables:keptTables,observations:bounded,files,fragments,complete:files.every(f=>f.status==="READ")&&bounded.length===observations.length&&keptTables.length===tables.length,warnings,pricingEligible:false};
}
/** Owner-only original observation view. Stored annotations never grant commercial authority. */
export async function readSupplierReplySourceInspection(org:string,actorId:string,replyId:string){
 if(!await db.user.findFirst({where:{organizationId:org,id:actorId,role:"OWNER",isActive:true},select:{id:true}}))return null;
 return readCurrentSupplierReplySourceInspection(db,org,replyId);
}
/** Internal native evidence projection; exact current event, permissions and stored bytes rechecked. */
export async function readCurrentSupplierReplySourceInspection(tx:Tx,org:string,replyId:string){
 const reply=await tx.supplierEmailReply.findFirst({where:{organizationId:org,id:replyId,mailboxRole:"PROCUREMENT",matchingStatus:"MATCHED"},select:{extractedJson:true,supplierId:true,fromAddress:true,mailboxAddress:true,attachments:{select:{id:true,filename:true,sha256:true,sizeBytes:true,storagePath:true}}}});
 const data=parseJson<{nativeSourceInspection?:SourceInspection}|null>(reply?.extractedJson??null,null)?.nativeSourceInspection;
 if(!reply||!data||!data.identity||!Array.isArray(data.files)||!Array.isArray(data.observations)||!Array.isArray(data.tables)||!Array.isArray(data.warnings)||data.kind!=="NATIVE_SUPPLIER_SOURCE_INSPECTION_V1"||data.pricingEligible!==false||data.identity.org!==org||data.identity.supplierId!==reply.supplierId||address(reply.fromAddress)!==data.identity.sender||address(reply.mailboxAddress)!==data.identity.mailbox)return null;
 const event=await tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId:data.identity.enquiryId,threadId:data.identity.threadId,kind:"PROCUREMENT_AGENT_REPLY",operationKey:"proc-agent:reply:"+sha(JSON.stringify([org,data.identity.connectionId,data.identity.provider,data.identity.nativeId]))},select:{body:true,decisionJson:true}});
 const d=parseJson<{replyId?:string;sourceInspectionDigest?:string;packetDigest?:string}>(event?.decisionJson??null,{});
 if(!event||d.replyId!==replyId||d.sourceInspectionDigest!==inspectionDigest(data)||d.packetDigest!==data.packetDigest||data.bodyDigest!==sha(event.body)||!await sourceInspectionAllowed(tx,data.identity,data.files.some(f=>f.status==="READ"||f.status==="UNREADABLE")))return null;
 const {keyBelongsToOrganization,readAttachment}=await import("../storage");
 for(const f of data.files){
  if(!f.attachmentId){if(f.status==="READ"||f.status==="UNREADABLE")return null;continue;}
  const a=reply.attachments.find(a=>a.id===f.attachmentId&&a.sha256===f.sha256&&a.sizeBytes===f.bytes);
  if(!a||keyBelongsToOrganization(a.storagePath,org).ownership!=="owned")return null;
  if(f.status==="READ"||f.status==="UNREADABLE"){
   if(a.sizeBytes>MAX_BYTES)return null;
   const bytes=await readAttachment(a.storagePath).catch(()=>null);if(!bytes||bytes.length!==a.sizeBytes||sha(bytes)!==f.sha256)return null;
  }
 }
 return data;
}

export function supplierInterpretationEvidence(data:SourceInspection|null){
 if(!data)return null;
 const redact=(s:string)=>s.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,"[contact withheld]").replace(/https?:\/\/[^\s]+/gi,"[link withheld]");
 return {commercialUse:false,complete:data.complete,warnings:data.warnings.map(redact),observations:data.observations.slice(0,120).map(row=>({source:row.source,locator:redact(row.locator),literal:row.literal.map(redact),amount:row.amount})),fragments:data.fragments?.slice(0,120).map(f=>({...f,locator:redact(f.locator),literal:redact(f.literal)}))??[]};
}

export const readSupplierSourceObservationsTool={type:"function",name:"read_supplier_source_observations",description:"Read only the current retained supplier source fragments and literal/OCR proposals, including unreadable or incomplete attached quotations. These observations do not establish firm offer authority or consent; investigate missing or conflicting facts without guessing. No inputs.",strict:true,parameters:{type:"object",properties:{},required:[],additionalProperties:false}};
export async function readScopedSupplierSourceObservations(tx:Tx,org:string,enquiryId:string,eventId:string,sourceVersion:string){
 const event=await tx.sourcingMessage.findFirst({where:{organizationId:org,enquiryId,id:eventId,kind:"PROCUREMENT_AGENT_REPLY",mailboxRole:"PROCUREMENT",status:"RECEIVED"},select:{decisionJson:true}});
 const d=parseJson<{sourceVersion?:string;replyId?:string;sourceInspectionDigest?:string}|null>(event?.decisionJson,null);
 if(d?.sourceVersion!==sourceVersion||!d.replyId||!d.sourceInspectionDigest)return null;
 const inspection=await readCurrentSupplierReplySourceInspection(tx,org,d.replyId);
 if(!inspection||inspection.identity.enquiryId!==enquiryId||inspectionDigest(inspection)!==d.sourceInspectionDigest)return null;
 return supplierInterpretationEvidence(inspection);
}
