import { acceptScheduledRun } from "@/lib/workflow/schedule-endpoint";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/**
 * Upper bound for the acknowledgement request *and* its background drain.
 * Hobby with Fluid Compute allows 300s; the drain itself budgets less than this
 * (SCHEDULED_DRAIN_BUDGET_MS) so cleanup and the final heartbeat always fit.
 */
export const maxDuration = 300;

/** External schedulers (cron-job.org) use POST. */
export async function POST(request: Request) {
  return acceptScheduledRun(request);
}

/** Manual operator trigger, kept for the existing operator tooling. */
export async function GET(request: Request) {
  return acceptScheduledRun(request);
}