import Link from "next/link";
import { canViewPlatformCosts, requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { ROUTINE_ALERT_TYPES } from "@/lib/audit";
import { AppSidebar, MobileNav, MobileTabBar } from "@/components/nav";
import { AskArgusLauncher } from "@/components/ask-argus-launcher";
import { ThemeToggle } from "@/components/theme-toggle";
import { RealtimeRefresh } from "@/components/realtime-refresh";
import { readWorkspaceAutomationReadiness } from "@/lib/automation/workspaceReadiness";
import { AutomationStatusPill } from "@/components/automation-status-pill";
import { canManageWorkspaceAutomation, getWorkspaceAutomationConfig } from "@/lib/automation/workspaceControls";
import { isDemoMode } from "@/lib/env";
import { ownerPendingApprovals } from "@/lib/automation/ownerWorkspaceStatus";
import { workerLiveness, type WorkerLiveness } from "@/lib/workflow/jobs";
import { timeAgo } from "@/lib/format";
import { LogOut } from "lucide-react";
import { logoutAction } from "../logout-action";

export const dynamic = "force-dynamic";

function AutomationStatus({
  worker,
  timeZone,
  beingSourced,
}: {
  worker: WorkerLiveness;
  timeZone?: string;
  beingSourced: number;
}) {
  const active = worker.status === "HEALTHY";
  const stale = worker.status === "STALE";
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
      <span className="inline-flex items-center gap-1.5">
        <span
          className={`h-1.5 w-1.5 rounded-full ${active ? "bg-ok" : stale ? "bg-warn" : "bg-line"}`}
          aria-hidden
        />
        <span className={active ? "text-soft" : stale ? "text-warn" : "text-muted"}>
          {active ? "Background worker responding" : stale ? "Background worker not responding" : "Background worker not started"}
        </span>
      </span>
      {worker.lastSeenAt ? (
        <span className="hidden sm:inline">· Last checked {timeAgo(worker.lastSeenAt, timeZone)}</span>
      ) : null}
      {beingSourced > 0 ? <span>· {beingSourced} being sourced</span> : null}
    </span>
  );
}

export default async function AppLayout({ children, modal }: { children: React.ReactNode; modal: React.ReactNode }) {
  const user = await requireUser();
  const [organization, unread, worker, beingSourced, pendingApprovals, automationConfig, automationReadiness] = await Promise.all([
    db.organization.findUnique({ where: { id: user.organizationId } }),
    db.notification.count({
      where: {
        isRead: false,
        type: { notIn: [...ROUTINE_ALERT_TYPES] },
        ...(user.role === "OWNER" ? {} : { userId: user.id }),
      },
    }),
    workerLiveness(),
    db.enquiryItem.count({
      where: { sourcingStatus: { in: ["QUEUED", "SEARCHING"] }, enquiry: { archivedAt: null } },
    }),
    user.role === "OWNER" ? ownerPendingApprovals(user.organizationId).then(p=>p.total) : Promise.resolve(0),
    getWorkspaceAutomationConfig(user.organizationId),
    readWorkspaceAutomationReadiness(user),
  ]);

  return (
    <div className="flex min-h-screen bg-bg">
      <RealtimeRefresh organizationId={user.organizationId} />
      <AppSidebar
        orgName={organization?.name ?? "Trading workspace"}
        role={user.role}
        isDemo={isDemoMode}
        platformAdmin={canViewPlatformCosts(user)}
        pendingApprovals={pendingApprovals}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 border-b border-line bg-bg/90 backdrop-blur">
          <div className="flex h-14 items-center justify-between gap-3 px-4 sm:px-6">
            <div className="flex min-w-0 items-center gap-3 lg:hidden">
              <Link href="/" className="argus-wordmark shrink-0 text-[15px]">
                Argus
              </Link>
              <MobileNav
                role={user.role}
                isDemo={isDemoMode}
                platformAdmin={canViewPlatformCosts(user)}
                pendingApprovals={pendingApprovals}
              />
            </div>
            <div className="hidden min-w-0 items-center gap-3 lg:flex">
              <AutomationStatusPill initialConfig={automationConfig} readiness={automationReadiness} canManage={canManageWorkspaceAutomation(user)} />
              <AutomationStatus worker={worker} timeZone={user.organizationTimezone} beingSourced={beingSourced} />
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Link
                href="/activity#notifications"
                className="relative inline-flex h-8 items-center gap-1.5 rounded-control border border-line bg-surface px-2.5 text-xs text-soft transition-colors hover:bg-elevated hover:text-ink"
              >
                Alerts
                {unread > 0 ? (
                  <span className="ml-0.5 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-semibold text-[color:rgb(var(--gold-ink))] tabular">
                    {unread}
                  </span>
                ) : null}
              </Link>
              <ThemeToggle />
              <div className="flex items-center gap-2 border-l border-line pl-2 sm:pl-3">
                <Link href="/account" className="text-right leading-tight hover:text-accent" aria-label="Profile and account">
                  <p className="hidden text-xs font-medium text-ink sm:block">{user.name}</p>
                  <p className="text-[11px] text-muted">{user.role === "OWNER" ? "Owner" : "Staff"}</p>
                </Link>
                <form action={logoutAction}>
                  <button
                    type="submit"
                    aria-label="Sign out"
                    title="Sign out"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-control border border-line bg-surface text-soft transition-colors hover:bg-elevated hover:text-ink"
                  >
                    <LogOut size={14} aria-hidden />
                  </button>
                </form>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-1.5 text-[11px] text-muted lg:hidden">
            <AutomationStatusPill initialConfig={automationConfig} readiness={automationReadiness} canManage={canManageWorkspaceAutomation(user)} />
            <AutomationStatus worker={worker} timeZone={user.organizationTimezone} beingSourced={beingSourced} />
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 pb-24 pt-6 sm:px-6 lg:pb-10 lg:pt-8">{children}</main>
      </div>
      <MobileTabBar role={user.role} pendingApprovals={pendingApprovals} />
      {modal}
      {user.role === "OWNER" ? <AskArgusLauncher /> : null}
    </div>
  );
}
