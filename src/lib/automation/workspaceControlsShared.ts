import type { Role } from "../constants";

export const WORKSPACE_AUTOMATION_SETTING_KEY = "workspace.automation.controls.v1";

export type SourcingAutomationMode = "off" | "auto";
export type WorkflowAutomationMode = "off" | "approval" | "auto";
export type AutomationPreset = "manual" | "approval" | "full" | "custom";
export type AutomationPillStatus = "active" | "approval" | "paused" | "setup" | "configured";
export type WorkspaceAutomationReadiness = {
  supplierOutreach: boolean;
  supplierNegotiation: boolean;
  supplierReminder: boolean;
  commercialDrafts: boolean;
  reading?:boolean;
  modelConfigured?:boolean;
};


export type WorkspaceAutomationConfig = {
  globalPaused: boolean;
  sourcing: SourcingAutomationMode;
  mail: WorkflowAutomationMode;
  negotiation: WorkflowAutomationMode;
  updatedBy: string | null;
  updatedAt: string | null;
};

export type WorkspaceAutomationUpdateInput = {
  globalPaused?: boolean;
  sourcing?: SourcingAutomationMode;
  mail?: WorkflowAutomationMode;
  negotiation?: WorkflowAutomationMode;
};

export type QueuedAutomationCounts = {
  queuedEmails: number;
  queuedNegotiations: number;
  queuedSourcingJobs: number;
  totalQueued: number;
};

export type HaltedAutomationCounts = {
  haltedEmails: number;
  haltedNegotiations: number;
  haltedSourcingJobs: number;
  totalHalted: number;
};

export type WorkspaceAutomationSaveResult = {
  config: WorkspaceAutomationConfig;
  preset: AutomationPreset;
  halted: HaltedAutomationCounts;
  queued: QueuedAutomationCounts;
};

export const PRESET_CONFIGS: Record<
  Exclude<AutomationPreset, "custom">,
  { sourcing: SourcingAutomationMode; mail: WorkflowAutomationMode; negotiation: WorkflowAutomationMode }
> = {
  manual: { sourcing: "off", mail: "off", negotiation: "off" },
  approval: { sourcing: "auto", mail: "approval", negotiation: "approval" },
  full: { sourcing: "auto", mail: "auto", negotiation: "auto" },
};

/**
 * Only workspace owners can mutate workspace automation settings.
 * Standard staff/buyers can read the active modes without modifying them.
 */
export function canManageWorkspaceAutomation(user: { role: Role | string } | null | undefined): boolean {
  return user?.role === "OWNER";
}

export function deriveAutomationPreset(
  config: Pick<WorkspaceAutomationConfig, "sourcing" | "mail" | "negotiation">,
): AutomationPreset {
  if (config.sourcing === "off" && config.mail === "off" && config.negotiation === "off") {
    return "manual";
  }
  if (config.sourcing === "auto" && config.mail === "approval" && config.negotiation === "approval") {
    return "approval";
  }
  if (config.sourcing === "auto" && config.mail === "auto" && config.negotiation === "auto") {
    return "full";
  }
  return "custom";
}

export function applyAutomationPreset(
  preset: Exclude<AutomationPreset, "custom">,
  currentGlobalPaused: boolean,
): Pick<WorkspaceAutomationConfig, "globalPaused" | "sourcing" | "mail" | "negotiation"> {
  const target = PRESET_CONFIGS[preset];
  return {
    // Full autonomy explicitly clears globalPaused if currently paused.
    globalPaused: preset === "full" ? false : currentGlobalPaused,
    sourcing: target.sourcing,
    mail: target.mail,
    negotiation: target.negotiation,
  };
}

export function deriveAutomationPillStatus(config: WorkspaceAutomationConfig, readiness?: WorkspaceAutomationReadiness | null): {
  status: AutomationPillStatus;
  label: "Automation: Active" | "Automation: Approval only" | "Automation: Paused" | "Automation: Setup required" | "Automation: Configured";
} {
  if (config.globalPaused || (config.sourcing === "off" && config.mail === "off" && config.negotiation === "off")) {
    return { status: "paused", label: "Automation: Paused" };
  }
  if (config.mail === "auto" || config.negotiation === "auto") {
    if (!readiness) return { status: "configured", label: "Automation: Configured" };
    if (!readiness.supplierOutreach || !readiness.commercialDrafts || readiness.reading===false || readiness.modelConfigured===false ||
        (config.negotiation === "auto" && (config.mail !== "auto" || !readiness.supplierNegotiation))) {
      return { status: "setup", label: "Automation: Setup required" };
    }
    // Stored permissions and configured model presence do not establish provider liveness.
    return { status: "configured", label: "Automation: Configured" };
  }
  if (config.mail === "approval" || config.negotiation === "approval") {
    return { status: "approval", label: "Automation: Approval only" };
  }
  return { status: "configured", label: "Automation: Configured" };
}

export function hasNegotiationMailDependencyWarning(
  config: Pick<WorkspaceAutomationConfig, "mail" | "negotiation">,
): boolean {
  return config.negotiation === "auto" && config.mail === "off";
}
