"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ChevronDown, PauseCircle, Settings2, X } from "lucide-react";
import {
  deriveAutomationPillStatus,
  type QueuedAutomationCounts,
  type WorkspaceAutomationConfig,
  type WorkspaceAutomationReadiness,
} from "@/lib/automation/workspaceControlsShared";
import {
  getWorkspaceAutomationLiveCountsAction,
  pauseAllWorkspaceAutomationAction,
} from "@/app/actions/automationControls";

const MODE_LABELS: Record<string, string> = {
  off: "Off",
  approval: "Approval required",
  auto: "Auto",
};

function formatQueuedSummary(counts: QueuedAutomationCounts): string {
  const parts: string[] = [];
  if (counts.queuedEmails > 0) parts.push(`${counts.queuedEmails} unsent email${counts.queuedEmails === 1 ? "" : "s"}`);
  if (counts.queuedNegotiations > 0) {
    parts.push(`${counts.queuedNegotiations} pending counter-offer${counts.queuedNegotiations === 1 ? "" : "s"}`);
  }
  if (counts.queuedSourcingJobs > 0) {
    parts.push(`${counts.queuedSourcingJobs} queued sourcing job${counts.queuedSourcingJobs === 1 ? "" : "s"}`);
  }
  return parts.join(", ");
}

export function AutomationStatusPill({
  initialConfig,
  readiness,
  canManage,
}: {
  initialConfig: WorkspaceAutomationConfig;
  readiness: WorkspaceAutomationReadiness | null;
  canManage: boolean;
}) {
  const router = useRouter();
  const [config, setConfig] = useState<WorkspaceAutomationConfig>(initialConfig);
  const [open, setOpen] = useState(false);
  const [confirmCounts, setConfirmCounts] = useState<QueuedAutomationCounts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setConfig(initialConfig);
  }, [initialConfig]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    function onClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onClickOutside);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onClickOutside);
    };
  }, [open]);

  const pill = deriveAutomationPillStatus(config, readiness);
  const dotClass =
    pill.status === "active"
      ? "bg-ok"
      : (pill.status === "approval" || pill.status === "setup")
        ? "bg-warn"
        : "bg-muted";
  const pillBorderClass =
    pill.status === "active"
      ? "border-ok/30 bg-ok/10 text-ok hover:bg-ok/15"
      : (pill.status === "approval" || pill.status === "setup")
        ? "border-warn/30 bg-warn/10 text-warn hover:bg-warn/15"
        : "border-line bg-surface text-soft hover:bg-elevated hover:text-ink";

  function handlePauseClick() {
    if (!canManage || config.globalPaused || isPending) return;
    setError(null);
    startTransition(async () => {
      const live = await getWorkspaceAutomationLiveCountsAction();
      if (!live.ok) {
        setError(live.error);
        return;
      }
      if (live.counts.totalQueued > 0) {
        setConfirmCounts(live.counts);
        return;
      }
      const res = await pauseAllWorkspaceAutomationAction();
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setConfig(res.config);
      setOpen(false);
      router.refresh();
    });
  }

  function confirmPauseAll() {
    setError(null);
    startTransition(async () => {
      const res = await pauseAllWorkspaceAutomationAction();
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setConfig(res.config);
      setConfirmCounts(null);
      setOpen(false);
      router.refresh();
    });
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`argus-focus inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors ${pillBorderClass}`}
      >
        <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} aria-hidden />
        <span>{pill.label}</span>
        <ChevronDown size={13} aria-hidden className="opacity-70" />
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Workspace automation status"
          className="absolute left-0 top-10 z-40 w-72 rounded-card border border-line bg-surface p-3.5 shadow-lg"
        >
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-line">
            <span className="text-xs font-semibold text-ink">Workspace automation</span>
            {config.globalPaused ? (
              <span className="rounded-full border border-warn/30 bg-warn/10 px-2 py-0.5 text-[10px] font-medium text-warn">
                Paused globally
              </span>
            ) : (
              <span className="rounded-full border border-line px-2 py-0.5 text-[10px] font-medium text-soft">
                {pill.label.replace("Automation: ", "")}
              </span>
            )}
          </div>

          <dl className={`mt-2.5 space-y-2 text-xs ${config.globalPaused ? "opacity-60" : ""}`}>
            <div className="flex items-center justify-between">
              <dt className="text-muted">Sourcing</dt>
              <dd className="font-medium text-ink">{MODE_LABELS[config.sourcing]}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-muted">Mail</dt>
              <dd className="font-medium text-ink">{MODE_LABELS[config.mail]}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-muted">Negotiation</dt>
              <dd className="font-medium text-ink">{MODE_LABELS[config.negotiation]}</dd>
            </div>
          </dl>

          {error ? <p className="mt-2.5 text-[11px] text-danger">{error}</p> : null}

          <div className="mt-3 flex flex-col gap-1.5 border-t border-line pt-2.5">
            <Link
              href="/settings/automation"
              onClick={() => setOpen(false)}
              className="argus-focus inline-flex h-8 items-center justify-center gap-1.5 rounded-control border border-line bg-elevated px-2.5 text-xs font-medium text-ink transition-colors hover:bg-bg"
            >
              <Settings2 size={13} aria-hidden />
              Settings → Automation
            </Link>
            {canManage && !config.globalPaused ? (
              <button
                type="button"
                disabled={isPending}
                onClick={handlePauseClick}
                className="argus-focus inline-flex h-8 items-center justify-center gap-1.5 rounded-control border border-danger/30 bg-danger/10 px-2.5 text-xs font-medium text-danger transition-colors hover:bg-danger/15 disabled:opacity-50"
              >
                <PauseCircle size={13} aria-hidden />
                {isPending ? "Checking queue…" : "Pause all"}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {confirmCounts ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="pill-pause-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-md rounded-card border border-line bg-surface p-5 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2 text-warn">
                <AlertTriangle size={18} aria-hidden />
                <h2 id="pill-pause-modal-title" className="text-sm font-semibold text-ink">
                  Pause all automation?
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setConfirmCounts(null)}
                aria-label="Close"
                className="text-muted hover:text-ink"
              >
                <X size={16} />
              </button>
            </div>
            <p className="mt-2.5 text-xs leading-relaxed text-soft">
              There {confirmCounts.totalQueued === 1 ? "is" : "are"}{" "}
              <strong className="text-ink">{formatQueuedSummary(confirmCounts)}</strong> currently queued. Pausing now
              will halt these unsent items immediately and move them to manual review while preserving your saved
              workflow modes.
            </p>
            {error ? <p className="mt-2 text-xs text-danger">{error}</p> : null}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmCounts(null)}
                className="inline-flex h-8 items-center rounded-control border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-elevated"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isPending}
                onClick={confirmPauseAll}
                className="inline-flex h-8 items-center rounded-control border border-danger/40 bg-danger px-3 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {isPending ? "Pausing…" : "Pause all & halt queued"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
