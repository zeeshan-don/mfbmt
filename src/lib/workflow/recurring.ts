import { env } from "../env";
import { activeTenantIds, enqueueJob } from "./jobs";
import { ensureOpsJobs } from "../ops-monitor";
import { runWithTenant } from "../tenant";
import { JOB_TYPES } from "../constants";
import { activeEmailProvider } from "../email/send";
import { emailAutoSyncEnabled } from "../email/sync";

/**
 * Recurring work planner.
 *
 * Shared by both execution strategies so a container worker and a scheduled
 * drain plan exactly the same work:
 *
 *  - continuous: `src/worker.ts` calls this once a minute.
 *  - scheduled: the bounded drain in `./scheduled.ts` calls this per invocation.
 *
 * Every enqueue is idempotent per (organization, idempotencyKey), so calling
 * this every five minutes creates no duplicate jobs — repeated planning resolves
 * to the same rows.
 */
export async function ensureRecurringJobs(now = Date.now()): Promise<void> {
  // Recurring work is planned per active tenant, so each company's mailbox and
  // expired supplier requests are handled with that company's credentials.
  for (const organizationId of await activeTenantIds()) {
    await runWithTenant({ organizationId, source: "internal" }, async () => {
      // The connected mailbox is the source of truth, not EMAIL_INTAKE_PROVIDER:
      // a mailbox connected through OAuth must be polled even when the env flag
      // still says "none".
      const { db } = await import("../db");
      const splitMailboxes = env.EMAIL_AUTO_SYNC === "true"
        ? await db.mailboxConnection.findMany({ select: { status: true } })
        : [];
      const splitMode = splitMailboxes.length > 0;
      const emailProvider = env.EMAIL_AUTO_SYNC === "true" && !splitMode
        ? await activeEmailProvider()
        : "none";
      const shouldPoll = splitMode
        ? splitMailboxes.some(({ status }) => status === "CONNECTED" || status === "NEEDS_ATTENTION")
        : emailProvider !== "none" && (emailProvider !== "microsoft365" || await emailAutoSyncEnabled());
      if (shouldPoll) {
        await enqueueJob({
          type: JOB_TYPES.SYNC_EMAIL,
          payload: { trigger: "poll" },
          idempotencyKey: `email-sync:${Math.floor(now / env.EMAIL_POLL_INTERVAL_MS)}`,
          runAfter: new Date(Math.ceil(now / env.EMAIL_POLL_INTERVAL_MS) * env.EMAIL_POLL_INTERVAL_MS),
          maxAttempts: 3,
        });
        // Split mailbox connections use their independent poll cursors.
        if (!splitMode) {
          await enqueueJob({
            type: JOB_TYPES.RENEW_EMAIL_WATCH,
            payload: {},
            idempotencyKey: `email-watch-renew:${new Date().toISOString().slice(0, 13)}`,
            maxAttempts: 2,
          });
        }
      }
      await enqueueJob({
        type: JOB_TYPES.PURGE_EXPIRED,
        payload: {},
        idempotencyKey: `purge-expired:${new Date().toISOString().slice(0, 13)}`,
        maxAttempts: 1,
      });
      // Learning is materialised from the durable event log by a bounded,
      // idempotent drain. A backlog is worked off across successive runs, and a
      // failed pass simply leaves the events recorded for the next one.
      const learningSlot = Math.floor(now / 300_000);
      await enqueueJob({
        type: JOB_TYPES.DRAIN_LEARNING,
        payload: {},
        idempotencyKey: `learning-drain:${learningSlot}`,
        runAfter: new Date(learningSlot * 300_000),
        maxAttempts: 3,
      });
      // Unattended sourcing: one durable tick per five-minute slot when the
      // organization has opted in by saving a sourcing policy. Enqueues are
      // idempotent, so overlapping workers plan the same tick only once.
      const sourcingPolicy = await db.sourcingPolicy.findFirst({ select: { id: true } }).catch(() => null);
      if (sourcingPolicy) {
        await enqueueJob({
          type: JOB_TYPES.SOURCING_TICK,
          payload: {},
          idempotencyKey: `sourcing-tick:${learningSlot}`,
          runAfter: new Date(learningSlot * 300_000),
          maxAttempts: 3,
        });
      }
    });
  }
  // Operational checks and the daily digest use the same durable queue and keep
  // their own idempotency keys.
  await ensureOpsJobs(now);
}