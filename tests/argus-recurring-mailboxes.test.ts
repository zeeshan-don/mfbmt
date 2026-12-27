import { beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";

const mocks = vi.hoisted(() => ({
  config: { EMAIL_AUTO_SYNC: "true", EMAIL_POLL_INTERVAL_MS: 120_000 },
  activeTenantIds: vi.fn(),
  enqueueJob: vi.fn(),
  ensureOpsJobs: vi.fn(),
  runWithTenant: vi.fn(),
  activeEmailProvider: vi.fn(),
  emailAutoSyncEnabled: vi.fn(),
  findMailboxes: vi.fn(),
  findSourcingPolicy: vi.fn(),
  findLearning: vi.fn(),
}));

vi.mock("../src/lib/env", () => ({ env: mocks.config }));
vi.mock("../src/lib/workflow/jobs", () => ({
  activeTenantIds: mocks.activeTenantIds,
  enqueueJob: mocks.enqueueJob,
}));
vi.mock("../src/lib/ops-monitor", () => ({ ensureOpsJobs: mocks.ensureOpsJobs }));
vi.mock("../src/lib/tenant", () => ({ runWithTenant: mocks.runWithTenant }));
vi.mock("../src/lib/email/send", () => ({ activeEmailProvider: mocks.activeEmailProvider }));
vi.mock("../src/lib/email/sync", () => ({ emailAutoSyncEnabled: mocks.emailAutoSyncEnabled }));
vi.mock("../src/lib/db", () => ({
  db: {
    mailboxConnection: { findMany: mocks.findMailboxes },
    sourcingPolicy: { findFirst: mocks.findSourcingPolicy },
    learningEvent: { findFirst: mocks.findLearning },
  },
}));

import { ensureRecurringJobs } from "../src/lib/workflow/recurring";

const now = 1_800_000_060_000;
const plannedTypes = () => mocks.enqueueJob.mock.calls.map(([job]) => job.type);

describe("recurring mailbox planner", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.config.EMAIL_AUTO_SYNC = "true";
    mocks.activeTenantIds.mockResolvedValue(["tenant"]);
    mocks.runWithTenant.mockImplementation((_tenant, fn) => fn());
    mocks.findSourcingPolicy.mockResolvedValue(null);
    mocks.findLearning.mockResolvedValue(null);
    mocks.findMailboxes.mockResolvedValue([]);
    mocks.activeEmailProvider.mockResolvedValue("none");
    mocks.emailAutoSyncEnabled.mockResolvedValue(false);
  });

  it("does not enqueue idle learning work but retains bounded work and mailbox scheduling when due",async()=>{
    mocks.findMailboxes.mockResolvedValue([{status:"CONNECTED"}]);
    await ensureRecurringJobs(now);
    expect(plannedTypes()).toContain(JOB_TYPES.SYNC_EMAIL);
    expect(plannedTypes()).not.toContain(JOB_TYPES.DRAIN_LEARNING);
    mocks.enqueueJob.mockClear();mocks.findLearning.mockResolvedValue({id:"fixture-learning"});
    await ensureRecurringJobs(now+300_000);
    expect(plannedTypes()).toContain(JOB_TYPES.DRAIN_LEARNING);
    expect(plannedTypes()).toContain(JOB_TYPES.SYNC_EMAIL);
    mocks.enqueueJob.mockClear();mocks.findLearning.mockRejectedValue(new Error("fixture temporary database read failure"));
    await ensureRecurringJobs(now+600_000);
    expect(plannedTypes()).toContain(JOB_TYPES.SYNC_EMAIL);
    expect(plannedTypes()).toContain(JOB_TYPES.DRAIN_LEARNING);
  });

  it.each(["CONNECTED", "NEEDS_ATTENTION"])(
    "schedules a %s split mailbox without using the legacy integration",
    async (status) => {
      mocks.findMailboxes.mockResolvedValue([{ status: "DISCONNECTED" }, { status }]);
      await ensureRecurringJobs(now);

      expect(mocks.runWithTenant).toHaveBeenCalledWith(
        { organizationId: "tenant", source: "internal" },
        expect.any(Function),
      );
      expect(mocks.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
        type: JOB_TYPES.SYNC_EMAIL,
        payload: { trigger: "poll" },
        idempotencyKey: `email-sync:${Math.floor(now / mocks.config.EMAIL_POLL_INTERVAL_MS)}`,
        runAfter: new Date(Math.ceil(now / mocks.config.EMAIL_POLL_INTERVAL_MS) * mocks.config.EMAIL_POLL_INTERVAL_MS),
      }));
      expect(plannedTypes()).not.toContain(JOB_TYPES.RENEW_EMAIL_WATCH);
      expect(mocks.activeEmailProvider).not.toHaveBeenCalled();
      expect(mocks.emailAutoSyncEnabled).not.toHaveBeenCalled();
    },
  );

  it("does not fall back to a legacy mailbox if both split mailboxes are disconnected", async () => {
    mocks.findMailboxes.mockResolvedValue([{ status: "DISCONNECTED" }, { status: "DISCONNECTED" }]);
    mocks.activeEmailProvider.mockResolvedValue("microsoft365");
    mocks.emailAutoSyncEnabled.mockResolvedValue(true);
    await ensureRecurringJobs(now);

    expect(plannedTypes()).not.toContain(JOB_TYPES.SYNC_EMAIL);
    expect(plannedTypes()).not.toContain(JOB_TYPES.RENEW_EMAIL_WATCH);
    expect(mocks.activeEmailProvider).not.toHaveBeenCalled();
  });

  it("preserves polling and watch renewal for a legacy mailbox", async () => {
    mocks.activeEmailProvider.mockResolvedValue("microsoft365");
    mocks.emailAutoSyncEnabled.mockResolvedValue(true);
    await ensureRecurringJobs(now);

    expect(plannedTypes()).toContain(JOB_TYPES.SYNC_EMAIL);
    expect(plannedTypes()).toContain(JOB_TYPES.RENEW_EMAIL_WATCH);
  });

  it("continues to respect a paused legacy Outlook mailbox", async () => {
    mocks.activeEmailProvider.mockResolvedValue("microsoft365");
    await ensureRecurringJobs(now);

    expect(plannedTypes()).not.toContain(JOB_TYPES.SYNC_EMAIL);
    expect(plannedTypes()).not.toContain(JOB_TYPES.RENEW_EMAIL_WATCH);
  });

  it("respects the deployment-level pause even for a connected split mailbox", async () => {
    mocks.config.EMAIL_AUTO_SYNC = "false";
    mocks.findMailboxes.mockResolvedValue([{ status: "CONNECTED" }]);
    await ensureRecurringJobs(now);

    expect(plannedTypes()).not.toContain(JOB_TYPES.SYNC_EMAIL);
    expect(plannedTypes()).not.toContain(JOB_TYPES.RENEW_EMAIL_WATCH);
    expect(mocks.activeEmailProvider).not.toHaveBeenCalled();
  });
});
