import { env, assertProductionConfig } from "./lib/env";
import { db } from "./lib/db";
import { runNextJob } from "./lib/workflow/process";
import { recordWorkerHeartbeat, releaseJobsForWorker } from "./lib/workflow/jobs";
import { ensureRecurringJobs } from "./lib/workflow/recurring";
import {
  markWorkerFatal,
  markWorkerLoop,
  markWorkerStopping,
  startWorkerHealthServer,
} from "./lib/worker-health";
import type { Server } from "node:http";

// Fail closed in production before doing any work.
assertProductionConfig();

/**
 * Long-running background worker. Start with `npm run worker`.
 *
 * Jobs live in the database with a lease, so the web server can restart freely
 * and a crashed worker's jobs are reclaimed instead of lost or double-run.
 */
const workerId = `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
let stopping = false;
let activeJob = false;
let forceTimer: NodeJS.Timeout | null = null;
let healthServer: Server | null = null;
let shutDown = false;

async function shutdown(force = false): Promise<void> {
  if (shutDown) return;
  shutDown = true;
  if (forceTimer) clearTimeout(forceTimer);
  if (force) {
    const released = await releaseJobsForWorker(workerId).catch(() => 0);
    if (released > 0) console.warn(`[worker] released ${released} in-flight job(s) on shutdown`);
  }
  await new Promise<void>((resolve) => {
    if (!healthServer) return resolve();
    healthServer.close(() => resolve());
  });
  await db.$disconnect().catch(() => undefined);
  process.exit(force ? 1 : 0);
}

async function main() {
  console.log(`[worker] ${workerId} started, polling every ${env.WORKER_POLL_MS}ms`);
  healthServer = startWorkerHealthServer();
  let lastRecurring = 0;
  while (!stopping) {
    let didWork = false;
    try {
      markWorkerLoop(false);
      // Durable liveness: the health endpoint and the app shell read this row.
      // `mode` lets liveness apply the right stale threshold for this strategy.
      await recordWorkerHeartbeat(workerId, {
        mode: "continuous",
        status: "polling",
        pollMs: env.WORKER_POLL_MS,
      });
      if (Date.now() - lastRecurring > 60_000) {
        lastRecurring = Date.now();
        await ensureRecurringJobs();
      }
      activeJob = true;
      markWorkerLoop(true);
      didWork = (await runNextJob(workerId)).ran;
      activeJob = false;
      markWorkerLoop(false);
      await recordWorkerHeartbeat(workerId, {
        mode: "continuous",
        status: didWork ? "working" : "idle",
        pollMs: env.WORKER_POLL_MS,
      });
    } catch (error) {
      activeJob = false;
      markWorkerLoop(false);
      console.error("[worker] loop error", error instanceof Error ? error.message : error);
      await recordWorkerHeartbeat(workerId, {
        mode: "continuous",
        status: "error",
        pollMs: env.WORKER_POLL_MS,
      }).catch(() => undefined);
    }
    if (!didWork) {
      await new Promise((resolve) => setTimeout(resolve, env.WORKER_POLL_MS));
    }
  }
  console.log("[worker] stopped");
  await shutdown(false);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[worker] ${signal} received, finishing the current job`);
    stopping = true;
    markWorkerStopping();
    if (!activeJob) {
      void shutdown(false);
      return;
    }
    // Vercel gives a bounded shutdown window. Finish the current handler when
    // possible; after the deadline release it for another worker.
    forceTimer = setTimeout(() => {
      console.warn("[worker] graceful deadline reached; releasing the current job");
      void shutdown(true);
    }, 25_000);
  });
}

main().catch((error) => {
  console.error("[worker] fatal", error);
  markWorkerFatal();
  void shutdown(true);
});
