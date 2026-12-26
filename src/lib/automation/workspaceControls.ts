import { z } from "zod";
import { rawDb } from "../db";
import { requireTenantId } from "../tenant";
import { parseJson, stringifyJson } from "../json";
import {
  DEFAULT_ACTIVE_SOURCING_POLICY,
  getSourcingPolicy,
  type PermissionDecision,
  type SourcingPolicyRecord,
} from "../unattended/policy";
import { sourcingNow } from "../unattended/clock";
import type { Role } from "../constants";
import {
  canManageWorkspaceAutomation,
  WORKSPACE_AUTOMATION_SETTING_KEY,
  deriveAutomationPreset,
  type WorkspaceAutomationConfig,
  type WorkspaceAutomationSaveResult,
  type WorkspaceAutomationUpdateInput,
  type QueuedAutomationCounts,
} from "./workspaceControlsShared";

export * from "./workspaceControlsShared";

const SUPPLIER_MAIL_KINDS = ["RFQ_INITIAL", "RFQ_AMENDMENT", "CLARIFICATION", "REMINDER"] as const;
const SUPPLIER_NEGOTIATION_KINDS = ["NEGOTIATION"] as const;
const SOURCING_JOB_TYPES = ["RUN_SOURCING", "RUN_DEEP_RESEARCH"] as const;

const storedControlsSchema = z.object({
  sourcing: z.enum(["off", "auto"]),
  mail: z.enum(["off", "approval", "auto"]),
  negotiation: z.enum(["off", "approval", "auto"]),
  updatedBy: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
});

function deriveFromLegacyPolicy(policy: SourcingPolicyRecord | null): WorkspaceAutomationConfig {
  if (!policy) {
    return {
      globalPaused: true,
      sourcing: "off",
      mail: "off",
      negotiation: "off",
      updatedBy: null,
      updatedAt: null,
    };
  }
  const mailAuto = policy.outreachEnabled && policy.followUpEnabled;
  const anyEnabled = policy.outreachEnabled || policy.followUpEnabled || policy.negotiationEnabled;
  return {
    globalPaused: Boolean(policy.pausedAt),
    sourcing: anyEnabled ? "auto" : "off",
    mail: mailAuto ? "auto" : policy.outreachEnabled ? "approval" : "off",
    negotiation: policy.negotiationEnabled ? "auto" : "off",
    updatedBy: policy.pausedAt ? (policy.pausedBy ?? policy.updatedById ?? null) : (policy.updatedById ?? null),
    updatedAt: (policy.pausedAt ?? policy.updatedAt)?.toISOString() ?? null,
  };
}

export async function getWorkspaceAutomationConfig(
  organizationId?: string,
): Promise<WorkspaceAutomationConfig> {
  const orgId = organizationId ?? (await requireTenantId());
  const [policy, setting] = await Promise.all([
    organizationId
      ? rawDb.sourcingPolicy
          .findUnique({ where: { organizationId: orgId } })
          .then((row) =>
            row
              ? ({
                  ...row,
                  maxOrderValueAed: row.maxOrderValueAed == null ? null : Number(row.maxOrderValueAed),
                  maxEnquiryExposureAed: row.maxEnquiryExposureAed == null ? null : Number(row.maxEnquiryExposureAed),
                } as unknown as SourcingPolicyRecord)
              : null,
          )
      : getSourcingPolicy(),
    rawDb.appSetting.findUnique({
      where: { organizationId_key: { organizationId: orgId, key: WORKSPACE_AUTOMATION_SETTING_KEY } },
    }),
  ]);

  const parsed = setting ? storedControlsSchema.safeParse(parseJson(setting.value, null)) : null;
  if (parsed?.success) {
    const globalPaused = policy ? Boolean(policy.pausedAt) : true;
    return {
      globalPaused,
      sourcing: parsed.data.sourcing,
      mail: parsed.data.mail,
      negotiation: parsed.data.negotiation,
      updatedBy: parsed.data.updatedBy ?? (globalPaused ? policy?.pausedBy ?? null : null),
      updatedAt: parsed.data.updatedAt ?? policy?.updatedAt?.toISOString() ?? null,
    };
  }

  return deriveFromLegacyPolicy(policy);
}

export async function getQueuedAutomationCounts(organizationId?: string): Promise<QueuedAutomationCounts> {
  const orgId = organizationId ?? (await requireTenantId());
  const [queuedMailMessages, queuedNegotiations, pendingEmailOutbound, queuedSourcingJobs] = await Promise.all([
    rawDb.sourcingMessage.findMany({
      where: {
        organizationId: orgId,
        status: "QUEUED",
        kind: { in: [...SUPPLIER_MAIL_KINDS] },
      },
      select: { id: true, outboundMessageId: true },
    }),
    rawDb.sourcingMessage.count({
      where: {
        organizationId: orgId,
        status: "QUEUED",
        kind: { in: [...SUPPLIER_NEGOTIATION_KINDS] },
      },
    }),
    rawDb.outboundMessage.findMany({
      where: {
        organizationId: orgId,
        status: "PENDING",
        channel: "EMAIL",
        kind: { in: ["SUPPLIER_RFQ", "SUPPLIER_REMINDER", "SUPPLIER_FOLLOW_UP"] },
      },
      select: { id: true },
    }),
    rawDb.backgroundJob.count({
      where: {
        organizationId: orgId,
        status: "QUEUED",
        type: { in: [...SOURCING_JOB_TYPES] },
      },
    }),
  ]);

  const linkedOutboundIds = new Set(
    queuedMailMessages.map((row) => row.outboundMessageId).filter((id): id is string => Boolean(id)),
  );
  const unlinkedPendingEmails = pendingEmailOutbound.filter((row) => !linkedOutboundIds.has(row.id)).length;
  const queuedEmails = queuedMailMessages.length + unlinkedPendingEmails;
  const totalQueued = queuedEmails + queuedNegotiations + queuedSourcingJobs;

  return {
    queuedEmails,
    queuedNegotiations,
    queuedSourcingJobs,
    totalQueued,
  };
}

export function evaluateWorkspaceDispatchMode(
  config: WorkspaceAutomationConfig,
  kind: string,
): PermissionDecision {
  if (config.globalPaused) {
    return { allowed: false, reason: "Workspace automation is paused globally." };
  }
  if (kind === "NEGOTIATION") {
    if (config.negotiation === "off") {
      return { allowed: false, reason: "Workspace negotiation automation is turned off." };
    }
    if (config.negotiation === "approval") {
      return { allowed: false, reason: "Workspace negotiation automation requires approval before sending." };
    }
    if (config.mail !== "auto") {
      return { allowed: false, reason: "Negotiation requires Mail automation to send counter-offers." };
    }
    return { allowed: true };
  }
  if ((SUPPLIER_MAIL_KINDS as readonly string[]).includes(kind)) {
    if (config.mail === "off") {
      return { allowed: false, reason: "Workspace mail automation is turned off." };
    }
    if (config.mail === "approval") {
      return { allowed: false, reason: "Workspace mail automation requires approval before sending." };
    }
    return { allowed: true };
  }
  return { allowed: true };
}

export function evaluateWorkspaceSourcingMode(config: WorkspaceAutomationConfig): PermissionDecision {
  if (config.globalPaused) {
    return { allowed: false, reason: "Workspace automation is paused globally." };
  }
  if (config.sourcing === "off") {
    return { allowed: false, reason: "Workspace sourcing automation is turned off." };
  }
  return { allowed: true };
}

/**
 * Saves workspace automation controls, syncs SourcingPolicy without weakening any
 * commercial approval gates or deterministic safety rules, immediately halts unsent
 * queued items when pausing or turning off/downgrading a workflow, and writes an
 * audit log entry recording updatedBy + updatedAt.
 */
export async function saveWorkspaceAutomationConfig(
  input: WorkspaceAutomationUpdateInput,
  actor: { id?: string | null; label?: string | null; role?: Role | string } = {},
  organizationId?: string,
): Promise<WorkspaceAutomationSaveResult> {
  if (actor.role !== undefined && !canManageWorkspaceAutomation({ role: actor.role })) {
    throw new Error("Only workspace owners can update automation settings.");
  }

  const orgId = organizationId ?? (await requireTenantId());
  const now = sourcingNow();
  const actorLabel = (actor.label?.trim() || "Owner").slice(0, 120);
  const previous = await getWorkspaceAutomationConfig(orgId);

  const next: WorkspaceAutomationConfig = {
    globalPaused: input.globalPaused ?? previous.globalPaused,
    sourcing: input.sourcing ?? previous.sourcing,
    mail: input.mail ?? previous.mail,
    negotiation: input.negotiation ?? previous.negotiation,
    updatedBy: actorLabel,
    updatedAt: now.toISOString(),
  };

  const pausingNow = !previous.globalPaused && next.globalPaused;
  const haltMail = next.globalPaused || (previous.mail !== next.mail && next.mail !== "auto");
  const haltNegotiation = next.globalPaused || (previous.negotiation !== next.negotiation && next.negotiation !== "auto");
  const haltSourcing = next.globalPaused || (previous.sourcing !== next.sourcing && next.sourcing === "off");

  const halted = await rawDb.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${orgId} FOR UPDATE`;
    const org = await tx.organization.findUnique({ where: { id: orgId }, select: { status: true } });
    if (!org) throw new Error("Organization not found.");
    if (org.status !== "ACTIVE" && !next.globalPaused) {
      throw new Error("Suspended or archived organizations cannot resume automation.");
    }

    let policy = await tx.sourcingPolicy.findUnique({ where: { organizationId: orgId } });
    if (!policy) {
      policy = await tx.sourcingPolicy.create({
        data: {
          organizationId: orgId,
          ...DEFAULT_ACTIVE_SOURCING_POLICY,
          outreachEnabled: next.mail === "auto",
          followUpEnabled: next.mail === "auto",
          negotiationEnabled: next.negotiation === "auto",
          pausedAt: next.globalPaused ? now : null,
          pausedBy: next.globalPaused ? actorLabel : null,
          updatedById: actor.id ?? null,
        },
      });
    } else {
      policy = await tx.sourcingPolicy.update({
        where: { id: policy.id },
        data: {
          version: policy.version + 1,
          // Keep saved workflow modes synced to SourcingPolicy while preserving
          // customerQuotingEnabled, purchasingEnabled, commercialWorkflow, margins, and limits.
          outreachEnabled: next.mail === "auto",
          followUpEnabled: next.mail === "auto",
          negotiationEnabled: next.negotiation === "auto",
          pausedAt: next.globalPaused ? (policy.pausedAt ?? now) : null,
          pausedBy: next.globalPaused ? (pausingNow ? actorLabel : (policy.pausedBy ?? actorLabel)) : null,
          updatedById: actor.id ?? policy.updatedById,
        },
      });
    }

    await tx.appSetting.upsert({
      where: { organizationId_key: { organizationId: orgId, key: WORKSPACE_AUTOMATION_SETTING_KEY } },
      create: {
        organizationId: orgId,
        key: WORKSPACE_AUTOMATION_SETTING_KEY,
        value: stringifyJson({
          sourcing: next.sourcing,
          mail: next.mail,
          negotiation: next.negotiation,
          updatedBy: next.updatedBy,
          updatedAt: next.updatedAt,
        }),
      },
      update: {
        value: stringifyJson({
          sourcing: next.sourcing,
          mail: next.mail,
          negotiation: next.negotiation,
          updatedBy: next.updatedBy,
          updatedAt: next.updatedAt,
        }),
      },
    });

    let haltedEmails = 0;
    let haltedNegotiations = 0;
    let haltedSourcingJobs = 0;

    if (haltMail) {
      const reason = next.globalPaused
        ? "Halted: workspace automation paused globally."
        : next.mail === "approval"
          ? "Halted: mail automation moved to approval required."
          : "Halted: mail automation turned off.";
      const mailRows = await tx.sourcingMessage.findMany({
        where: { organizationId: orgId, status: "QUEUED", kind: { in: [...SUPPLIER_MAIL_KINDS] } },
        select: { id: true, outboundMessageId: true },
      });
      if (mailRows.length > 0) {
        const res = await tx.sourcingMessage.updateMany({
          where: { organizationId: orgId, id: { in: mailRows.map((r) => r.id) }, status: "QUEUED" },
          data: { status: "CANCELLED", error: reason },
        });
        haltedEmails += res.count;
      }
      const linkedOutbound = mailRows
        .map((r) => r.outboundMessageId)
        .filter((id): id is string => Boolean(id));
      const pendingOutbound = await tx.outboundMessage.findMany({
        where: {
          organizationId: orgId,
          status: "PENDING",
          channel: "EMAIL",
          OR: [
            { kind: { in: ["SUPPLIER_RFQ", "SUPPLIER_REMINDER", "SUPPLIER_FOLLOW_UP"] } },
            ...(linkedOutbound.length > 0 ? [{ id: { in: linkedOutbound } }] : []),
          ],
        },
        select: { id: true },
      });
      if (pendingOutbound.length > 0) {
        const linkedSet = new Set(linkedOutbound);
        const res = await tx.outboundMessage.updateMany({
          where: { organizationId: orgId, id: { in: pendingOutbound.map((r) => r.id) }, status: "PENDING" },
          data: { status: "CANCELLED", lastError: reason },
        });
        const unlinkedCount = pendingOutbound.filter((r) => !linkedSet.has(r.id)).length;
        haltedEmails += Math.min(res.count, unlinkedCount);
      }
    }

    if (haltNegotiation) {
      const reason = next.globalPaused
        ? "Halted: workspace automation paused globally."
        : next.negotiation === "approval"
          ? "Halted: negotiation automation moved to approval required."
          : "Halted: negotiation automation turned off.";
      const negRows = await tx.sourcingMessage.findMany({
        where: { organizationId: orgId, status: "QUEUED", kind: { in: [...SUPPLIER_NEGOTIATION_KINDS] } },
        select: { id: true, outboundMessageId: true },
      });
      if (negRows.length > 0) {
        const res = await tx.sourcingMessage.updateMany({
          where: { organizationId: orgId, id: { in: negRows.map((r) => r.id) }, status: "QUEUED" },
          data: { status: "CANCELLED", error: reason },
        });
        haltedNegotiations += res.count;
        const linkedOutbound = negRows
          .map((r) => r.outboundMessageId)
          .filter((id): id is string => Boolean(id));
        if (linkedOutbound.length > 0) {
          await tx.outboundMessage.updateMany({
            where: { organizationId: orgId, id: { in: linkedOutbound }, status: "PENDING" },
            data: { status: "CANCELLED", lastError: reason },
          });
        }
      }
    }

    if (haltSourcing) {
      const reason = next.globalPaused
        ? "Halted: workspace automation paused globally."
        : "Halted: sourcing automation turned off.";
      const res = await tx.backgroundJob.updateMany({
        where: {
          organizationId: orgId,
          status: "QUEUED",
          type: { in: [...SOURCING_JOB_TYPES] },
        },
        data: { status: "CANCELLED", lastError: reason },
      });
      haltedSourcingJobs += res.count;
    }

    const totalHalted = haltedEmails + haltedNegotiations + haltedSourcingJobs;

    await tx.auditLog.create({
      data: {
        organizationId: orgId,
        actorId: actor.id ?? null,
        actorLabel,
        action: pausingNow ? "workspace.automation_paused" : "workspace.automation_controls_updated",
        entityType: "SourcingPolicy",
        entityId: policy.id,
        metaJson: stringifyJson({
          previous,
          next,
          preset: deriveAutomationPreset(next),
          halted: { haltedEmails, haltedNegotiations, haltedSourcingJobs, totalHalted },
          updatedBy: next.updatedBy,
          updatedAt: next.updatedAt,
        }),
      },
    });

    return { haltedEmails, haltedNegotiations, haltedSourcingJobs, totalHalted };
  });

  const queued = await getQueuedAutomationCounts(orgId);
  return {
    config: next,
    preset: deriveAutomationPreset(next),
    halted,
    queued,
  };
}

export async function pauseWorkspaceAutomation(
  actor: { id?: string | null; label?: string | null; role?: Role | string } = {},
  organizationId?: string,
): Promise<WorkspaceAutomationSaveResult> {
  return saveWorkspaceAutomationConfig({ globalPaused: true }, actor, organizationId);
}

export async function resumeWorkspaceAutomation(
  actor: { id?: string | null; label?: string | null; role?: Role | string } = {},
  organizationId?: string,
): Promise<WorkspaceAutomationSaveResult> {
  return saveWorkspaceAutomationConfig({ globalPaused: false }, actor, organizationId);
}
