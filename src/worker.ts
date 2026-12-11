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
 *
 * `WORKER_CONCURRENCY` runs several lanes in one process. Claims are atomic
 * (SELECT … FOR UPDATE SKIP LOCKED), so lanes never double-claim a job; raising
 * the value scales throughput on a single container without extra replicas.
 */
const workerId = `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const concurrency = Math.max(1, Math.min(env.WORKER_CONCURRENCY, 16));
let stopping = false;
let activeJobs = 0;
let healthServer: Server | null = null;
let shutDown = false;
const lanePromises: Promise<void>[] = [];
let recurringTimer: NodeJS.Timeout | null = null;

async function shutdown(force = false): Promise<void> {
  if (shutDown) return;
  shutDown = true;
  if (recurringTimer) clearInterval(recurringTimer);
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

async function runLane(index: number): Promise<void> {
  let lastRecurring = 0;
  while (!stopping) {
    let didWork = false;
    activeJobs += 1;
    markWorkerLoop(true);
    try {
      await recordWorkerHeartbeat(workerId, {
        mode: "continuous",
        status: "polling",
        pollMs: env.WORKER_POLL_MS,
        concurrency,
        lane: index,
      });
      didWork = (await runNextJob(workerId)).ran;
      await recordWorkerHeartbeat(workerId, {
        mode: "continuous",
        status: didWork ? "working" : "idle",
        pollMs: env.WORKER_POLL_MS,
        concurrency,
        lane: index,
      });
    } catch (error) {
      console.error(`[worker] lane ${index} loop error`, error instanceof Error ? error.message : error);
      await recordWorkerHeartbeat(workerId, {
        mode: "continuous",
        status: "error",
        pollMs: env.WORKER_POLL_MS,
        concurrency,
        lane: index,
      }).catch(() => undefined);
    } finally {
      activeJobs -= 1;
      markWorkerLoop(activeJobs > 0);
    }
    if (!didWork && !stopping) {
      await new Promise((resolve) => setTimeout(resolve, env.WORKER_POLL_MS));
    }
  }
}

async function main() {
  console.log(`[worker] ${workerId} started, ${concurrency} lane(s), polling every ${env.WORKER_POLL_MS}ms`);
  healthServer = startWorkerHealthServer();

  // Recurring work is planned once a minute by a single coordinator, independent
  // of how many lanes are running, so it is never planned more than once.
  let lastRecurring = Date.now();
  recurringTimer = setInterval(() => {
    if (stopping) return;
    if (Date.now() - lastRecurring < 60_000) return;
    lastRecurring = Date.now();
    void ensureRecurringJobs().catch((error) => {
      console.error("[worker] recurring planning failed", error instanceof Error ? error.message : error);
    });
  }, 1_000);
  // Plan immediately on start.
  void ensureRecurringJobs().catch((error) => {
    console.error("[worker] recurring planning failed", error instanceof Error ? error.message : error);
  });

  for (let i = 0; i < concurrency; i += 1) {
    lanePromises.push(runLane(i));
  }
  await Promise.all(lanePromises);
  console.log("[worker] stopped");
  await shutdown(false);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[worker] ${signal} received, finishing current jobs`);
    stopping = true;
    markWorkerStopping();
    // Give in-flight jobs a bounded window to finish, then release leases.
    setTimeout(() => {
      if (activeJobs > 0) {
        console.warn(`[worker] graceful deadline reached; releasing ${activeJobs} in-flight job(s)`);
        void shutdown(true);
      }
    }, 25_000);
  });
}

main().catch((error) => {
  console.error("[worker] fatal", error);
  markWorkerFatal();
  void shutdown(true);
});