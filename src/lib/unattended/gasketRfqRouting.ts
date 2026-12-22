import type { Prisma } from "@prisma/client";
import { requisitionGasketDiscoveryHeld } from "../intake/requisitionGasketHold";
import { parseJson } from "../json";
import { procurementReadiness } from "../workflow/procurementReadiness";
import { normalizeOutreachEmail } from "./outreachShortlist";
import { currentGasketRfqSnapshots, type GasketRfqSelectionLine } from "./gasketRfqGuard";
import { readGasketRfqSnapshots } from "./gasketRfqPresentation";

const handoff = "requisition_appendix_rfq_handoff_missing";
type ReviewLine = Parameters<typeof procurementReadiness>[0];
type RouteLine = ReviewLine & {id:string;enquiryId:string;lineNo:number};
type GasketOption = {supplierId:string;email:string;evidenceIds:string[]};

export function gasketRfqHandoffOnly(line:ReviewLine):boolean {
  if(!requisitionGasketDiscoveryHeld(line))return false;
  const readiness=procurementReadiness(line);
  const raw=parseJson<{rowReview?:{flags?:unknown};procurementIssues?:unknown}|null>(line.extractedJson,null);
  return readiness.reasons.length===1&&readiness.reasons[0]===handoff&&
    (!Array.isArray(raw?.rowReview?.flags)||raw.rowReview.flags.every(reason=>reason===handoff))&&
    (raw?.procurementIssues===undefined||(Array.isArray(raw.procurementIssues)&&raw.procurementIssues.length===0));
}

/** Recipients come from persisted exact first-party observations only. Treat
 * candidate metadata as lookup keys; the current binder and evidence gate
 * must independently prove both roles before this route exposes a contact. */
export async function currentGasketRfqOptions(client:Prisma.TransactionClient, input:{
  organizationId:string;line:RouteLine;now:Date;pinnedEvidenceIds?:readonly string[];
}):Promise<GasketOption[]> {
  const {organizationId,line,now,pinnedEvidenceIds}=input;
  if(!gasketRfqHandoffOnly(line))return [];
  const [observations, exclusions]=await Promise.all([
    client.sourcingCandidateEvidence.findMany({
      where:{organizationId,enquiryId:line.enquiryId,enquiryItemId:line.id,qualified:true,source:"SEARCH",supplierId:{not:null},
        ...(pinnedEvidenceIds?{id:{in:[...pinnedEvidenceIds]}}:{})},
      select:{id:true,supplierId:true,evidenceJson:true},orderBy:[{createdAt:"desc"},{id:"asc"}],take:50,
    }),
    client.excludedContact.findMany({where:{organizationId},select:{identifier:true}}),
  ]);
  const blocked=new Set(exclusions.map(row=>row.identifier.trim().toLowerCase()));
  const options=new Map<string,GasketOption>();
  for(const row of observations) {
    const p=parseJson<{gasketSkuV1?:{version?:unknown;recipient?:unknown}}|null>(row.evidenceJson,null);
    const email=p?.gasketSkuV1?.version===2&&typeof p.gasketSkuV1.recipient==="string"?normalizeOutreachEmail(p.gasketSkuV1.recipient):null;
    if(!email||!row.supplierId||blocked.has(email)||options.has(row.supplierId)||[...options.values()].some(o=>o.email===email))continue;
    const proof=await currentGasketRfqSnapshots(client,{organizationId,supplierId:row.supplierId,recipient:email,
      lines:[{lineNo:line.lineNo,enquiryItemIds:[line.id]}],now});
    if(proof?.length!==1||proof[0].members.length!==1||proof[0].members[0].enquiryItemId!==line.id||
        (pinnedEvidenceIds&&!pinnedEvidenceIds.includes(proof[0].members[0].evidenceId)))continue;
    options.set(row.supplierId,{supplierId:row.supplierId,email,evidenceIds:[proof[0].members[0].evidenceId]});
  }
  return [...options.values()];
}

/** No hold exception from a stored draft flag. Current exact evidence and
 * frozen recipients/row membership must be rechecked before preflight. */
export async function currentGasketRfqMembers(client:Prisma.TransactionClient,input:{
  organizationId:string;supplierId:string;recipient:string;lines:readonly GasketRfqSelectionLine[];frozen:unknown;now:Date;
}):Promise<Set<string>|null>{
  const frozen=readGasketRfqSnapshots(input.frozen);
  if(!frozen)return null;
  if(!frozen.length)return new Set();
  const proof=await currentGasketRfqSnapshots(client,{...input,frozen});
  return proof?new Set(proof.flatMap(row=>row.members.map(member=>member.enquiryItemId))):null;
}

export function canUseExactGasketRfqLine(line:ReviewLine & {id:string}, exactMembers:ReadonlySet<string>):boolean {
  return procurementReadiness(line).canRequest||(exactMembers.has(line.id)&&gasketRfqHandoffOnly(line));
}
