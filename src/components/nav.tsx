"use client";

import Link, { useLinkStatus } from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import clsx from "clsx";
import type { LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui";
import {
  Activity,
  Archive,
  BadgeCheck,
  BarChart3,
  Boxes,
  Brain,
  Building2,
  ChevronLeft,
  ChevronRight,
  Files,
  Inbox,
  LayoutDashboard,
  Loader2,
  MessagesSquare,
  PackageCheck,
  PlayCircle,
  PlugZap,
  Radar,
  Send,
  Settings,
  ShieldAlert,
  UserRound,
  Users,
} from "lucide-react";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  ownerOnly?: boolean;
  demoOnly?: boolean;
  platformOnly?: boolean;
};

type NavGroup = "primary" | "secondary" | "contextual";

type NavEntry = NavItem & { group?: NavGroup };

const overview: NavEntry = { href: "/", label: "Overview", icon: LayoutDashboard, group: "primary" };

const primaryItems: NavEntry[] = [
  { href: "/enquiries", label: "Enquiries", icon: Inbox, group: "primary" },
  { href: "/approvals", label: "Approvals", icon: BadgeCheck, ownerOnly: true, group: "primary" },
  { href: "/orders", label: "Orders", icon: PackageCheck, group: "primary" },
  { href: "/inventory", label: "Inventory", icon: Boxes, group: "primary" },
  { href: "/suppliers", label: "Suppliers", icon: Building2, group: "primary" },
  { href: "/customers", label: "Customers", icon: Users, group: "primary" },
];

const secondaryItems: NavEntry[] = [
  { href: "/reports", label: "Reports", icon: BarChart3, ownerOnly: true, group: "secondary" },
  { href: "/settings", label: "Settings", icon: Settings, ownerOnly: true, group: "secondary" },
];

const contextualItems: NavEntry[] = [
  { href: "/sourcing", label: "Sourcing", icon: Radar },
  { href: "/suppliers/outreach", label: "Supplier outreach", icon: Send, ownerOnly: true },
  { href: "/suppliers/replies", label: "Supplier replies", icon: MessagesSquare },
  { href: "/quote-tracking", label: "Quote tracking", icon: Files },
  { href: "/price-review", label: "Price review", icon: BarChart3, ownerOnly: true },
  { href: "/anti-commission", label: "Integrity checks", icon: ShieldAlert, ownerOnly: true },
  { href: "/suppliers/negotiations", label: "Negotiations", icon: Archive, ownerOnly: true },
  { href: "/learning", label: "Learning", icon: Brain, ownerOnly: true },
  { href: "/activity", label: "Activity history", icon: Activity },
  { href: "/account", label: "Account", icon: UserRound },
  { href: "/usage", label: "Usage & infrastructure", icon: BarChart3, platformOnly: true },
  { href: "/integrations", label: "Diagnostics & integrations", icon: PlugZap, platformOnly: true },
  { href: "/demo", label: "Demo walkthrough", icon: PlayCircle, demoOnly: true, ownerOnly: true },
];

const items: NavEntry[] = [overview, ...primaryItems, ...secondaryItems, ...contextualItems];
const ownerParents:Record<string,string>={"/sourcing":"/enquiries","/suppliers/outreach":"/suppliers","/suppliers/replies":"/suppliers","/suppliers/negotiations":"/suppliers","/quote-tracking":"/enquiries","/price-review":"/approvals","/anti-commission":"/reports","/learning":"/settings","/activity":"/","/account":"/settings"};

export function visibleNavItems(role: string, isDemo = false, platformAdmin = false) {
  return items.filter(
    (item) => (!item.ownerOnly || role === "OWNER") && (!item.demoOnly || isDemo) && (!item.platformOnly || platformAdmin),
  );
}

function visibleEntries(role: string, isDemo = false, platformAdmin = false) {
  const entries=visibleNavItems(role,isDemo,platformAdmin) as NavEntry[];
  return role==="OWNER"?entries.filter(item=>!!item.group||item.platformOnly||item.demoOnly):entries;
}

function activeItem(pathname: string) {
  const canonicalPath =
    pathname === "/submission"
      ? "/reports"
      : pathname === "/negotiation"
        ? "/suppliers/negotiations"
        : pathname === "/reporting"
          ? "/reports"
          : pathname;
  return items
    .filter((item) =>
      item.href === "/"
        ? canonicalPath === "/"
        : canonicalPath === item.href || canonicalPath.startsWith(`${item.href}/`),
    )
    .sort((a, b) => b.href.length - a.href.length)[0];
}

function NavIcon({ icon: Icon, active }: { icon: NavItem["icon"]; active: boolean }) {
  const { pending } = useLinkStatus();
  if (pending) return <Loader2 size={16} className="animate-spin text-accent" aria-hidden />;
  return <Icon size={16} aria-hidden className={active ? "text-accent" : "text-muted"} />;
}

function NavLinks({
  navItems,
  current,
  pendingApprovals = 0,
}: {
  navItems: NavEntry[];
  current?: string;
  pendingApprovals?: number;
}) {
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      {navItems.map((item) => {
        const active = item.href === current;
        const showCount = item.href === "/approvals" && pendingApprovals > 0;
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            aria-label={showCount ? `${item.label}, ${pendingApprovals} pending` : item.label}
            className="argus-nav-item argus-focus"
          >
            <NavIcon icon={item.icon} active={active} />
            <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <span className="truncate">{item.label}</span>
              {showCount ? (
                <span
                  data-testid="approvals-pending-count"
                  className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[color:rgb(var(--gold-ink))] tabular"
                >
                  {pendingApprovals}
                </span>
              ) : null}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}

const COLLAPSE_KEY = "argus-sidebar-collapsed";

/** Full desktop sidebar with brand, primary/secondary navigation and collapse. */
export function AppSidebar({
  orgName,
  role,
  isDemo = false,
  platformAdmin = false,
  pendingApprovals = 0,
}: {
  orgName: string;
  role: string;
  isDemo?: boolean;
  platformAdmin?: boolean;
  pendingApprovals?: number;
}) {
  const pathname = usePathname();
  const navItems = visibleEntries(role, isDemo, platformAdmin);
  const matched=activeItem(pathname)?.href;
  const current = role==="OWNER"&&matched?ownerParents[matched]??matched:matched;
  const primary = navItems.filter((item) => item.group === "primary" || item.group === "secondary");
  const contextual = navItems.filter((item) => !item.group);
  const currentLabel = navItems.find((item) => item.href === current)?.label ?? "Menu";
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(COLLAPSE_KEY) === "1");
    } catch {
      /* preference is best-effort */
    }
  }, []);

  function toggleCollapsed() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
      } catch {
        /* best-effort */
      }
      return next;
    });
  }

  return (
    <aside
      className={clsx(
        "hidden shrink-0 flex-col border-r border-line bg-surface/80 px-3 py-4 transition-[width] duration-200 ease-out lg:flex",
        collapsed ? "w-[68px]" : "w-60",
      )}
    >
      <div className="mb-6 flex items-center justify-between gap-2 px-1">
        <Link href="/" className="flex min-w-0 items-center gap-2.5" aria-label="Argus overview">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-control border border-accent/30 bg-accent/10 text-accent">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
              <path d="M12 3 4 20h4l4-9 4 9h4L12 3Z" />
              <path d="M8.5 14h7" />
            </svg>
          </span>
          {!collapsed ? (
            <span className="min-w-0">
              <span className="argus-wordmark block text-[15px] leading-none">Argus</span>
              <span className="mt-1 block truncate text-[10px] text-muted">{orgName}</span>
            </span>
          ) : null}
        </Link>
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
          title={collapsed ? "Expand navigation" : "Collapse navigation"}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-control border border-line text-muted hover:bg-elevated hover:text-ink"
        >
          {collapsed ? <ChevronRight size={14} aria-hidden /> : <ChevronLeft size={14} aria-hidden />}
        </button>
      </div>

      {collapsed ? (
        <nav aria-label="Main" className="flex flex-col items-center gap-1">
          {[...primary, ...contextual].map((item) => {
            const active = item.href === current;
            return (
              <Link
                key={item.href}
                href={item.href}
                title={item.label}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                className={clsx(
                  "relative grid h-9 w-9 place-items-center rounded-control transition-colors",
                  active ? "bg-accent/10 text-accent" : "text-muted hover:bg-elevated hover:text-ink",
                )}
              >
                <item.icon size={16} aria-hidden />
                {item.href === "/approvals" && pendingApprovals > 0 ? <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent" aria-hidden /> : null}
              </Link>
            );
          })}
        </nav>
      ) : (
        <div className="flex flex-1 flex-col gap-5 overflow-y-auto">
          <NavLinks navItems={primary} current={current} pendingApprovals={pendingApprovals} />
          {contextual.length>0?<details className="group">
            <summary className="cursor-pointer list-none px-1.5 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted hover:text-soft">
              {currentLabel === "Menu" ? "More" : "More · " + currentLabel}
            </summary>
            <div className="mt-1">
              <NavLinks navItems={contextual} current={current} />
            </div>
          </details>:null}
          {isDemo ? <Badge tone="warn">Demo mode — sample data</Badge> : null}
        </div>
      )}
    </aside>
  );
}

/** Mobile top menu. Opens an accessible sheet with the full business navigation. */
export function MobileNav({ role, isDemo = false, platformAdmin = false, pendingApprovals = 0 }: { role: string; isDemo?: boolean; platformAdmin?: boolean; pendingApprovals?: number }) {
  const pathname = usePathname();
  const navItems = visibleEntries(role, isDemo, platformAdmin);
  const matched=activeItem(pathname)?.href;
  const current = role==="OWNER"&&matched?ownerParents[matched]??matched:matched;
  const currentLabel = navItems.find((item) => item.href === current)?.label ?? "Menu";
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <div className="lg:hidden">
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Open navigation menu"
        aria-expanded={open}
        className="inline-flex h-9 items-center gap-2 rounded-control border border-line bg-surface px-3 text-xs font-medium text-ink"
      >
        <span className="h-3.5 w-3.5 border-y border-current" aria-hidden />
        {currentLabel}
      </button>
      {open ? (
        <div className="argus-drawer-overlay" onClick={() => setOpen(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Navigation"
            className="argus-drawer absolute right-3 top-3 w-[min(20rem,calc(100vw-1.5rem))] p-3"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between px-1">
              <span className="argus-wordmark text-sm">Argus</span>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close navigation"
                className="grid h-8 w-8 place-items-center rounded-control border border-line text-muted hover:text-ink"
              >
                ✕
              </button>
            </div>
            <nav aria-label="Main" className="flex max-h-[70vh] flex-col gap-0.5 overflow-y-auto">
              {navItems.map((item) => {
                const active = item.href === current;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={() => setOpen(false)}
                    aria-current={active ? "page" : undefined}
                    className="argus-nav-item argus-focus"
                  >
                    <item.icon size={16} aria-hidden className={active ? "text-accent" : "text-muted"} />
                    <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                      <span className="truncate">{item.label}</span>
                      {item.href === "/approvals" && pendingApprovals > 0 ? (
                        <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[color:rgb(var(--gold-ink))] tabular">
                          {pendingApprovals}
                        </span>
                      ) : null}
                    </span>
                  </Link>
                );
              })}
            </nav>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Compact bottom navigation for phones. */
export function MobileTabBar({ role,pendingApprovals=0 }: { role: string;pendingApprovals?:number }) {
  const pathname = usePathname();
  const tabs: Array<{ href: string; label: string; icon: LucideIcon }> = [
    { href: "/", label: "Home", icon: LayoutDashboard },
    { href: "/enquiries", label: "Enquiries", icon: Inbox },
    ...(role==="OWNER"?[{href:"/approvals",label:"Approvals",icon:BadgeCheck},{href:"/orders",label:"Orders",icon:PackageCheck}]:[{href:"/orders",label:"Orders",icon:PackageCheck},{href:"/activity",label:"Activity",icon:Activity}]),
  ];
  const isActive = (href: string) =>
    href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
  return (
    <nav
      aria-label="Primary"
      className="argus-mobile-nav fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-line bg-surface/95 backdrop-blur lg:hidden"
    >
      {tabs.map((tab) => {
        const active = isActive(tab.href);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={clsx(
              "flex min-h-[56px] flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors",
              active ? "text-accent" : "text-muted hover:text-ink",
            )}
          >
            <span className="relative"><tab.icon size={18} aria-hidden />{tab.href==="/approvals"&&pendingApprovals>0?<span aria-label={`${pendingApprovals} pending approvals`} className="absolute -right-3 -top-1 min-w-4 rounded-full bg-accent px-1 text-[9px] font-semibold text-[color:rgb(var(--gold-ink))]">{pendingApprovals}</span>:null}</span>
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** Backwards-compatible named export used by older imports. */
export function SideNav(props: { role: string; isDemo?: boolean; platformAdmin?: boolean }) {
  const pathname = usePathname();
  const navItems = visibleEntries(props.role, props.isDemo, props.platformAdmin);
  const matched=activeItem(pathname)?.href;
  const current = props.role==="OWNER"&&matched?ownerParents[matched]??matched:matched;
  return <NavLinks navItems={navItems} current={current} />;
}
