"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Info, PauseCircle, PlayCircle, ShieldCheck, X } from "lucide-react";
import {
  applyAutomationPreset,
  deriveAutomationPreset,
  deriveAutomationPillStatus,
  hasNegotiationMailDependencyWarning,
  type AutomationPreset,
  type QueuedAutomationCounts,
  type SourcingAutomationMode,
  type WorkflowAutomationMode,
  type WorkspaceAutomationConfig,
  type WorkspaceAutomationReadiness,
  type WorkspaceAutomationUpdateInput,
} from "@/lib/automation/workspaceControlsShared";
import {
  getWorkspaceAutomationLiveCountsAction,
  updateWorkspaceAutomationAction,
} from "@/app/actions/automationControls";
import { Badge, Card, Notice } from "@/components/ui";

type PendingModal = {
  title: string;
  body: string;
  confirmLabel: string;
  tone: "warn" | "danger";
  patch: WorkspaceAutomationUpdateInput;
};

const PRESETS: Array<{
  key: Exclude<AutomationPreset, "custom">;
  label: string;
  hint: string;
}> = [
  { key: "manual", label: "Manual", hint: "All workflows off" },
  { key: "approval", label: "Approval mode", hint: "Auto sourcing; Mail & Negotiation require approval" },
  { key: "full", label: "Full autonomy", hint: "Request Auto modes; separate verified permissions still apply" },
];

function formatTimestamp(iso: string | null, timeZone?: string): string {
  if (!iso) return "Not yet updated";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: timeZone || "Asia/Dubai",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function summarizeCounts(counts: QueuedAutomationCounts, scope: "all" | "mail" | "negotiation" | "sourcing"): {
  total: number;
  text: string;
} {
  const parts: string[] = [];
  let total = 0;
  if ((scope === "all" || scope === "mail") && counts.queuedEmails > 0) {
    parts.push(`${counts.queuedEmails} unsent email${counts.queuedEmails === 1 ? "" : "s"}`);
    total += counts.queuedEmails;
  }
  if ((scope === "all" || scope === "negotiation") && counts.queuedNegotiations > 0) {
    parts.push(`${counts.queuedNegotiations} pending counter-offer${counts.queuedNegotiations === 1 ? "" : "s"}`);
    total += counts.queuedNegotiations;
  }
  if ((scope === "all" || scope === "sourcing") && counts.queuedSourcingJobs > 0) {
    parts.push(`${counts.queuedSourcingJobs} queued sourcing job${counts.queuedSourcingJobs === 1 ? "" : "s"}`);
    total += counts.queuedSourcingJobs;
  }
  return { total, text: parts.join(", ") };
}

export function WorkspaceAutomationControls({
  initialConfig,
  initialQueued,
  canEdit,
  timeZone,
  guardrails,
}: {
  initialConfig: WorkspaceAutomationConfig;
  initialQueued: QueuedAutomationCounts;
  canEdit: boolean;
  timeZone?: string;
  guardrails: {
    readiness: WorkspaceAutomationReadiness | null;
    procurementMailboxAddress: string | null;
    ownerApprovalWorkflow: boolean;
  };
}) {
  const router = useRouter();
  const [config, setConfig] = useState<WorkspaceAutomationConfig>(initialConfig);
  const [queued, setQueued] = useState<QueuedAutomationCounts>(initialQueued);
  const [modal, setModal] = useState<PendingModal | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "danger"; message: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    setConfig(initialConfig);
  }, [initialConfig]);

  useEffect(() => {
    setQueued(initialQueued);
  }, [initialQueued]);

  const activePreset = deriveAutomationPreset(config);
  const status = deriveAutomationPillStatus(config, guardrails.readiness);
  const showDependencyWarning = hasNegotiationMailDependencyWarning(config);

  function commitUpdate(patch: WorkspaceAutomationUpdateInput) {
    setFeedback(null);
    startTransition(async () => {
      const res = await updateWorkspaceAutomationAction(patch);
      if (!res.ok) {
        setFeedback({ tone: "danger", message: res.error });
        return;
      }
      setConfig(res.config);
      setQueued(res.queued);
      setModal(null);
      const haltedNote =
        res.halted.totalHalted > 0
          ? ` Halted ${res.halted.totalHalted} queued item${res.halted.totalHalted === 1 ? "" : "s"} immediately.`
          : "";
      setFeedback({ tone: "ok", message: `Automation settings updated.${haltedNote}` });
      router.refresh();
    });
  }

  async function fetchLiveCounts(): Promise<QueuedAutomationCounts> {
    const res = await getWorkspaceAutomationLiveCountsAction();
    if (res.ok) {
      setQueued(res.counts);
      return res.counts;
    }
    return queued;
  }

  function handleGlobalPauseToggle() {
    if (!canEdit || isPending) return;
    if (config.globalPaused) {
      commitUpdate({ globalPaused: false });
      return;
    }
    startTransition(async () => {
      const live = await fetchLiveCounts();
      const summary = summarizeCounts(live, "all");
      if (summary.total > 0) {
        setModal({
          title: "Pause all automation?",
          body: `There ${summary.total === 1 ? "is" : "are"} ${summary.text} currently queued. Pausing now will halt unsent items immediately and move them to manual review while preserving your saved workflow modes.`,
          confirmLabel: "Pause all & halt queued",
          tone: "danger",
          patch: { globalPaused: true },
        });
        return;
      }
      commitUpdate({ globalPaused: true });
    });
  }

  function handlePresetSelect(preset: Exclude<AutomationPreset, "custom">) {
    if (!canEdit || isPending) return;
    const patch = applyAutomationPreset(preset, config.globalPaused);
    if (
      patch.globalPaused === config.globalPaused &&
      patch.sourcing === config.sourcing &&
      patch.mail === config.mail &&
      patch.negotiation === config.negotiation
    ) {
      return;
    }

    if (preset === "full") {
      setModal({
        title: "Enable Full autonomy?",
        body: "Configure automatic sourcing, supplier emails and negotiation, and resume automation if paused. Live sending still requires current verified supplier authorization, commercial terms and limits. Customer quotations and supplier POs require separate owner approvals.",
        confirmLabel: "Enable Full autonomy",
        tone: "warn",
        patch,
      });
      return;
    }

    const turningOffSourcing = config.sourcing === "auto" && patch.sourcing === "off";
    const downgradingMail = config.mail === "auto" && patch.mail !== "auto";
    const downgradingNeg = config.negotiation === "auto" && patch.negotiation !== "auto";

    if (turningOffSourcing || downgradingMail || downgradingNeg) {
      startTransition(async () => {
        const live = await fetchLiveCounts();
        const affectedParts: string[] = [];
        let affectedTotal = 0;
        if (downgradingMail && live.queuedEmails > 0) {
          affectedParts.push(`${live.queuedEmails} unsent email${live.queuedEmails === 1 ? "" : "s"}`);
          affectedTotal += live.queuedEmails;
        }
        if (downgradingNeg && live.queuedNegotiations > 0) {
          affectedParts.push(
            `${live.queuedNegotiations} pending counter-offer${live.queuedNegotiations === 1 ? "" : "s"}`,
          );
          affectedTotal += live.queuedNegotiations;
        }
        if (turningOffSourcing && live.queuedSourcingJobs > 0) {
          affectedParts.push(
            `${live.queuedSourcingJobs} queued sourcing job${live.queuedSourcingJobs === 1 ? "" : "s"}`,
          );
          affectedTotal += live.queuedSourcingJobs;
        }
        if (affectedTotal > 0) {
          setModal({
            title: `Switch to ${preset === "manual" ? "Manual" : "Approval mode"}?`,
            body: `There ${affectedTotal === 1 ? "is" : "are"} ${affectedParts.join(", ")} currently queued. Switching now will halt unsent items immediately and move them to manual review.`,
            confirmLabel: "Apply & halt queued",
            tone: "danger",
            patch,
          });
          return;
        }
        commitUpdate(patch);
      });
      return;
    }

    commitUpdate(patch);
  }

  function handleSourcingChange(mode: SourcingAutomationMode) {
    if (!canEdit || isPending || mode === config.sourcing) return;
    if (mode === "off") {
      startTransition(async () => {
        const live = await fetchLiveCounts();
        const summary = summarizeCounts(live, "sourcing");
        if (summary.total > 0) {
          setModal({
            title: "Turn off Sourcing automation?",
            body: `There ${summary.total === 1 ? "is" : "are"} ${summary.text}. Turning Sourcing off will halt queued sourcing jobs immediately.`,
            confirmLabel: "Turn off & halt",
            tone: "danger",
            patch: { sourcing: "off" },
          });
          return;
        }
        commitUpdate({ sourcing: "off" });
      });
      return;
    }
    commitUpdate({ sourcing: mode });
  }

  function handleMailChange(mode: WorkflowAutomationMode) {
    if (!canEdit || isPending || mode === config.mail) return;
    if (mode === "auto") {
      setModal({
        title: "Set Mail automation to Auto?",
        body: "Configure automatic supplier emails. Live dispatch still requires verified supplier authorization and limits. Customer quotations and supplier POs remain owner-approved.",
        confirmLabel: "Enable Mail Auto",
        tone: "warn",
        patch: { mail: "auto" },
      });
      return;
    }
    if (config.mail === "auto") {
      startTransition(async () => {
        const live = await fetchLiveCounts();
        const summary = summarizeCounts(live, "mail");
        if (summary.total > 0) {
          setModal({
            title: mode === "off" ? "Turn off Mail automation?" : "Move Mail automation to Approval required?",
            body: `There ${summary.total === 1 ? "is" : "are"} ${summary.text} currently queued. Changing this now will halt unsent emails immediately and move them to manual review.`,
            confirmLabel: "Confirm & halt queued",
            tone: "danger",
            patch: { mail: mode },
          });
          return;
        }
        commitUpdate({ mail: mode });
      });
      return;
    }
    commitUpdate({ mail: mode });
  }

  function handleNegotiationChange(mode: WorkflowAutomationMode) {
    if (!canEdit || isPending || mode === config.negotiation) return;
    if (mode === "auto") {
      setModal({
        title: "Set Negotiation automation to Auto?",
        body: "Configure automatic nonbinding counteroffers. They require verified negotiation authorization, actual commercial terms, timing and limits.",
        confirmLabel: "Enable Negotiation Auto",
        tone: "warn",
        patch: { negotiation: "auto" },
      });
      return;
    }
    if (config.negotiation === "auto") {
      startTransition(async () => {
        const live = await fetchLiveCounts();
        const summary = summarizeCounts(live, "negotiation");
        if (summary.total > 0) {
          setModal({
            title: mode === "off" ? "Turn off Negotiation automation?" : "Move Negotiation to Approval required?",
            body: `There ${summary.total === 1 ? "is" : "are"} ${summary.text} currently queued. Changing this now will halt pending counter-offers immediately and move them to manual review.`,
            confirmLabel: "Confirm & halt queued",
            tone: "danger",
            patch: { negotiation: mode },
          });
          return;
        }
        commitUpdate({ negotiation: mode });
      });
      return;
    }
    commitUpdate({ negotiation: mode });
  }

  return (
    <div className="space-y-5">
      {!canEdit ? (
        <Notice tone="info" title="Read-only view">
          You can view active workspace automation modes here. Only workspace owners can pause or change automation
          settings.
        </Notice>
      ) : null}

      {feedback ? (
        <Notice tone={feedback.tone}>{feedback.message}</Notice>
      ) : null}

      {/* 1. Global Kill Switch row at top (separate from preset bar) */}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-ink">Procurement automation</h2>
              <Badge tone={status.status === "active" ? "ok" : "warn"} dot>
                {status.label.replace("Automation: ", "")}
              </Badge>
            </div>
            <p className="text-xs text-muted">
              {config.updatedBy
                ? `Last updated by ${config.updatedBy} · ${formatTimestamp(config.updatedAt, timeZone)}`
                : `Last updated · ${formatTimestamp(config.updatedAt, timeZone)}`}
              {queued.totalQueued > 0
                ? ` · ${queued.totalQueued} queued action${queued.totalQueued === 1 ? "" : "s"}`
                : ""}
            </p>
          </div>
          {canEdit ? (
            <button
              type="button"
              disabled={isPending}
              onClick={handleGlobalPauseToggle}
              className={
                config.globalPaused
                  ? "argus-focus inline-flex h-9 items-center gap-1.5 rounded-control border border-ok/40 bg-ok/15 px-3.5 text-xs font-medium text-ok transition-colors hover:bg-ok/20 disabled:opacity-50"
                  : "argus-focus inline-flex h-9 items-center gap-1.5 rounded-control border border-danger/40 bg-danger/10 px-3.5 text-xs font-medium text-danger transition-colors hover:bg-danger/15 disabled:opacity-50"
              }
            >
              {config.globalPaused ? (
                <>
                  <PlayCircle size={15} aria-hidden />
                  Resume
                </>
              ) : (
                <>
                  <PauseCircle size={15} aria-hidden />
                  Pause all automation
                </>
              )}
            </button>
          ) : null}
        </div>
      </Card>

      {canEdit && !config.globalPaused && status.status === "setup" ? (
        <Notice tone="warn" title="Complete workspace setup">
          Argus is not ready for all automated work. Check connected mailboxes, processing permissions and commercial defaults. Complete{" "}
          <Link href="/settings#pricing" className="underline">your pricing rule</Link>,{" "}
          <Link href="/onboarding#commercial-draft-preparation" className="underline">commercial terms and negotiation timing</Link>, then{" "}
          <Link href="/settings#verified-outreach" className="underline">supplier email authorization</Link>.
        </Notice>
      ) : null}

      {/* 2. Preset bar + Single clean stacked list */}
      <Card>
        <details className="border-b border-line px-5 py-3"><summary className="cursor-pointer text-xs font-semibold text-ink">Advanced operating presets (optional)</summary>
        {/* One-click preset bar directly above the 3 workflow rows */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-elevated/40 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-ink">Preset</span>
            {activePreset === "custom" ? (
              <Badge tone="neutral">Custom</Badge>
            ) : null}
          </div>
          <div
            role="group"
            aria-label="Automation presets"
            className="inline-flex flex-wrap items-center gap-1 rounded-control border border-line bg-bg p-1"
          >
            {PRESETS.map((preset) => {
              const selected = activePreset === preset.key;
              return (
                <button
                  key={preset.key}
                  type="button"
                  disabled={!canEdit || isPending}
                  onClick={() => handlePresetSelect(preset.key)}
                  title={preset.hint}
                  aria-pressed={selected}
                  className={`argus-focus rounded-control px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    selected
                      ? "bg-surface text-ink shadow-xs ring-1 ring-line"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        </details>
        {/* Single clean stacked list for Sourcing, Mail, Negotiation */}
        <div className={`divide-y divide-line transition-opacity ${config.globalPaused ? "opacity-60" : ""}`}>
          {/* Row 1: Sourcing */}
          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-medium text-ink">Sourcing</h3>
                {config.globalPaused ? <Badge tone="warn">Paused globally</Badge> : null}
              </div>
              <p className="text-xs text-muted">
                Discover verified suppliers, match stock coverage, and prepare RFQ shortlists for incoming enquiries.
              </p>
            </div>
            <div
              role="group"
              aria-label="Sourcing automation mode"
              className="inline-flex shrink-0 items-center rounded-control border border-line bg-bg p-0.5"
            >
              {(["off", "auto"] as const).map((mode) => {
                const active = config.sourcing === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    disabled={!canEdit || isPending}
                    onClick={() => handleSourcingChange(mode)}
                    aria-pressed={active}
                    className={`argus-focus rounded-control px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                      active
                        ? "bg-surface text-ink shadow-xs ring-1 ring-line"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    {mode === "off" ? "Off" : "Auto"}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Row 2: Mail */}
          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-medium text-ink">Mail</h3>
                {config.globalPaused ? <Badge tone="warn">Paused globally</Badge> : null}
              </div>
              <p className="text-xs text-muted">
                Send supplier RFQs, clarification questions, and follow-up reminders from your connected procurement
                mailbox.
              </p>
            </div>
            <div
              role="group"
              aria-label="Mail automation mode"
              className="inline-flex shrink-0 items-center rounded-control border border-line bg-bg p-0.5"
            >
              {(
                [
                  { value: "off", label: "Off" },
                  { value: "approval", label: "Approval required" },
                  { value: "auto", label: "Auto" },
                ] as const
              ).map((opt) => {
                const active = config.mail === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={!canEdit || isPending}
                    onClick={() => handleMailChange(opt.value)}
                    aria-pressed={active}
                    className={`argus-focus rounded-control px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                      active
                        ? "bg-surface text-ink shadow-xs ring-1 ring-line"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Row 3: Negotiation */}
          <div className="px-5 py-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-medium text-ink">Negotiation</h3>
                  {config.globalPaused ? <Badge tone="warn">Paused globally</Badge> : null}
                </div>
                <p className="text-xs text-muted">
                  Send structured counter-offers to suppliers within your configured negotiation window and round cap.
                </p>
              </div>
              <div
                role="group"
                aria-label="Negotiation automation mode"
                className="inline-flex shrink-0 items-center rounded-control border border-line bg-bg p-0.5"
              >
                {(
                  [
                    { value: "off", label: "Off" },
                    { value: "approval", label: "Approval required" },
                    { value: "auto", label: "Auto" },
                  ] as const
                ).map((opt) => {
                  const active = config.negotiation === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={!canEdit || isPending}
                      onClick={() => handleNegotiationChange(opt.value)}
                      aria-pressed={active}
                      className={`argus-focus rounded-control px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                        active
                          ? "bg-surface text-ink shadow-xs ring-1 ring-line"
                          : "text-muted hover:text-ink"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {showDependencyWarning ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-control border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn"
              >
                <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
                <span>Negotiation requires Mail automation to send counter-offers.</span>
              </div>
            ) : null}
          </div>
        </div>
      </Card>

      {/* Guardrails & backend prerequisites */}
      <Card>
        <div className="space-y-2.5 px-5 py-4 text-xs text-soft">
          <div className="flex items-center gap-2 font-medium text-ink">
            <ShieldCheck size={15} className="text-accent" aria-hidden />
            Permission and setup checks
          </div>
          <ul className="space-y-1.5">
            <li>Reading authorization: {guardrails.readiness?.reading===true?"Verified":"Not established"}. Model configuration: {guardrails.readiness?.modelConfigured===true?"Present (provider availability not confirmed)":"Incomplete or not verified"}.</li>
            <li className="flex items-start gap-2">
              <CheckCircle2 size={13} className="mt-0.5 shrink-0 text-ok" aria-hidden />
              <span>
                Customer Quotations and Supplier Purchase Orders always remain owner-approval gated
                {guardrails.ownerApprovalWorkflow ? " (OWNER_APPROVAL active)" : ""}.
              </span>
            </li>
            <li className="flex items-start gap-2">
              <Info size={13} className="mt-0.5 shrink-0 text-muted" aria-hidden />
              <span>
                Live supplier email dispatch also requires an active{" "}
                {canEdit ? (
                  <Link href="/settings#verified-outreach" className="text-accent underline hover:opacity-80">
                    Verified supplier outreach authorization
                  </Link>
                ) : (
                  "Verified supplier outreach authorization"
                )}{" "}
                ({guardrails.readiness ? (guardrails.readiness.supplierOutreach ? "Verified" : "Not currently authorized") : "Owner verification required"}) and a connected Procurement mailbox (
                {guardrails.procurementMailboxAddress ?? "Not connected"}).
              </span>
            </li>
            <li>Commercial draft preparation: {guardrails.readiness?.commercialDrafts ? "Authorized" : "Setup or owner verification required"}.{" "}
              {canEdit ? <Link href="/onboarding#commercial-draft-preparation" className="text-accent underline">Review terms</Link> : null}
            </li>
            <li>Nonbinding negotiation: {guardrails.readiness?.supplierNegotiation ? "Authorized" : "Not currently verified"}.
                Unanswered RFQ reminders: {guardrails.readiness?.supplierReminder ? "Authorized" : "Not currently verified"}.</li>
          </ul>
        </div>
      </Card>

      {/* Confirmation Modal */}
      {modal ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="automation-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-md rounded-card border border-line bg-surface p-5 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div className={`flex items-center gap-2 ${modal.tone === "danger" ? "text-danger" : "text-warn"}`}>
                <AlertTriangle size={18} aria-hidden />
                <h2 id="automation-confirm-title" className="text-sm font-semibold text-ink">
                  {modal.title}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setModal(null)}
                aria-label="Close"
                className="text-muted hover:text-ink"
              >
                <X size={16} />
              </button>
            </div>
            <p className="mt-2.5 text-xs leading-relaxed text-soft">{modal.body}</p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={isPending}
                onClick={() => setModal(null)}
                className="inline-flex h-8 items-center rounded-control border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-elevated"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isPending}
                onClick={() => commitUpdate(modal.patch)}
                className={
                  modal.tone === "danger"
                    ? "inline-flex h-8 items-center rounded-control border border-danger/40 bg-danger px-3 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                    : "inline-flex h-8 items-center rounded-control border border-accent/40 bg-accent px-3 text-xs font-medium text-[color:rgb(var(--gold-ink))] hover:opacity-90 disabled:opacity-50"
                }
              >
                {isPending ? "Applying…" : modal.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
