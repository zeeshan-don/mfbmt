import "server-only";
import { nativeSupplierOutreachSetup } from "../procurement/durableOutreachOwner";
import { nativeCommercialPreview } from "../procurement/nativeCommercialConsent";
import { nativeReadingPreview } from "../procurement/existingTenantIntakePolicy";
import { nativeModelPreflight } from "../procurement/modelReadiness";
import type { WorkspaceAutomationReadiness } from "./workspaceControlsShared";

// UI readiness only. Never use this snapshot as dispatch or commercial authority.
// A missing or unverifiable receipt cannot be called active.
export async function readWorkspaceAutomationReadiness(actor: {id:string;organizationId:string;role:string}): Promise<WorkspaceAutomationReadiness|null> {
  if (actor.role !== "OWNER") return null;
  const [outreach,commercial,reading] = await Promise.all([
    nativeSupplierOutreachSetup(actor).catch(() => null),
    nativeCommercialPreview(actor).catch(() => null),
    nativeReadingPreview(actor).catch(() => null),
  ]);
  const valid = outreach?.status === "AUTHORIZED";
  return {
    supplierOutreach:valid,
    supplierNegotiation:valid && outreach.negotiation === true,
    supplierReminder:valid && !!outreach.reminderDelayHours,
    commercialDrafts:commercial?.status === "READY",
    reading:reading?.status==="READY"&&!!reading.sales&&!!reading.procurement,
    modelConfigured:nativeModelPreflight("planner").length===0&&nativeModelPreflight("governor").length===0,
  };
}
