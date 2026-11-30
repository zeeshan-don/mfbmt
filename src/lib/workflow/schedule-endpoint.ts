import { after, NextResponse } from "next/server";
import { cronOrQStashAuthorized } from "../qstash";
import { env } from "../env";
import { drainScheduledWork, newScheduledInvocationId } from "./scheduled";

const PATH = "/api/cron/process-jobs";

export type ScheduleFn = (task: () => void | Promise<void>) => void;

/**
 * Scheduler entry point, kept out of the route module because a Next.js route
 * file may only export route handlers and segment config.
 *
 * The request is authenticated first, then the drain is registered with
 * Next.js `after()` and the response returns 202 immediately. `after()` runs
 * inside this same function invocation, not as an independent worker, so the
 * drain is bounded by the route's `maxDuration`. A 202 means "accepted", never
 * "work done".
 */
export async function acceptScheduledRun(
  request: Request,
  options: { schedule?: ScheduleFn } = {},
): Promise<Response> {
  const authorization = await cronOrQStashAuthorized(request, PATH);
  if (!authorization.ok) {
    return NextResponse.json({ error: authorization.error }, { status: authorization.status });
  }

  const invocationId = newScheduledInvocationId();
  const schedule = options.schedule ?? after;
  schedule(async () => {
    await drainScheduledWork({ invocationId });
  });

  return NextResponse.json(
    {
      accepted: true,
      invocationId,
      source: authorization.source,
      budgetMs: env.SCHEDULED_DRAIN_BUDGET_MS,
    },
    { status: 202, headers: { "Cache-Control": "no-store" } },
  );
}