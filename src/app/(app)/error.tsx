"use client";

import Link from "next/link";
import { useEffect } from "react";

/**
 * Error boundary for the authenticated app section.
 *
 * Without one, Next.js streams the route's `loading.tsx` skeleton and then, if a
 * server component throws after the shell has been flushed, the suspended
 * boundary is never resolved: the user is left on "Loading…" indefinitely with
 * no error and no way out. This renders the real failure and offers a retry,
 * which re-runs the segment's data fetching.
 *
 * It deliberately does not invent a timeout or retry automatically — it reports
 * what happened and lets the person decide.
 */
export default function AppSectionError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Kept as a console entry (not the styled page) so operational logs stay useful.
    console.error("[app] section failed to render", {
      digest: error.digest ?? null,
      message: error.message,
    });
  }, [error]);

  const isConnection = /connect|pool|timed out|timeout|ECONN|P1001|P2024/i.test(error.message);

  return (
    <div className="space-y-4">
      <div className="rounded-panel border border-danger/40 bg-danger/10 px-4 py-4">
        <h1 className="text-sm font-semibold text-ink">This page could not be loaded</h1>
        <p className="mt-1 text-xs text-soft">
          {isConnection
            ? "The database did not respond in time. Nothing was changed. Try again in a moment."
            : "Something failed while preparing this page. Nothing was changed."}
        </p>
        {error.digest ? (
          <p className="mt-2 font-mono text-[11px] text-muted">Reference: {error.digest}</p>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={reset}
          className="rounded-control bg-accent px-3 py-1.5 text-xs font-medium text-bg transition hover:opacity-90"
        >
          Try again
        </button>
        <Link
          href="/"
          className="rounded-control border border-line px-3 py-1.5 text-xs font-medium text-soft transition hover:text-ink"
        >
          Back to overview
        </Link>
      </div>
    </div>
  );
}
