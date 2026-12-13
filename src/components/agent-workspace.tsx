import Link from "next/link";
import clsx from "clsx";
import { ArrowUpRight, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

type AgentMetric = {
  label: string;
  value: number;
  emphasis?: boolean;
};

export function AgentWorkspace({
  title,
  description,
  icon: Icon,
  metrics,
  actions,
  children,
}: {
  title: string;
  description: string;
  icon: LucideIcon;
  metrics: AgentMetric[];
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="space-y-6 lg:space-y-8">
      <header className="grid items-end gap-6 border-b border-line pb-7 lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-accent/20 bg-accent/10 text-accent">
              <Icon size={20} strokeWidth={1.65} aria-hidden />
            </span>
            {actions}
          </div>
          <h1 className="max-w-4xl font-serif text-[clamp(2.1rem,4vw,3.7rem)] font-medium leading-[1.02] tracking-[-0.045em] text-ink">{title}</h1>
          <p className="mt-3 max-w-[42rem] text-sm leading-relaxed text-soft sm:text-[15px]">{description}</p>
        </div>
        <dl className="flex min-w-0 divide-x divide-line overflow-hidden rounded-xl border border-line bg-surface lg:max-w-[30rem]">
          {metrics.map((metric) => (
            <div key={metric.label} className="min-w-0 flex-1 px-3.5 py-3.5 sm:px-5">
              <dt className="text-xs font-medium leading-snug text-muted">{metric.label}</dt>
              <dd className={clsx("mt-1 font-serif text-[1.9rem] leading-none tabular", metric.emphasis ? "text-accent" : "text-ink")}>
                {metric.value.toLocaleString()}
              </dd>
            </div>
          ))}
        </dl>
      </header>
      {children}
    </div>
  );
}

export function AgentQueue({
  id,
  title,
  count,
  children,
}: {
  id: string;
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="min-w-0 overflow-hidden rounded-xl border border-line bg-surface shadow-panel">
      <header className="flex items-center justify-between gap-4 border-b border-line px-5 py-4 sm:px-6">
        <h2 id={id} className="font-serif text-2xl font-medium leading-tight tracking-tight text-ink">{title}</h2>
        <span aria-label={`${count} shown`} className="shrink-0 rounded-full bg-elevated px-2.5 py-1 text-xs font-semibold text-soft tabular">{count}</span>
      </header>
      {children}
    </section>
  );
}

export function PurchaseQueueLink({
  href,
  reference,
  name,
}: {
  href: string;
  reference: string;
  name: string;
}) {
  return (
    <Link href={href} className="group inline-flex max-w-full items-start gap-3 rounded-sm text-ink hover:text-accent">
      <span className="min-w-0">
        <span className="block break-words font-mono text-xs font-medium tracking-tight text-muted">{reference}</span>
        <span className="mt-1 block break-words text-[15px] font-semibold leading-snug">{name}</span>
      </span>
      <ArrowUpRight className="mt-1 shrink-0 text-muted transition-colors group-hover:text-accent" size={15} aria-hidden />
    </Link>
  );
}

export function OfferAmount({ price, currency, unavailable = "Not quoted" }: { price: number | null; currency?: string | null; unavailable?: string }) {
  if (price == null || !Number.isFinite(price)) return <span className="text-sm text-muted">{unavailable}</span>;
  return (
    <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-1.5 text-ink">
      {currency ? <span className="break-all font-mono text-xs font-medium uppercase text-muted">{currency}</span> : null}
      <span className="max-w-full break-all text-[17px] font-semibold tracking-tight tabular">
        {price.toLocaleString("en-AE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
      </span>
    </span>
  );
}

export const agentFieldClass = "mt-1.5 h-11 w-full min-w-0 rounded-control border border-line bg-bg px-3 text-sm text-ink placeholder:text-muted/80 focus:border-accent";

export function AgentField({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return <label className={clsx("block min-w-0 text-xs font-semibold text-soft", className)}>{label}{children}</label>;
}

export function agentStatusLabel(status: string) {
  return status.toLowerCase().replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
}
