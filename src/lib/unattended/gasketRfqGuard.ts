import { Prisma } from "@prisma/client";
import { bindRequisitionGasket, type RequisitionGasketSource, type RequisitionGasketLine } from "../intake/boundRequisitionGasket";
import type { StoredHtmlReplyScope } from "../email/inboundBody";
import { parseJson } from "../json";
import { verifyGasketCandidateEvidence } from "./requisitionGasketQualification";
import { formatGasketRfqSpecification, type GasketRfqSnapshot } from "./gasketRfqPresentation";

export type GasketRfqSelectionLine = { lineNo: number; enquiryItemIds: readonly string[] };
type GasketRfqRequest = {
  organizationId: string;
  supplierId: string;
  recipient: string;
  lines: readonly GasketRfqSelectionLine[];
  now: Date;
  frozen?: readonly GasketRfqSnapshot[];
  lockedPermit?: true;
};
const flag = "requisition_appendix_rfq_handoff_missing";
const gasketTitle = /\bgaskets?\b/i;
const requisitionHead = /^(?:PR|requisition)\s+(?:NO\.?|number)\s*$/im;
const appendixHead = /^(?:NPS\s*\/\s*Class|Ring Diameters|Construction)\s*:/im;

function knownRequisitionGasket(description: string, extraction: string | null, sourceKey: string | null, raw: string, messageBody: string | null, summary: string | null) {
  const stored = parseJson<{rowReview?:{flags?:unknown[]};otherSpecs?:{source_technical_appendix?:unknown}} | null>(extraction, null);
  if (Array.isArray(stored?.rowReview?.flags) && stored.rowReview.flags.includes(flag)) return true;
  return gasketTitle.test(description) &&
    (typeof stored?.otherSpecs?.source_technical_appendix === "string" ||
      (!!sourceKey?.includes('"body-schedule"') && [raw,messageBody ?? ""].some(body =>
        requisitionHead.test(body) && appendixHead.test(body))) ||
      parseJson<{bodyVerification?:{requisitionAppendixReconciled?:boolean}}>(summary, {})?.bodyVerification?.requisitionAppendixReconciled === true);
}

/** Read only current selected rows. Persisted metadata only makes an exact
 * proof mandatory; it cannot itself permit supply or fill specification. */
export async function currentGasketRfqSnapshots(client: Prisma.TransactionClient, request: GasketRfqRequest): Promise<GasketRfqSnapshot[] | null> {
  const { organizationId,lines,supplierId,recipient,now,frozen,lockedPermit } = request;
  const ids = lines.flatMap(line => [...line.enquiryItemIds]).sort();
  if (new Set(lines.map(line=>line.lineNo)).size !== lines.length ||
      new Set(ids).size !== ids.length || lines.some(line => !line.enquiryItemIds.length)) return null;
  if (!ids.length) return frozen?.length ? null : [];
  if (lockedPermit) {
    const locks = await client.$queryRaw<{id:string}[]>`SELECT id FROM "EnquiryItem"
      WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(ids)})
      ORDER BY id FOR SHARE`;
    if (locks.length !== ids.length) return null;
  }
  const items = await client.enquiryItem.findMany({
    where: { organizationId, id: { in: ids } },
    select: { id: true, organizationId: true, enquiryId: true, description: true, quantity: true, unit: true,
      sourceKey: true, retiredAt: true, extractedJson: true, specSource: true, specConfirmedAt: true,
      enquiry: { select: { id: true, organizationId: true, channel: true, rawText: true, extractedJson: true, archivedAt: true,
        _count: { select: { attachments: true } },
        Message: { select: { organizationId: true, id: true, enquiryId: true, direction: true, channel: true, body: true,
          bodyRetained: true, bodyTablesJson: true, rawMeta: true, subject: true, _count: { select: { attachments: true } } } } } },
    },
  });
  if (items.length !== ids.length) return null;
  const required = items.filter(item => knownRequisitionGasket(item.description,item.extractedJson,item.sourceKey,
    item.enquiry.rawText,item.enquiry.Message?.body ?? null,item.enquiry.extractedJson));
  if (!required.length) return frozen?.length ? null : [];
  if (lockedPermit) {
    const lockedSuppliers = await client.$queryRaw<{id:string}[]>`SELECT id FROM "Supplier"
      WHERE id = ${supplierId} AND "organizationId" = ${organizationId} FOR SHARE`;
    if (lockedSuppliers.length !== 1) return null;
    await client.$queryRaw`SELECT id FROM "SupplierContact"
      WHERE "supplierId" = ${supplierId} AND "organizationId" = ${organizationId} ORDER BY id FOR SHARE`;
    const pinnedIds = [...new Set(frozen?.flatMap(line => line.members.map(member=>member.evidenceId)) ?? [])].sort();
    if (!pinnedIds.length) return null;
    const lockedEvidence = await client.$queryRaw<{id:string}[]>`SELECT id FROM "SourcingCandidateEvidence"
      WHERE id IN (${Prisma.join(pinnedIds)}) AND "organizationId" = ${organizationId} ORDER BY id FOR SHARE`;
    if (lockedEvidence.length !== pinnedIds.length) return null;
  }
  const [supplier,evidence,excluded] = await Promise.all([
    client.supplier.findFirst({ where: { id:supplierId,organizationId,status:"ACTIVE",doNotContact:false,bouncedAt:null,isDemo:false },
      select: { organizationId:true,id:true,website:true,domain:true,email:true,contacts:{where:{organizationId},select:{email:true},orderBy:[{isPrimary:"desc"},{id:"asc"}]} } }),
    client.sourcingCandidateEvidence.findMany({ where: { organizationId,supplierId,qualified:true,
      enquiryItemId:{in:required.map(item=>item.id)} }, orderBy:[{createdAt:"desc"},{id:"asc"}],
      select: { id:true,organizationId:true,enquiryId:true,enquiryItemId:true,supplierId:true,qualified:true,source:true,evidenceJson:true } }),
    client.excludedContact.findMany({where:{organizationId},select:{identifier:true}}),
  ]);
  if (!supplier) return null;
  const excludedAddresses=new Set(excluded.map(row=>row.identifier.trim().toLowerCase()));
  if([recipient,supplier.email,...supplier.contacts.map(c=>c.email)].some(email=>email&&excludedAddresses.has(email.trim().toLowerCase())))return null;
  const byId = new Map<string, {specificationSha256:string; specification:string; rowBindingSha256:string; evidenceId:string; evidenceFingerprintSha256:string}>();
  for (const item of required) {
    const e = item.enquiry, m = e.Message;
    if (item.retiredAt || item.specConfirmedAt || item.specSource !== "EXTRACTED" || item.organizationId !== organizationId ||
        e.organizationId !== organizationId || e.channel !== "EMAIL" || e.archivedAt ||
        !m?.body || m.organizationId !== organizationId || m.enquiryId !== e.id || !item.sourceKey || item.quantity == null || !item.unit) return null;
    const meta = parseJson<{ authoredRfqTermsVersion?:number;bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean;htmlReplyScope?:StoredHtmlReplyScope }>(m.rawMeta,{})??{};
    const nativeTables = parseJson<unknown>(m.bodyTablesJson, null);
    if (m.bodyTablesJson && !Array.isArray(nativeTables)) return null;
    const source: RequisitionGasketSource = {
      organizationId,enquiryId:e.id,messageId:m.id,body:m.body,enquiryRawText:e.rawText,subject:m.subject,
      channel:m.channel,direction:m.direction,attachmentCount:e._count.attachments+m._count.attachments,
      nativeTableCount:Array.isArray(nativeTables)?nativeTables.length:0,htmlReplyScope:meta.htmlReplyScope,
      completeRetainedBody:m.bodyRetained&&m.body.length<20_000&&meta.authoredRfqTermsVersion===1 &&
        meta.bodyTruncated!==true&&meta.attachmentFetchIncomplete!==true,
    };
    const parsed = parseJson<{procurementEvidence?:RequisitionGasketLine["evidence"]}>(item.extractedJson,{})??{};
    const binding = bindRequisitionGasket(source,{ organizationId,enquiryId:e.id,itemId:item.id,sourceKey:item.sourceKey,
      description:item.description,quantity:item.quantity,unit:item.unit,evidence:parsed.procurementEvidence });
    if (!binding) return null;
    const specification = formatGasketRfqSpecification(binding.requirements);
    if (!specification) return null;
    const pinned = frozen?.flatMap(line=>line.members).find(member=>member.enquiryItemId===item.id);
    if (frozen && !pinned) return null;
    let selected:{id:string;fingerprint:string}|null=null;
    for(const row of evidence){
      if(row.enquiryItemId!==item.id||row.enquiryId!==e.id||(pinned&&pinned.evidenceId!==row.id))continue;
      const verdict=verifyGasketCandidateEvidence({binding,scope:{organizationId,enquiryId:e.id,enquiryItemId:item.id,supplierId,recipient},evidence:row,supplier,now,requirePublishedEvidence:true});
      if(verdict.kind!=="EXACT"||(pinned&&pinned.evidenceFingerprintSha256!==verdict.evidenceFingerprintSha256))continue;
      selected={id:row.id,fingerprint:verdict.evidenceFingerprintSha256}; break;
    }
    if (!selected) return null;
    byId.set(item.id,{specificationSha256:binding.specificationSha256,specification,rowBindingSha256:binding.rowBindingSha256,
      evidenceId:selected.id,evidenceFingerprintSha256:selected.fingerprint});
  }
  const result: GasketRfqSnapshot[] = [];
  for (const line of [...lines].sort((a,b)=>a.lineNo-b.lineNo)) {
    const ordered = [...line.enquiryItemIds].sort();
    const proofs = ordered.map(id=>byId.get(id));
    const first = proofs.find(Boolean);
    if (!first) continue;
    if (proofs.some(proof=>!proof || proof.specificationSha256!==first.specificationSha256 || proof.specification!==first.specification)) return null;
    result.push({lineNo:line.lineNo,specificationSha256:first.specificationSha256,specification:first.specification,
      members:ordered.map(enquiryItemId=>({enquiryItemId,rowBindingSha256:byId.get(enquiryItemId)!.rowBindingSha256,
        evidenceId:byId.get(enquiryItemId)!.evidenceId,
        evidenceFingerprintSha256:byId.get(enquiryItemId)!.evidenceFingerprintSha256}))});
  }
  return frozen && JSON.stringify(frozen)!==JSON.stringify(result)?null:result;
}
