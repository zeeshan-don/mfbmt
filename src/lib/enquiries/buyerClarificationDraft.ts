import { procurementUnit } from "../catalog/procurementUnits";
import { scopeRetainedCustomerEmail, type StoredHtmlReplyScope } from "../email/inboundBody";
import { verifyBodySchedule, verifyNativeBodySchedule } from "../intake/bodyScheduleProof";
import type { ExtractedTable } from "../intake/documents-core";
import { readDemandTable } from "../intake/procurementTable";
import { parseJson } from "../json";
import { buyerSpecificationGap } from "../workflow/buyerSpecificationGap";

type Line = Parameters<typeof buyerSpecificationGap>[0] & {
  id:string; lineNo:number; sourceKey:string|null;
};
type Source = {
  id:string; enquiryId:string|null; organizationId:string; direction:string; channel:string;
  bodyRetained:boolean; body:string|null; bodyTablesJson:string|null; subject:string|null;
  rawMeta:string|null; fromAddress:string;
};
type Request = {
  id:string; organizationId:string; publicRef:string; channel:string; status:string;
  classification:string|null; classificationConfidence:number|null; extractedJson:string|null;
  customerEmail:string|null; archivedAt:Date|null; isDemo:boolean; responseDeadline:Date|null; rawText?:string;
};
type Buyer = { organizationId:string; email:string|null; kind:string };
type Question = {lineId:string;lineNo:number;description:string;question:string};
export type BuyerClarificationDraft = {
  questions:Question[];
  addressable: boolean;
  recipient:string|null;
  subject:string|null;
  body:string|null;
};

const onlySenderIssue = "The source rows were read, but this sender or quotation request still needs confirmation.";
const display=(value:string)=>value.replace(/[\u0000-\u001f\u007f\s]+/g," ").trim();
function email(value:string|null|undefined) {
  const canonical=value?.trim().toLowerCase()??"";
  return /^[a-z0-9][a-z0-9.!#$%&'+/=?^_{}|~-]{0,63}@[a-z0-9][a-z0-9.-]{0,180}\.[a-z]{2,}$/i.test(canonical)
    ? canonical : null;
}

/** Derived internal preview only. No draft or queue write, provider link, send
 * action or routing override. Re-read the retained current cells independently
 * of the displayed row; stale, edited, ambiguous or visually inferred rows
 * must not be converted into buyer requirements. */
function buildProvenBuyerGapDraft(input:{
  enquiry:Request; message:Source|null|undefined; buyer:Buyer|null;
  excluded:boolean; lines:readonly Line[]; now?:Date;
}, keepResearchFirst = false): BuyerClarificationDraft|null {
  const {enquiry, message} = input;
  if (!message || input.excluded || enquiry.isDemo || enquiry.archivedAt || enquiry.channel!=="EMAIL" ||
      !["NEEDS_REVIEW","READY","SOURCING"].includes(enquiry.status) ||
      enquiry.classification!=="RFQ" || (enquiry.classificationConfidence??0)<.65 ||
      enquiry.responseDeadline && enquiry.responseDeadline <= (input.now??new Date()) ||
      message.organizationId!==enquiry.organizationId || message.enquiryId!==enquiry.id ||
      message.direction!=="INBOUND" || message.channel!=="EMAIL" || !message.bodyRetained ||
      !message.body || message.body.length>=20_000) return null;
  const pending=input.lines.flatMap(line=> {
    const gap=buyerSpecificationGap(line);
    return gap?.sourceMessageId===message.id ? [{line,gap}] : [];
  });
  if (!pending.length) return null;
  const evidence=parseJson<{procurement?: {
    bodyVerification?:{method?:string;scope?:string;completeBody?:boolean};
    issues?:unknown; verification?:unknown;
  }}>(enquiry.extractedJson,{}).procurement;
  if (evidence?.bodyVerification?.method!=="original_body_cells" ||
      evidence.bodyVerification.scope!=="source_body_rows_only" || evidence.bodyVerification.completeBody!==true ||
      !Array.isArray(evidence.issues) || evidence.issues.some(issue=>issue!==onlySenderIssue) ||
      !Array.isArray(evidence.verification) || evidence.verification.length) return null;
  const meta=parseJson<{attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;
    bodyTruncated?:boolean;simpleBodyTable?:boolean;htmlReplyScope?:StoredHtmlReplyScope}>(message.rawMeta,{});
  if (meta.attachmentFetchIncomplete||meta.authoredInlineAttachmentAmbiguous||meta.bodyTruncated) return null;
  const scoped=scopeRetainedCustomerEmail(message.body,message.subject,meta.htmlReplyScope);
  if (scoped.ambiguousHtml || scoped.archivedTablesMayContainCurrentDemand) return null;
  const tables=scoped.disregardArchivedTables?[]:parseJson<ExtractedTable[]>(message.bodyTablesJson,[]);
  const proof=tables.length ? verifyNativeBodySchedule(scoped.body,tables,meta.simpleBodyTable===true) : verifyBodySchedule(scoped.body);
  if (proof.kind!=="verified" || proof.unresolvedContext) return null;
  const parsed=readDemandTable(proof.table,true);
  if (!parsed.recognized || parsed.issues.length || parsed.rows.length!==proof.spans.length) return null;
  const rows=new Map(parsed.rows.map((row,i)=>[row.rowNumber,{row,span:proof.spans[i]}]));
  const uniqueLineNos=new Set<number>(),uniqueSpans=new Set<number>(),questions:Array<Question & { researchFirst:boolean }>=[];
  for (const {line,gap} of pending.sort((a,b)=>a.line.lineNo-b.line.lineNo)) {
    const current=rows.get(gap.rowNumber);
    if (!current || current.row.issues.length || display(current.row.description)!==display(line.description) ||
        current.row.quantity!==line.quantity || procurementUnit(current.row.unit)!==procurementUnit(line.unit) ||
        line.sourceKey!==JSON.stringify([message.id,"body-schedule",current.span.from,current.span.to]) ||
        !Number.isSafeInteger(line.lineNo) || line.lineNo <= 0 ||
        uniqueLineNos.has(line.lineNo) || uniqueSpans.has(gap.rowNumber)) return null;
    uniqueLineNos.add(line.lineNo); uniqueSpans.add(gap.rowNumber);
    questions.push({lineId:line.id,lineNo:line.lineNo,description:display(current.row.description),question:gap.question,
      researchFirst:gap.kind==="shellac-container"});
  }
  if (!questions.length || questions.length>25) return null;
  const currentFrom=email(message.fromAddress);
  const addressable=Boolean(currentFrom&&input.buyer?.kind==="CUSTOMER"&&input.buyer.organizationId===enquiry.organizationId&&
    email(input.buyer.email)===currentFrom&&email(enquiry.customerEmail)===currentFrom);
  // For a confirmed buyer's original source line, try workspace wording research
  // before asking about catalogue variants. Identity/order-basis questions remain.
  const ask = questions.filter(q => keepResearchFirst || !addressable || enquiry.rawText!==message.body || !q.researchFirst)
    .map(({researchFirst: _researchFirst,...question})=>question);
  if (!ask.length) return null;
  if (!addressable) return {questions:ask,addressable:false,recipient:null,subject:null,body:null};
  const ref=display(enquiry.publicRef).slice(0,80);
  if (!ref) return null;
  const body=["Hello,","","To quote the right items, could you clarify these lines?",
    "",...ask.map(q=>"Line "+q.lineNo+" ("+q.description+"): "+q.question),
    "","We’ll keep working on the items that are already clear.","","Thank you."].join("\n");
  return {questions:ask,addressable:true,recipient:currentFrom,subject:"Details needed for "+ref,body};
}

export function buildBuyerClarificationDraft(input: Parameters<typeof buildProvenBuyerGapDraft>[0]) {
  return buildProvenBuyerGapDraft(input);
}

/** This trusts only independently re-read current cells and the confirmed
 * buyer route; the derived draft itself is neither created nor sent. */
export function buyerWordingResearchSource(input: Parameters<typeof buildProvenBuyerGapDraft>[0]): boolean {
  const line = input.lines[0];
  return input.lines.length===1 && input.enquiry.rawText===input.message?.body &&
    buyerSpecificationGap(line)?.kind==="shellac-container" &&
    buildProvenBuyerGapDraft(input, true)?.addressable===true;
}