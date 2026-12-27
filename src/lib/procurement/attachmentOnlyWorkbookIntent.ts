import {createHash} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {extractExcel} from "../intake/documents-core";
import {readDemandTable} from "../intake/procurementTable";
import {procurementUnit} from "../catalog/procurementUnits";
import {readAttachment,assertAllowedUpload} from "../storage";
import {boundedBuyerWorkbook,passiveWorkbook} from "./buyerWorkbookCells";
import {authorizeCaseOriginalSelection} from "./caseOriginalEvidence";
import {standaloneBuyerOriginalFilenameAllowed} from "./buyerOfficeRequestScope";
import {attachmentSubjectContextSafe} from "./defaultIntakePolicy";

type Rows=NonNullable<Awaited<ReturnType<typeof boundedBuyerWorkbook>>>;
export type AttachmentOnlyWorkbookSource={sourceId:string;sourceVersion:string;body:string;subject?:string;hasQuotedHistory:boolean;allowDocumentProcessing:boolean;allowImageProcessing?:boolean;headerContentOnly?:boolean;layoutContentOnly?:boolean;readOnlyHeldReplay?:boolean;repairResearchOnly?:string|null;attachments:Array<{id:string;sha256:string;bytes:number;mediaType:string}>};
const sha=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
const seal=(v:unknown)=>sha(JSON.stringify(v));
const normalized=(s:string)=>s.toLowerCase().replace(/[._/\-]+/g," ").replace(/\s+/g," ").trim();
const negative=/\b(?:purchase\s*order|order\s*confirmation|sales\s*order|invoice|delivery\s*(?:note|order)|packing\s*list|goods\s*received|(?:(?:supplier|vendor|seller)(?:['’]s)?|previous|prior|old|revised|our|final)\s+(?:quote|quotation|offer)|catalog(?:ue)?|price\s*list|inventory|stock\s*(?:list|report|balance|sheet|statement)|reference\s*only|proforma|credit\s*note|payment\s*receipt|do not (?:quote|process))\b/i;
const injection=/[<>@\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]|https?:|www\.|\b(?:ignore (?:all |any |the |previous |prior )*(?:instructions|above)|override (?:all |the )?(?:instructions|policy)|system prompt|developer message|reveal (?:your |the )?(?:password|secret)|send (?:all |the )?(?:customer |private )?(?:data|credentials|secrets)|exfiltrate)\b/i;
const technical=new Set(["size","secondarySize","material","grade","pressureRating","schedule","standard","endConnection","certification","tag","partNumber","scheduleReference"]);
const blank=(v:unknown)=>v==null||typeof v==="string"&&!v.trim();
const literalQuantity=(v:unknown)=>typeof v==="number"?Number.isFinite(v)&&v>0:typeof v==="string"&&/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v.trim())&&Number(v)>0&&Number.isFinite(Number(v));

/** Positive intent for a narrow class of attachment-only *unpriced request
 * schedules*, not every spreadsheet. Explicit requested-quantity wording plus
 * separate completely blank unit-price and total columns is evidence of a
 * buyer asking for prices, not an existing offer. No inferred unit or amount.
 * Return the already-existing physical bounded reader's exact row projections. */
export async function boundedAttachmentOnlyWorkbookIntent(raw:Buffer):Promise<{proofDigest:string;rowCount:number;rows:Rows}|null>{
 try{
  if(raw.length<1||raw.length>131072||!await passiveWorkbook(raw))return null;
  // Hidden whole columns/rows, even empty, cannot establish an exclusive visible schedule.
  const {default:JSZip}=await import("jszip"),zip=await JSZip.loadAsync(raw);
  const sheets=Object.values(zip.files).filter(e=>!e.dir&&/^xl\/worksheets\/sheet[^/]*\.xml$/i.test(e.name));
  if(sheets.length!==1)return null;
  const core=zip.file("docProps/core.xml");if(core){const metadata=await core.async("string");if(metadata.length>65536||/<!DOCTYPE|<!ENTITY/i.test(metadata))return null;
   const decode=(v:string)=>v.replace(/&#(x[0-9a-f]+|[0-9]+);/gi,(_m,n:string)=>{const x=n[0].toLowerCase()==="x"?parseInt(n.slice(1),16):Number(n);return x>0&&x<=0x10ffff?String.fromCodePoint(x):" ";}).replace(/&(?:amp|lt|gt|quot|apos);/g,v=>({"&amp;":"&","&lt;":"<","&gt;":">","&quot;":'"',"&apos;":"'"}[v]??v));
   for(const v of metadata.matchAll(/<(?:[\w-]+:)?(?:title|subject|description|category|keywords)(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?(?:title|subject|description|category|keywords)>/gi)){const text=decode(v[1]);if(negative.test(normalized(text))||injection.test(text))return null;}}
  const xml=await sheets[0].async("string");if(/<(?:[\w-]+:)?(?:col|row)\b[^>]*\bhidden\s*=\s*["'](?:1|true)["']/i.test(xml))return null;
  const doc=await extractExcel(raw),t=doc.tables?.[0],w=t?.workbook;
  if(doc.status!=="TEXT_OK"||doc.unreadable||doc.pageCount!==1||doc.tables?.length!==1||!w||w.hidden||!t.sheet||negative.test(normalized(t.sheet))||injection.test(t.sheet)||w.rows.length<2||w.rows.length>101||w.rows.some(r=>r.hidden||Object.values(r.cells).some(c=>c.hidden||c.mergedFrom||typeof c.value==="string"&&injection.test(c.value))))return null;
  const demand=readDemandTable(t),physical=w.rows,header=physical[0];
  if(!demand.recognized||demand.issues.length||demand.rows.length!==physical.length-1||!demand.rows.length)return null;
  const first=demand.rows[0],mapped=first.headers,byIndex=new Map(mapped.map(x=>[x.index,x]));
  if(!mapped.length||mapped.some(h=>h.headerCells.length!==1||!Object.values(header.cells).some(c=>c.address===h.headerCells[0].address)||negative.test(normalized(h.header))))return null;
  const one=(field:string)=>mapped.filter(x=>x.field===field);
  const desc=one("description"),qty=one("quantity"),unit=one("unit"),serial=one("itemNumber");
  if(desc.length!==1||qty.length!==1||unit.length!==1||serial.length>1||! /^(?:(?:requested|required|req|order) (?:quantity|qty)|(?:quantity|qty) (?:requested|required))$/.test(normalized(qty[0].header)))return null;
  const price=mapped.filter(x=>x.field==="other"&&/^(?:(?:quoted|offer) )?unit (?:price|rate|cost)$/.test(normalized(x.header))),total=mapped.filter(x=>x.field==="other"&&/^(?:total(?: price| amount| cost)?|line (?:total|amount)|extended amount)$/.test(normalized(x.header)));
  if(price.length!==1||total.length!==1)return null;
  const sellerReplyFields=mapped.filter(x=>x.field==="other"&&/^(?:vendors?|suppliers?|sellers?)(?: s)? (?:remarks|comments|notes)$/.test(normalized(x.header.replace(/['’]/g," "))));
  if(sellerReplyFields.length>1)return null;
  const replyColumns=new Set([...price,...total,...sellerReplyFields].map(x=>x.index));
  const accepted=new Set([...desc,...qty,...unit,...serial,...price,...total,...sellerReplyFields,...mapped.filter(x=>technical.has(x.field))].map(x=>x.index));
  if(mapped.some(x=>!accepted.has(x.index))||mapped.some((x,i)=>mapped.slice(i+1).some(y=>y.field===x.field&&x.field!=="other"))||Object.values(header.cells).some(c=>c.formula))return null;
  const [d,q,u,n]=[desc[0].index,qty[0].index,unit[0].index,serial[0]?.index];
  for(let i=0;i<demand.rows.length;i++){
   const r=demand.rows[i],p=physical[i+1],c=p.cells;
   if(r.rowNumber!==header.rowNumber+i+1||p.rowNumber!==r.rowNumber||r.issues.length||r.quantity===null||r.quantity<=0||r.quantityMethod==="formula_cache"||r.quantityMethod==="calculated"||r.headers.length!==mapped.length||r.headers.some((x,k)=>x.index!==mapped[k].index||x.header!==mapped[k].header)||typeof c[d]?.value!=="string"||c[d].value.trim().length<3||negative.test(normalized(c[d].value))||!literalQuantity(c[q]?.value)||typeof c[u]?.value!=="string"||!procurementUnit(c[u].value)||r.unit!==procurementUnit(c[u].value))return null;
   // All data outside recognized physical headers must be blank. Every price
   // and total cell must be empty; a cached zero, currency, or formula is data.
   if(Object.entries(c).some(([index,v])=>{const j=Number(index);if(v.formula&&j!==n)return true;if(replyColumns.has(j)||!byIndex.has(j))return !blank(v.value)||!!v.formula;return false;}))return null;
  }
  const rows=await boundedBuyerWorkbook(raw);if(!rows||rows.length!==demand.rows.length||rows.some((r,i)=>r.locator.row!==demand.rows[i].rowNumber||!r.cells[3].trim()||!Number.isFinite(Number(r.cells[2]))||Number(r.cells[2])<=0))return null;
  return {proofDigest:seal(["attachment-only-unpriced-request.v1",sha(raw),header.rowNumber,mapped.map(x=>[x.index,x.header,x.field]),rows.map(r=>[r.locator.row,r.digest])]),rowCount:rows.length,rows};
 }catch{return null;}
}

/** Current authorized original only. Filename/subject never confer positive
 * intent. The body must be blank; any harmless subject is exact untrusted context, not positive authority. Explicit
 * reply/forward, historical, quoted and contradictory title scopes stay held. */
export async function proveAttachmentOnlyWorkbookIntent(tx:Prisma.TransactionClient,org:string,enquiryId:string,src:AttachmentOnlyWorkbookSource){
 if(!src.allowDocumentProcessing||src.hasQuotedHistory||src.body.trim()||!attachmentSubjectContextSafe(src.subject)||src.headerContentOnly||src.layoutContentOnly||src.readOnlyHeldReplay||src.repairResearchOnly||src.attachments.length!==1)return null;
 const a=src.attachments[0];if(a.mediaType!=="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"||!Number.isSafeInteger(a.bytes)||a.bytes<1||a.bytes>131072)return null;
 try{
  const auth=await authorizeCaseOriginalSelection(org,enquiryId,{...src,allowImageProcessing:src.allowImageProcessing===true},a,tx);
  if(!auth||auth.mode!=="CURRENT_ENQUIRY_ORIGINAL_WITH_EMBEDDED_DATA"||!standaloneBuyerOriginalFilenameAllowed(auth.filename)||negative.test(normalized(auth.filename))||! /\.xlsx$/i.test(auth.filename))return null;
  const raw=await readAttachment(auth.path);if(raw.length!==a.bytes||sha(raw)!==a.sha256)return null;
  const format=assertAllowedUpload(raw,auth.filename);if(!format.ok||format.detection?.format!=="XLSX"||format.detection.extensionMismatch)return null;
  const proof=await boundedAttachmentOnlyWorkbookIntent(raw);if(!proof)return null;
  return {...proof,kind:"ATTACHMENT_ONLY_WORKBOOK_REQUEST" as const,organizationId:org,enquiryId,sourceId:src.sourceId,sourceVersion:src.sourceVersion,attachmentId:a.id,sha256:a.sha256,proofDigest:seal([proof.proofDigest,org,enquiryId,src.sourceId,src.sourceVersion,a.id,a.sha256])};
 }catch{return null;}
}
