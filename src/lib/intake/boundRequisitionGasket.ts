import {createHash} from "node:crypto";
import {scopeRetainedCustomerEmail,type StoredHtmlReplyScope} from "../email/inboundBody";
import {verifyBodySchedule} from "./bodyScheduleProof";
import {readDemandTable} from "./procurementTable";
import {canonicalRequisitionDecimal} from "./requisitionAppendix";

const sha=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const cmp=(literal:string)=>literal.trim().replace(/\s+/g," ").toUpperCase();

/** Caller must construct this from one tenant-scoped current original email
 * and enquiry, not from a UI request, an editable item note, or a supplier reply. */
export type RequisitionGasketSource={
  organizationId:string;enquiryId:string;messageId:string;body:string;enquiryRawText:string;
  subject?:string|null;channel:string;direction:string;attachmentCount:number;nativeTableCount:number;
  completeRetainedBody:boolean;htmlReplyScope?:StoredHtmlReplyScope;
};
export type RequisitionGasketLine={
  organizationId:string;enquiryId:string;itemId:string;sourceKey:string|null;description:string;quantity:number|null;unit:string|null;
  evidence?:{sourceDocumentId?:string|null;filename?:string;rowNumber?:number;
    otherFields?:Record<string,{value:unknown;hidden?:boolean;mergedFrom?:unknown;formula?:unknown}>};
};

/** Recomputes proof for only the exact current demand row. Saved wording,
 * references and short model-generated descriptions cannot increase authority.
 * The row-binding and specification fingerprints serve different purposes:
 * freeze the exact buyer input vs compare the requirements. This is not an
 * approval, supplier verification or permission to advance the line. */
export function bindRequisitionGasket(source:RequisitionGasketSource,line:RequisitionGasketLine) {
  const evidence=line.evidence;
  if (!source.completeRetainedBody || source.channel!=="EMAIL" || source.direction!=="INBOUND" || !source.messageId ||
      !source.organizationId || !source.enquiryId ||
      source.attachmentCount!==0 || source.nativeTableCount!==0 || !source.body || source.body.length>=20_000 ||
      source.body!==source.enquiryRawText || source.organizationId!==line.organizationId || source.enquiryId!==line.enquiryId ||
      !line.itemId || !evidence || evidence.sourceDocumentId!==source.messageId || evidence.filename!=="Email body") return null;
  const scoped=scopeRetainedCustomerEmail(source.body,source.subject,source.htmlReplyScope);
  if (scoped?.ambiguousHtml || scoped?.hasHistoricalBody) return null;
  const authored=scoped?.body??source.body, proof=verifyBodySchedule(authored);
  if (proof.kind!=="verified" || proof.table.id!=="email-body:requisition:1" || !proof.referenceAppendix ||
      !proof.technicalRequirements || !proof.technicalAppendix || proof.technicalRequirements.size!==proof.spans.length ||
      proof.technicalAppendix.length!==proof.spans.length) return null;
  const spans=[...proof.spans,...proof.technicalAppendix,...proof.referenceAppendix].sort((a,b)=>a.from-b.from);
  const length=authored.replace(/\r\n?/g,"\n").split("\n").length;
  if (spans.some((s,i)=>s.from<1 || s.to<s.from || s.to>length || (i>0 && spans[i-1].to>=s.from))) return null;
  const row=proof.spans.find(v=>JSON.stringify([source.messageId,"body-schedule",v.from,v.to])===line.sourceKey);
  if (!row || !line.sourceKey || row.from!==evidence.rowNumber) return null;
  const appendix=proof.technicalAppendix.find(v=>v.row===row.from);
  const section=proof.technicalRequirements.get(row.from);
  const tableRow=proof.table.rows.find(v=>v.rowNumber===row.from);
  const parsed=readDemandTable(proof.table,true);
  const order=parsed.rows.find(v=>v.rowNumber===row.from);
  if (!appendix || !section || !tableRow || !parsed.recognized || parsed.issues.length || parsed.rows.length!==proof.spans.length ||
      !order || order.issues.length || order.description!==line.description || order.quantity!==line.quantity ||
      !order.unit || order.unit!==line.unit) return null;
  const original=tableRow.cells[3], unitRaw=tableRow.cells[4];
  const quantityDecimal=canonicalRequisitionDecimal(original.replace(/,/g,""));
  if (!quantityDecimal || order.quantity==null || order.quantity<=0 || !Number.isSafeInteger(Math.trunc(order.quantity)) ||
      canonicalRequisitionDecimal(String(order.quantity))!==quantityDecimal || order.fields.unit?.value!==unitRaw) return null;
  const {raw,...requirements}=section;
  const note=[raw.heading,raw.dimensions,raw.rings,raw.construction].join("\n");
  const stored=evidence.otherFields?.["Technical appendix"];
  if (!stored || stored.value!==note || stored.hidden || stored.mergedFrom || stored.formula ||
      order.otherFields?.["Technical appendix"]?.value!==note) return null;
  const version="requisition-gasket-appendix/v1" as const;
  const p=requirements.product, r=requirements.ringDimensions, c=requirements.construction;
  const specificationSha256=sha(JSON.stringify([version,cmp(p.seriesLabel),p.npsInLiteral,p.dnLiteral,p.pressureClassExact,p.facing,
    p.pressureMaxAsWritten===null?null:cmp(p.pressureMaxAsWritten),r.idIn,r.odIn,r.thicknessIn,
    cmp(c.windingStrip.shapeLiteral),cmp(c.windingStrip.materialLiteral),cmp(c.fillerLiteral),
    c.innerRingDesignation,c.outerCenteringRingDesignation,cmp(c.standardLiteral)]));
  const bodySha256=sha(source.body), authoredBodySha256=sha(authored);
  const rowBindingSha256=sha(JSON.stringify([version,source.organizationId,source.enquiryId,line.itemId,source.messageId,
    bodySha256,authoredBodySha256,line.sourceKey,row.from,row.to,appendix.from,appendix.to,quantityDecimal,unitRaw,order.unit,specificationSha256]));
  return {version,bodySha256,authoredBodySha256,sourceDocumentId:source.messageId,rowKey:line.sourceKey,row,
    appendix:{from:appendix.from,to:appendix.to},quantityDecimal,unitRaw,unitNormalized:order.unit,requirements,
    specificationSha256,rowBindingSha256,evidenceOnly:{raw}} as const;
}
export type BoundRequisitionGasket=NonNullable<ReturnType<typeof bindRequisitionGasket>>;
