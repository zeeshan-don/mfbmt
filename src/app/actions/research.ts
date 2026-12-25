"use server";

import { RETIRED_PROCUREMENT_REASON } from "@/lib/procurement/retiredWorkflow";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { authorizeOwner } from "@/lib/auth";
import { revalidateOrgPath } from "@/lib/revalidate";
import { writeAudit } from "@/lib/audit";
import { cancelDeepResearchRun } from "@/lib/sourcing/research/engine";

function str(value: FormDataEntryValue | null): string {
  return String(value ?? "").trim();
}

async function ownedRun(runId: string) {
  const run = await db.researchRun.findUnique({
    where: { id: runId },
    include: { enquiryItem: true, candidates: true },
  });
  if (!run) redirect("/sourcing?error=Research+run+not+found");
  return run;
}

export async function startDeepResearchAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/sourcing?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function cancelDeepResearchAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const runId = str(formData.get("runId"));
  const run = await ownedRun(runId);
  await cancelDeepResearchRun(run.id);
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "sourcing.deep_research.cancelled_by_owner",
    entityType: "ResearchRun",
    entityId: run.id,
  });
  revalidateOrgPath(user.organizationId, `/sourcing/${run.enquiryItemId ?? ""}`);
  redirect(`/sourcing/${run.enquiryItemId ?? ""}?deepCancelled=1`);
}

export async function resumeDeepResearchAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/sourcing?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function markResearchCandidateAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const candidateId = str(formData.get("candidateId"));
  const decision = str(formData.get("decision"));
  const candidate = await db.researchCandidate.findUnique({ where: { id: candidateId }, include: { run: true } });
  if (!candidate) redirect("/sourcing?error=Supplier+candidate+not+found");
  // Approval must go through approveResearchCandidateAction, which enforces the
  // technical qualification. This endpoint can only clear or apply the review
  // marker, never bypass a failed/unknown match.
  const status = decision === "IRRELEVANT" ? "IRRELEVANT" : "NEW";
  await db.researchCandidate.update({ where: { id: candidate.id }, data: { status } });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "sourcing.deep_research.candidate_marked",
    entityType: "ResearchCandidate",
    entityId: candidate.id,
    meta: { status, canonicalName: candidate.canonicalName },
  });
  revalidateOrgPath(user.organizationId, `/sourcing/${candidate.run.enquiryItemId ?? ""}`);
  redirect(`/sourcing/${candidate.run.enquiryItemId ?? ""}?deepCandidate=${candidate.id}`);
}

export async function approveResearchCandidateAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/sourcing?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}

export async function createResearchRfqAction(_formData: FormData) {
  const owner=await authorizeOwner();
  if(!owner)redirect("/login");
  redirect("/sourcing?error="+encodeURIComponent(RETIRED_PROCUREMENT_REASON));
}
