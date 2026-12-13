"use client";

import Link, { useLinkStatus } from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import type { LucideIcon } from "lucide-react";
import {
  Activity,
  Archive,
  BadgeCheck,
  BarChart3,
  Boxes,
  Brain,
  Building2,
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
  Sparkles,
  UserRound,
} from "lucide-react";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  ownerOnly?: boolean;
  demoOnly?: boolean;
  platformOnly?: boolean;
};

const overview: NavItem = { href: "/", label: "Overview", icon: LayoutDashboard };

const primaryItems: NavItem[] = [
  { href: "/enquiries", label: "Enquiry Catching Agent", icon: Inbox },
  { href: "/sourcing", label: "Sourcing Agent", icon: Radar },
  { href: "/suppliers/outreach", label: "RFQ Sending Agent", icon: Send, ownerOnly: true },
  { href: "/suppliers/replies", label: "Supplier Reply Receiving Agent", icon: MessagesSquare },
  { href: "/quote-tracking", label: "Quote Tracking Agent", icon: Files },
  { href: "/price-review", label: "Price Review Agent", icon: BarChart3, ownerOnly: true },
  { href: "/anti-commission", label: "Anti-Commission Checking Agent", icon: ShieldAlert, ownerOnly: true },
  { href: "/suppliers/negotiations", label: "Negotiation Agent", icon: Archive, ownerOnly: true },
  { href: "/reporting", label: "Reporting Agent", icon: BadgeCheck, ownerOnly: true },
];

const utilityItems: NavItem[] = [
  { href: "/settings", label: "Settings", icon: Settings, ownerOnly: true },
  { href: "/account", label: "Account", icon: UserRound },
];

const moreItems: NavItem[] = [
  { href: "/assistant", label: "Assistant", icon: Sparkles, ownerOnly: true },
  { href: "/inventory", label: "Inventory", icon: Boxes },
  { href: "/customers", label: "Customers", icon: UserRound },
  { href: "/suppliers", label: "Suppliers", icon: Building2 },
  { href: "/approvals", label: "Approvals", icon: BadgeCheck, ownerOnly: true },
  { href: "/orders", label: "Sales orders", icon: PackageCheck },
  { href: "/activity", label: "Activity", icon: Activity },
  { href: "/learning", label: "Business learning", icon: Brain, ownerOnly: true },
  { href: "/reports", label: "Reports", icon: BarChart3, ownerOnly: true },
  { href: "/usage", label: "Usage & cost", icon: BarChart3, platformOnly: true },
  { href: "/integrations", label: "Diagnostics", icon: PlugZap, platformOnly: true },
  { href: "/demo", label: "Demo walkthrough", icon: PlayCircle, demoOnly: true, ownerOnly: true },
];

const items = [overview, ...primaryItems, ...utilityItems, ...moreItems];

export function visibleNavItems(role: string, isDemo = false, platformAdmin = false) {
  return items.filter(
    (item) => (!item.ownerOnly || role === "OWNER") && (!item.demoOnly || isDemo) && (!item.platformOnly || platformAdmin),
  );
}

function activeItem(pathname: string) {
  const canonicalPath =
    pathname === "/submission" ? "/reporting" : pathname === "/negotiation" ? "/suppliers/negotiations" : pathname;
  return items
    .filter((item) =>
      item.href === "/" ? canonicalPath === "/" : canonicalPath === item.href || canonicalPath.startsWith(`${item.href}/`),
    )
    .sort((a, b) => b.href.length - a.href.length)[0];
}

function NavIcon({ icon: Icon, active }: { icon: NavItem["icon"]; active: boolean }) {
  const { pending } = useLinkStatus();
  if (pending) return <Loader2 size={16} className="animate-spin text-accent" aria-hidden />;
  return <Icon size={16} aria-hidden className={active ? "text-accent" : "text-muted"} />;
}

function NavLinks({ navItems, current }: { navItems: NavItem[]; current?: string }) {
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      {navItems.map((item) => {
        const active = item.href === current;
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={clsx(
              "flex items-center gap-2.5 rounded-control px-2.5 py-2 text-sm transition-colors",
              active ? "halo bg-elevated font-medium text-ink" : "text-soft hover:bg-elevated hover:text-ink",
            )}
          >
            <NavIcon icon={item.icon} active={active} />
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function SideNav({ role, isDemo = false, platformAdmin = false }: { role: string; isDemo?: boolean; platformAdmin?: boolean }) {
  const pathname = usePathname();
  const navItems = visibleNavItems(role, isDemo, platformAdmin);
  const current = activeItem(pathname)?.href;
  const agents = navItems.filter((item) => primaryItems.includes(item));
  const utility = navItems.filter((item) => utilityItems.includes(item));
  const more = navItems.filter((item) => moreItems.includes(item));
  return (
    <div className="flex flex-col gap-3">
      <NavLinks navItems={[overview].filter((item) => navItems.includes(item))} current={current} />
      {agents.length ? (
        <div>
          <p className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted">Agents</p>
          <NavLinks navItems={agents} current={current} />
        </div>
      ) : null}
      {utility.length ? (
        <div>
          <p className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted">Utility</p>
          <NavLinks navItems={utility} current={current} />
        </div>
      ) : null}
      {more.length ? (
        <details className="group">
          <summary className="cursor-pointer px-2.5 py-2 text-sm text-soft hover:text-ink">More</summary>
          <NavLinks navItems={more} current={current} />
        </details>
      ) : null}
    </div>
  );
}

export function MobileNav({ role, isDemo = false, platformAdmin = false }: { role: string; isDemo?: boolean; platformAdmin?: boolean }) {
  const pathname = usePathname();
  const navItems = visibleNavItems(role, isDemo, platformAdmin);
  const current = activeItem(pathname)?.href;
  const currentLabel = navItems.find((item) => item.href === current)?.label ?? "Menu";
  return (
    <details className="relative">
      <summary className="inline-flex cursor-pointer list-none items-center gap-2 rounded-control border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink">
        <span className="sr-only">Open navigation menu</span>
        {currentLabel}
      </summary>
      <div className="absolute left-0 top-full z-30 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-control border border-line bg-surface p-2 shadow-lg">
        <nav aria-label="Main" className="flex flex-col gap-0.5">
          {navItems.map((item) => {
            const active = item.href === current;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={clsx(
                  "flex items-center gap-2.5 rounded-control px-2.5 py-2 text-sm transition-colors",
                  active ? "halo bg-elevated font-medium text-ink" : "text-soft hover:bg-elevated hover:text-ink",
                )}
              >
                <item.icon size={16} aria-hidden className={active ? "text-accent" : "text-muted"} />
                {item.label}
              </Link>
            );
          })}
        </nav>
      </div>
    </details>
  );
}
