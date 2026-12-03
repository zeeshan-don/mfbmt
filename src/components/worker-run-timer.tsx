"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Live cadence line for the background worker.
 *
 * A scheduled deployment runs on a cron, so the useful question is "when is the
 * next run?", not just "is it alive". The countdown is computed on the client
 * from a server-provided timestamp: rendering it on the server would hydrate a
 * stale number, and a clock skew between the two would flash a wrong value.
 */
export type WorkerRunTimerProps = {
  mode: "continuous" | "scheduled" | null;
  status: "HEALTHY" | "STALE" | "UNKNOWN";
  /** ISO timestamps, serializable across the server/client boundary. */
  lastSeenAt: string | null;
  nextRunAt: string | null;
  intervalMinutes: number | null;
  pollMs: number | null;
};

function countdown(ms: number): string {
  if (ms <= 0) return "running now";
  const total = Math.ceil(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

function since(ms: number): string {
  if (ms < 1000) return "just now";
  const total = Math.floor(ms / 1000);
  if (total < 60) return `${total}s ago`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${Math.floor(hours / 24)} day${Math.floor(hours / 24) === 1 ? "" : "s"} ago`;
}

export function WorkerRunTimer({
  mode,
  status,
  lastSeenAt,
  nextRunAt,
  intervalMinutes,
  pollMs,
}: WorkerRunTimerProps) {
  const router = useRouter();
  const [now, setNow] = useState<number | null>(null);
  const refreshedFor = useRef<string | null>(null);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const nextRunMs = nextRunAt ? new Date(nextRunAt).getTime() : null;
  const remaining = nextRunMs != null && now != null ? nextRunMs - now : null;

  // When the countdown expires the cron has fired. Pull a fresh render once so
  // "last run" and the next countdown come from the server, not from a guess.
  useEffect(() => {
    if (!nextRunAt || remaining == null || remaining > 0) return;
    if (refreshedFor.current === nextRunAt) return;
    refreshedFor.current = nextRunAt;
    const delay = setTimeout(() => router.refresh(), 4000);
    return () => clearTimeout(delay);
  }, [remaining, nextRunAt, router]);

  const lastSeenMs = lastSeenAt ? new Date(lastSeenAt).getTime() : null;

  // Before mount there is no client clock, so a neutral value is rendered.
  const nextLabel = remaining == null ? "—" : countdown(remaining);
  const lastLabel = now == null || lastSeenMs == null ? "—" : since(now - lastSeenMs);
  const cadence =
    mode === "continuous"
      ? pollMs
        ? `polling every ${Math.max(1, Math.round(pollMs / 1000))}s`
        : "polling continuously"
      : intervalMinutes
        ? `every ${intervalMinutes} min`
        : "on a schedule";

  if (mode === "continuous") {
    return (
      <span className="text-right">
        <span className="block tabular text-ink">{nextLabel === "—" ? "Continuous" : `next poll in ${nextLabel}`}</span>
        <span className="block text-[10px] text-muted">
          {cadence}
          {lastLabel !== "—" ? ` · last seen ${lastLabel}` : ""}
        </span>
      </span>
    );
  }

  return (
    <span className="text-right">
      <span
        className={
          status === "HEALTHY"
            ? "block tabular text-ink"
            : "block tabular text-warn"
        }
      >
        {status === "UNKNOWN" ? "never run" : `next run in ${nextLabel}`}
      </span>
      <span className="block text-[10px] text-muted">
        {cadence}
        {lastLabel !== "—" ? ` · last run ${lastLabel}` : " · no run recorded yet"}
      </span>
    </span>
  );
}
