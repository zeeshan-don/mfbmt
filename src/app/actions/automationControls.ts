"use server";

import { authorize, authorizeOwner } from "@/lib/auth";
import { revalidateOrgPath } from "@/lib/revalidate";
import {
  getQueuedAutomationCounts,
  pauseWorkspaceAutomation,
  saveWorkspaceAutomationConfig,
  type QueuedAutomationCounts,
  type WorkspaceAutomationSaveResult,
  type WorkspaceAutomationUpdateInput,
} from "@/lib/automation/workspaceControls";

export type AutomationControlActionResult =
  | ({ ok: true } & WorkspaceAutomationSaveResult)
  | { ok: false; error: string };

export async function updateWorkspaceAutomationAction(
  input: WorkspaceAutomationUpdateInput,
): Promise<AutomationControlActionResult> {
  const user = await authorizeOwner();
  if (!user) {
    return { ok: false, error: "Only workspace owners can change automation settings." };
  }
  try {
    const result = await saveWorkspaceAutomationConfig(
      input,
      { id: user.id, label: user.name ?? user.email ?? "Owner", role: user.role },
      user.organizationId,
    );
    revalidateOrgPath(user.organizationId, "/settings/automation");
    revalidateOrgPath(user.organizationId, "/settings");
    revalidateOrgPath(user.organizationId, "/");
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not update automation settings." };
  }
}

export async function pauseAllWorkspaceAutomationAction(): Promise<AutomationControlActionResult> {
  const user = await authorizeOwner();
  if (!user) {
    return { ok: false, error: "Only workspace owners can pause automation." };
  }
  try {
    const result = await pauseWorkspaceAutomation(
      { id: user.id, label: user.name ?? user.email ?? "Owner", role: user.role },
      user.organizationId,
    );
    revalidateOrgPath(user.organizationId, "/settings/automation");
    revalidateOrgPath(user.organizationId, "/settings");
    revalidateOrgPath(user.organizationId, "/");
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not pause automation." };
  }
}

export async function getWorkspaceAutomationLiveCountsAction(): Promise<
  { ok: true; counts: QueuedAutomationCounts } | { ok: false; error: string }
> {
  const user = await authorize();
  if (!user) return { ok: false, error: "Sign in required." };
  const counts = await getQueuedAutomationCounts(user.organizationId);
  return { ok: true, counts };
}
