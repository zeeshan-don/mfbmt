import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { parseJson } from "@/lib/json";
import { listMailboxConnections } from "@/lib/email/mailboxes";
import { STANDING_OUTREACH_POLICY_KEY, standingOutreachPolicySchema } from "@/lib/procurement/durableOutreachGrant";
import { getSourcingPolicy } from "@/lib/unattended/policy";
import {
  canManageWorkspaceAutomation,
  getQueuedAutomationCounts,
  getWorkspaceAutomationConfig,
} from "@/lib/automation/workspaceControls";
import { PageHeader } from "@/components/ui";
import { WorkspaceAutomationControls } from "@/components/workspace-automation-controls";

export const dynamic = "force-dynamic";

export default async function SettingsAutomationPage() {
  const user = await requireUser();
  const canEdit = canManageWorkspaceAutomation(user);

  const [config, queued, policy, standingRow, mailboxes] = await Promise.all([
    getWorkspaceAutomationConfig(user.organizationId),
    getQueuedAutomationCounts(user.organizationId),
    getSourcingPolicy(),
    db.appSetting.findUnique({
      where: { organizationId_key: { organizationId: user.organizationId, key: STANDING_OUTREACH_POLICY_KEY } },
    }),
    listMailboxConnections().catch(() => []),
  ]);

  const parsedGrant = standingRow ? standingOutreachPolicySchema.safeParse(parseJson(standingRow.value, null)) : null;
  const verifiedOutreachActive = Boolean(
    parsedGrant?.success &&
      parsedGrant.data.enabled &&
      (!parsedGrant.data.expiresAt || new Date(parsedGrant.data.expiresAt).getTime() > Date.now()),
  );
  const procurementMailbox =
    mailboxes.find((box) => box.role === "PROCUREMENT" && box.status === "CONNECTED") ?? null;

  return (
    <div className="space-y-6">
      {canEdit ? (
        <div className="flex items-center gap-2 text-[11px] uppercase tracking-wide text-muted">
          <Link href="/settings" className="argus-focus inline-flex min-h-8 items-center gap-1 rounded hover:text-accent">
            <ArrowLeft size={13} aria-hidden /> Settings
          </Link>
          <span aria-hidden>/</span>
          <span className="text-ink">Automation</span>
        </div>
      ) : null}

      <PageHeader
        title="Automation"
        description="Workspace-level controls for supplier sourcing, outbound mail, and negotiation across active enquiries."
      />

      <WorkspaceAutomationControls
        initialConfig={config}
        initialQueued={queued}
        canEdit={canEdit}
        timeZone={user.organizationTimezone}
        guardrails={{
          verifiedOutreachActive,
          procurementMailboxAddress: procurementMailbox?.address ?? null,
          ownerApprovalWorkflow: policy?.commercialWorkflow === "OWNER_APPROVAL",
        }}
      />
    </div>
  );
}
