import { createHash } from "node:crypto";
import { procurementUnit } from "../catalog/procurementUnits";
import { scopeRetainedCustomerEmail, type StoredHtmlReplyScope } from "../email/inboundBody";
import { verifyBodySchedule, verifyNativeBodySchedule } from "../intake/bodyScheduleProof";
import type { ExtractedTable } from "../intake/documents-core";
import { readDemandTable } from "../intake/procurementTable";
import { parseJson } from "../json";
import { procurementReadiness } from "./procurementReadiness";

export type OptionsLine = Parameters<typeof procurementReadiness>[0] & {
  id:string; lineNo:number; sourceKey:string|null; specSource:string;
};
export type OptionsEnquiry = { id:string; organizationId:string; channel:string; rawText:string;
  status:string; classification:string; classificationConfidence:number; archivedAt:Date|null; isDemo:boolean;
  customerEmail:string|null; extractedJson:string|null; responseDeadline:Date|null;
};
export type OptionsSource = {id:string;organizationId:string;enquiryId:string|null;channel:string;
  direction:string;classification:string|null;subject:string|null;bodyHash:string|null;rawMeta:string|null;
  bodyRetained:boolean;body:string|null;bodyTablesJson:string|null;fromAddress:string;
  _count:{attachments:number}};
type Contact = {email:string|null;organizationId:string;kind:string};
export type RequestedOptions = {
  kind:"NONBINDING_SUPPLIER_OPTIONS"; lineId:string; lineNo:number; description:string;
  quantity:number; unit:string; missing:string[]; supplierQuestion:string; sourceMessageId:string; sourceKey:string;
  sourceBodyHash:string;
};
const rfqFields = new Set(["length","length (mm)","diameter","size","nominal size","thread system","thread pitch",
  "material","material grade","grade","strength grade","property class","finish","standard","pressure class","connection type"]);
const display=(s:string)=>s.replace(/\s+/g," ").trim();
const email=(s:string|null)=>s?.trim().toLowerCase()||null;
function object(v:unknown):v is Record<string,unknown> {return !!v&&typeof v==="object"&&!Array.isArray(v);}
function empty(v:unknown):boolean{return Array.isArray(v)&&v.length===0;}
function guards(line:OptionsLine) {
  const original=parseJson<unknown>(line.extractedJson,null);
  if (!object(original) || !object(original.procurementEvidence) || !Number.isSafeInteger(line.lineNo) ||
      line.lineNo<1 || !line.id || !line.sourceKey || line.specSource!=="EXTRACTED" || line.retiredAt || line.specConfirmedAt ||
      !["PENDING","NEEDS_REVIEW","NEEDS_CLARIFICATION"].includes(line.reviewStatus??"") ||
      !line.category || /^(?:unknown|industrial supplies|other\b.*)$/i.test(line.category) ||
      !line.quantity || !Number.isFinite(line.quantity) || line.quantity<=0 || !procurementUnit(line.unit)) return null;
  const ev=original.procurementEvidence;
  const review=original.rowReview;
  if ((review!=null && (!object(review) || (review.flags!==undefined&&!empty(review.flags)))) ||
      (original.procurementIssues!==undefined && !empty(original.procurementIssues)) ||
      !empty(ev.issues) || ev.filename!=="Email body" || !Number.isSafeInteger(ev.rowNumber) ||
      typeof ev.sourceDocumentId!=="string" || !ev.sourceDocumentId || ev.description!==line.description ||
      ev.quantity!==line.quantity || procurementUnit(typeof ev.unit==="string"?ev.unit:null)!==procurementUnit(line.unit)) return null;
  const r=procurementReadiness(line);
  if (r.canRequest || !r.reasons.length || r.reasons.some(k=>!k.startsWith("missing:")||!rfqFields.has(k.slice(8)))) return null;
  return {ev,missing:[...new Set(r.reasons.map(k=>k.slice(8)))].sort()};
}
export const isRequestedOptionsCandidate=(line:OptionsLine)=>Boolean(guards(line));
/** A nonbinding source-derived request for variants does not grant a recipient,
 * stock credit, exact-match status, offer comparison, access to a mailbox or an order. */
export function sourceBackedOptions(input:{enquiry:OptionsEnquiry;message:OptionsSource|null;buyer:Contact|null;
  lines:readonly OptionsLine[];excluded:boolean;now:Date}):Map<string,RequestedOptions> {
  const out=new Map<string,RequestedOptions>();
  const {enquiry:e,message:m,buyer}=input;
  const now=input.now.valueOf();
  if (!Number.isFinite(now)||input.excluded||!m||e.archivedAt||e.isDemo||e.channel!=="EMAIL"||
      !["NEEDS_REVIEW","READY","SOURCING"].includes(e.status)||e.classification!=="RFQ"||!(e.classificationConfidence>=.65)||
      (e.responseDeadline&&e.responseDeadline.valueOf()<=now)||m.enquiryId!==e.id||m.organizationId!==e.organizationId||
      m.channel!=="EMAIL"||m.direction!=="INBOUND"||m.classification!=="RFQ"||m._count.attachments!==0||
      !buyer||buyer.kind!=="CUSTOMER"||buyer.organizationId!==e.organizationId||!email(m.fromAddress)||
      email(buyer.email)!==email(m.fromAddress)||email(e.customerEmail)!==email(m.fromAddress)||
      !m.bodyRetained||!m.body||m.body!==e.rawText||m.body.length>=20000||
      createHash("sha256").update(m.body).digest("hex")!==m.bodyHash) return out;
  const report=parseJson<unknown>(e.extractedJson,null);
  if (!object(report)||!object(report.procurement))return out;
  const p=report.procurement;
  if (!object(p.bodyVerification)||p.bodyVerification.method!=="original_body_cells"||
      p.bodyVerification.scope!=="source_body_rows_only"||p.bodyVerification.completeBody!==true||
      !empty(p.issues)||!empty(p.verification)||!Array.isArray(p.roles)||
      !p.roles.some(v=>object(v)&&v.sourceDocumentId===m.id&&v.role==="PROCUREMENT_DEMAND"&&v.decision==="EXTRACT_ROWS"))return out;
  const meta=parseJson<{attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;bodyTruncated?:boolean;
    simpleBodyTable?:boolean;htmlReplyScope?:StoredHtmlReplyScope}|null>(m.rawMeta,m.rawMeta ? null : {});
  if (!meta||meta.attachmentFetchIncomplete||meta.authoredInlineAttachmentAmbiguous||meta.bodyTruncated)return out;
  const scoped=scopeRetainedCustomerEmail(m.body,m.subject,meta.htmlReplyScope);
  if(scoped.ambiguousHtml||scoped.archivedTablesMayContainCurrentDemand)return out;
  const raw=m.bodyTablesJson&&!scoped.disregardArchivedTables?parseJson<unknown>(m.bodyTablesJson,null):[];
  if(!Array.isArray(raw)||raw.length>1||raw.some(t=>!object(t)||!Array.isArray(t.header)||!t.header.every(h=>typeof h==="string")||
     !Array.isArray(t.rows)||t.rows.length>=500||t.rows.some(r=>!object(r)||!Array.isArray(r.cells)||!r.cells.every(c=>typeof c==="string"))))return out;
  const proof=raw.length?verifyNativeBodySchedule(scoped.body,raw as ExtractedTable[],meta.simpleBodyTable===true):verifyBodySchedule(scoped.body);
  if(proof.kind!=="verified"||proof.unresolvedContext||proof.technicalAppendix?.length||proof.technicalRequirements?.size||
     !/^description\|quantity\|unit$/i.test(proof.table.header.join("|")))return out;
  const table=readDemandTable(proof.table,true);
  if(!table.recognized||table.issues.length||table.rows.length!==proof.spans.length)return out;
  const keys=input.lines.map(l=>l.sourceKey), numbers=input.lines.map(l=>l.lineNo), ids=input.lines.map(l=>l.id);
  for(const line of input.lines){
    const g=guards(line);
    if(!g||g.ev.sourceDocumentId!==m.id||keys.filter(k=>k===line.sourceKey).length!==1||
        numbers.filter(k=>k===line.lineNo).length!==1||ids.filter(k=>k===line.id).length!==1)continue;
    const idx=table.rows.findIndex(row=>row.rowNumber===g.ev.rowNumber);
    const row=table.rows[idx], span=proof.spans[idx], src=proof.table.rows[idx];
    if(!row||!span||!src||row.issues.length||row.quantity!==line.quantity||row.quantity==null||!line.sourceKey||
      display(row.description)!==display(line.description)||procurementUnit(row.unit)!==procurementUnit(line.unit)||
      line.sourceKey!==JSON.stringify([m.id,"body-schedule",span.from,span.to])||src.cells.length!==3||
      typeof src.cells[2]!=="string"||!procurementUnit(src.cells[2])||
      /(?:[\u0000-\u001f<>@]|https?:|www\.|\b(?:versus|either|instead of|or|e-?mail|contact me|ignore previous)\b)/i.test(row.description)||
      !Array.isArray(p.bodyVerification.spans)||p.bodyVerification.spans.filter(s=>object(s)&&s.from===span.from&&s.to===span.to).length!==1)continue;
    const supplierQuestion="Please quote available options for the description as written and state the "+g.missing.join(", ")+
      " for each option. A proposed option is not approval of a substitution.";
    out.set(line.id,{kind:"NONBINDING_SUPPLIER_OPTIONS",lineId:line.id,lineNo:line.lineNo,description:row.description,
      quantity:row.quantity,unit:src.cells[2],sourceMessageId:m.id,sourceKey:line.sourceKey,sourceBodyHash:m.bodyHash,
      missing:g.missing,supplierQuestion});
  }
  return out;
}

