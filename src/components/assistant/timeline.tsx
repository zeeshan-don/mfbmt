import Link from "next/link";
import { ArrowUpRight, Check, ChevronDown, Clock3, ListChecks, X } from "lucide-react";
import type { AssistantStep } from "@/lib/assistant/engine";

const TONE = {
  EXECUTED: {
    icon: Check,
    wrap: "border-ok/40 bg-ok/10 text-ok",
    label: "Done",
    text: "text-ok",
  },
  FAILED: {
    icon: X,
    wrap: "border-danger/40 bg-danger/10 text-danger",
    label: "Failed",
    text: "text-danger",
  },
  AWAITING_CONFIRMATION: {
    icon: Clock3,
    wrap: "border-warn/40 bg-warn/10 text-warn",
    label: "Waiting for you",
    text: "text-warn",
  },
} as const;

/** Real recorded execution steps only. Nothing here is simulated progress. */
export function AssistantTimeline({ steps }: { steps: AssistantStep[] }) {
  // The page-scoped drawer persists a metadata object, not execution steps.
  // Old or mixed conversations should still render the answer itself.
  const executed = Array.isArray(steps)
    ? steps.filter((step) => step && Object.prototype.hasOwnProperty.call(TONE, step.status))
    : [];
  if (executed.length === 0) return null;
  return (
    <details open className="group mt-3 rounded-card border border-line/70 bg-surface/45">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-[10px] font-medium uppercase tracking-[0.16em] text-muted [&::-webkit-details-marker]:hidden">
        <ListChecks size={13} aria-hidden />
        Execution · {executed.length} {executed.length === 1 ? "step" : "steps"}
        <ChevronDown
          size={13}
          aria-hidden
          className="ml-auto transition-transform duration-200 group-open:rotate-180"
        />
      </summary>
      <ol className="px-4 pb-3.5">
        {executed.map((step, index) => {
          const tone = TONE[step.status];
          const Icon = tone.icon;
          return (
            <li
              key={`${step.tool}-${step.at}-${index}`}
              className="relative flex gap-3 pb-3 last:pb-1"
            >
              {index < executed.length - 1 ? (
                <span
                  aria-hidden
                  className="absolute left-[7px] top-5 h-[calc(100%-0.75rem)] w-px bg-line/80"
                />
              ) : null}
              <span
                aria-hidden
                className={`relative mt-0.5 grid h-[15px] w-[15px] shrink-0 place-items-center rounded-full border ${tone.wrap}`}
              >
                <Icon size={9} strokeWidth={3} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <p className="text-[13px] font-medium leading-5 text-ink">{step.title}</p>
                  <span className={`text-[10px] font-medium uppercase tracking-[0.12em] ${tone.text}`}>
                    {tone.label}
                  </span>
                </div>
                <p className="mt-0.5 whitespace-pre-wrap text-xs leading-relaxed text-soft">
                  {step.summary}
                </p>
                {step.link ? (
                  <Link
                    href={step.link}
                    className="group/link mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline"
                  >
                    View the record
                    <ArrowUpRight
                      size={11}
                      aria-hidden
                      className="transition-transform group-hover/link:-translate-y-px group-hover/link:translate-x-px"
                    />
                  </Link>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </details>
  );
}
