"use client";

import { useFormStatus } from "react-dom";

type StageInput = string | number | null | undefined;

export type FastenerStage = {
  key?: string;
  label: string;
  done?: boolean;
};

export type FastenerAssemblyProps = {
  stage?: StageInput;
  step?: StageInput;
  current?: StageInput;
  label?: string;
  stepLabel?: string;
  message?: string;
  status?: "running" | "failed" | "stalled" | "done" | "idle";
  failed?: boolean;
  stalled?: boolean;
  completed?: number | string[];
  completedStages?: number | string[];
  stages?: FastenerStage[];
  className?: string;
  "aria-label"?: string;
};

const DEFAULT_STAGES: FastenerStage[] = [
  { key: "ownStock", label: "Own stock" },
  { key: "ownSuppliers", label: "Own suppliers" },
  { key: "webSearch", label: "Web search" },
  { key: "readingPages", label: "Reading pages" },
  { key: "verifying", label: "Verifying" },
];

const NEUTRAL_MESSAGE = "Still working, this can take a few minutes";

function toIndex(input: StageInput): number {
  const s = String(input ?? "").trim().toLowerCase();
  if (!s) return 0;
  if (/own\s*stock|inventory/.test(s)) return 1;
  if (/own\s*supplier|internal/.test(s)) return 2;
  if (/web\s*search/.test(s)) return 3;
  if (/search/.test(s)) return 3;
  if (/read|page|investigat|document/.test(s)) return 4;
  if (/verif|analyz|qualif|follow/.test(s)) return 5;
  const n = Number(s);
  if (!Number.isNaN(n)) return Math.min(5, Math.max(0, Math.round(n)));
  // Research-run status strings.
  if (s === "queued" || s === "planning") return 1;
  if (s === "searching") return 3;
  if (s === "investigating") return 4;
  if (s === "analyzing" || s === "follow_up" || s === "followup") return 5;
  if (s === "completed" || s === "done" || s === "partial") return 5;
  if (s === "failed") return 0;
  return 0;
}

function resolveCompletedCount(props: FastenerAssemblyProps): number {
  const completed = props.completed ?? props.completedStages;
  if (typeof completed === "number") return Math.min(5, Math.max(0, Math.round(completed)));
  if (Array.isArray(completed)) return Math.min(5, Math.max(0, completed.length));
  if (props.stages && props.stages.length > 0) {
    return Math.min(5, props.stages.filter((s) => s.done).length);
  }
  const input = props.stage ?? props.step ?? props.current;
  return toIndex(input);
}

function resolveStages(props: FastenerAssemblyProps): FastenerStage[] {
  if (props.stages && props.stages.length > 0) return props.stages;
  return DEFAULT_STAGES;
}

function resolveLabel(props: FastenerAssemblyProps, count: number): string {
  if (props.label) return props.label;
  if (props.stepLabel) return props.stepLabel;
  if (props.message) return props.message;
  const stages = resolveStages(props);
  const input = props.stage ?? props.step ?? props.current;
  if (typeof input === "string") {
    // If it matches a known stage label, use it.
    const match = stages.find(
      (s) => s.key?.toLowerCase() === String(input).toLowerCase() || s.label.toLowerCase() === String(input).toLowerCase(),
    );
    if (match) return match.label;
    // Research status strings -> friendly label.
    const s = input.toLowerCase();
    if (s === "queued") return "Queued";
    if (s === "planning") return "Planning the research";
    if (s === "searching") return "Searching connected sources";
    if (s === "investigating") return "Reading supplier websites";
    if (s === "analyzing") return "Qualifying supplier evidence";
    if (s === "follow_up" || s === "followup") return "Searching unresolved gaps";
    if (s === "completed" || s === "done") return "Research complete";
  }
  const idx = Math.min(stages.length - 1, Math.max(0, count - 1));
  return stages[idx]?.label ?? stages[0].label;
}

export function FastenerAssembly(props: FastenerAssemblyProps) {
  const count = resolveCompletedCount(props);
  const stages = resolveStages(props);
  const failed = Boolean(props.failed || props.stalled || props.status === "failed" || props.status === "stalled");
  const done = props.status === "done";
  const label = failed ? NEUTRAL_MESSAGE : resolveLabel(props, count);
  const ariaLabel = props["aria-label"] ?? "Supplier research progress";

  const parts = [
    { key: "bolt", locked: count >= 1, explodedY: -26 },
    { key: "washer", locked: count >= 2, explodedY: -13 },
    { key: "nut", locked: count >= 3, explodedY: 13 },
    { key: "lockNut", locked: count >= 4, explodedY: 26 },
  ];

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={ariaLabel}
      aria-busy={!done}
      className={"fastener-assembly " + (props.className ?? "")}
    >
      <div className="fastener-assembly__animated" aria-hidden>
        <svg
          viewBox="0 0 120 120"
          width="96"
          height="96"
          className="fastener-assembly__svg"
          focusable="false"
        >
          <defs>
            <linearGradient id="fastener-metal" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="rgb(var(--accent2))" stopOpacity="0.9" />
              <stop offset="50%" stopColor="rgb(var(--accent))" stopOpacity="0.7" />
              <stop offset="100%" stopColor="rgb(var(--accent2))" stopOpacity="0.5" />
            </linearGradient>
            <linearGradient id="fastener-metal-dark" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="rgb(var(--ink))" stopOpacity="0.15" />
              <stop offset="100%" stopColor="rgb(var(--muted))" stopOpacity="0.05" />
            </linearGradient>
          </defs>
          {/* Bolt */}
          <g
            className="fastener-part fastener-part--bolt"
            style={{
              transform: `translate(60px, ${parts[0].locked ? 30 : 30 + parts[0].explodedY}px)`,
              transition: "transform 380ms ease",
            }}
          >
            <polygon
              points="-12,-14 12,-14 16,-6 16,6 -16,6 -16,-6"
              fill="url(#fastener-metal)"
              stroke="rgb(var(--accent))"
              strokeWidth="1"
            />
            <rect x="-4" y="6" width="8" height="52" rx="2" fill="url(#fastener-metal)" stroke="rgb(var(--accent))" strokeWidth="1" />
          </g>
          {/* Washer */}
          <g
            className="fastener-part fastener-part--washer"
            style={{
              transform: `translate(60px, ${parts[1].locked ? 44 : 44 + parts[1].explodedY}px)`,
              transition: "transform 380ms ease",
              opacity: count >= 2 ? 1 : 0.35,
            }}
          >
            <circle r="11" fill="none" stroke="rgb(var(--accent2))" strokeWidth="4" />
            <circle r="4" fill="rgb(var(--surface))" stroke="rgb(var(--accent2))" strokeWidth="1" />
          </g>
          {/* Nut */}
          <g
            className="fastener-part fastener-part--nut"
            style={{
              transform: `translate(60px, ${parts[2].locked ? 62 : 62 + parts[2].explodedY}px)`,
              transition: "transform 380ms ease",
              opacity: count >= 3 ? 1 : 0.35,
            }}
          >
            <polygon
              points="0,-10 9,-5 9,5 0,10 -9,5 -9,-5"
              fill="url(#fastener-metal)"
              stroke="rgb(var(--accent))"
              strokeWidth="1"
            />
            <circle r="3.5" fill="rgb(var(--surface))" />
          </g>
          {/* Lock nut */}
          <g
            className="fastener-part fastener-part--locknut"
            style={{
              transform: `translate(60px, ${parts[3].locked ? 80 : 80 + parts[3].explodedY}px)`,
              transition: "transform 380ms ease",
              opacity: count >= 4 ? 1 : 0.35,
            }}
          >
            <polygon
              points="0,-10 9,-5 9,5 0,10 -9,5 -9,-5"
              fill="none"
              stroke="rgb(var(--accent2))"
              strokeWidth="2"
              strokeDasharray="3 2"
            />
          </g>
          {done ? (
            <g transform="translate(60,100)" className="fastener-part fastener-part--done">
              <circle r="8" fill="rgb(var(--ok))" opacity="0.9" />
              <path d="M-3,0 L-1,2.5 L3,-2" stroke="white" strokeWidth="2" fill="none" strokeLinecap="round" />
            </g>
          ) : null}
        </svg>
      </div>
      <div className="fastener-assembly__static" aria-hidden>
        <svg viewBox="0 0 120 120" width="96" height="96" focusable="false">
          <g transform="translate(60,30)">
            <polygon points="-12,-14 12,-14 16,-6 16,6 -16,6 -16,-6" fill="rgb(var(--accent))" opacity="0.8" />
            <rect x="-4" y="6" width="8" height="52" rx="2" fill="rgb(var(--accent))" opacity="0.7" />
          </g>
          <g transform="translate(60,44)">
            <circle r="11" fill="none" stroke="rgb(var(--accent2))" strokeWidth="4" />
          </g>
          <g transform="translate(60,62)">
            <polygon points="0,-10 9,-5 9,5 0,10 -9,5 -9,-5" fill="rgb(var(--accent))" opacity="0.7" />
          </g>
          <g transform="translate(60,80)">
            <polygon points="0,-10 9,-5 9,5 0,10 -9,5 -9,-5" fill="none" stroke="rgb(var(--accent2))" strokeWidth="2" />
          </g>
        </svg>
      </div>
      <p className="fastener-assembly__label">{label}</p>
      <p className="fastener-assembly__meta">
        {failed
          ? NEUTRAL_MESSAGE
          : `${Math.min(count, 5)} of ${stages.length} stages complete`}
      </p>
      <span className="sr-only">
        {ariaLabel}: {label}. {Math.min(count, 5)} of {stages.length} stages complete.
      </span>
    </div>
  );
}

export function HexNutSpinner({ className, label }: { className?: string; label?: string }) {
  return (
    <span
      role="status"
      aria-live="polite"
      aria-label={label ?? "Loading"}
      className={"fastener-hexnut-wrap " + (className ?? "")}
    >
      <svg
        viewBox="0 0 24 24"
        width="18"
        height="18"
        className="fastener-hexnut"
        aria-hidden
        focusable="false"
      >
        <polygon
          points="12,2 20.66,7 20.66,17 12,22 3.34,17 3.34,7"
          fill="none"
          stroke="rgb(var(--accent))"
          strokeWidth="2"
        />
        <circle cx="12" cy="12" r="3" fill="rgb(var(--accent2))" />
      </svg>
      <span className="sr-only">{label ?? "Loading"}</span>
    </span>
  );
}

export function AssistantThinkingLoader() {
  const { pending } = useFormStatus();
  if (!pending) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Orchestrator is thinking"
      className="assistant-thinking pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 rounded-[1.4rem] bg-surface/70 backdrop-blur-md"
    >
      <HexNutSpinner label="Orchestrator is thinking" />
      <p className="flex items-center gap-1.5 text-[12px] font-medium tracking-wide text-soft">
        <span>Orchestrator is thinking</span>
        <span className="thinking-dots" aria-hidden>
          <span>.</span>
          <span>.</span>
          <span>.</span>
        </span>
      </p>
    </div>
  );
}

// Aliases for flexible imports.
export const FastenerAssemblyLoader = FastenerAssembly;
export const FastenerResearchLoader = FastenerAssembly;
export const AssemblyLoader = FastenerAssembly;
export const LongSearchLoader = FastenerAssembly;
export const ResearchLoader = FastenerAssembly;
export const SupplierResearchLoader = FastenerAssembly;
export const FastenerLoader = FastenerAssembly;

export const HexNutLoader = HexNutSpinner;
export const FastenerSpinner = HexNutSpinner;
export const NutSpinner = HexNutSpinner;
export const SmallHexNut = HexNutSpinner;

// Default export for convenience.
export default FastenerAssembly;
