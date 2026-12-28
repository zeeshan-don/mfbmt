import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { ENQUIRY_TABS, enquiryTabHref, type EnquiryTab } from "@/lib/enquiries/workspace";
import { Badge } from "@/components/ui";

export function ArgusWorkspaceHeader({
  publicRef,
  isDemo,
  customerName,
  location,
  deliveryLabel,
  statusLabel,
  statusTone,
  receivedLabel,
  enquiryId,
  activeTab,
}: {
  publicRef: string;
  isDemo: boolean;
  customerName: string;
  location: string | null;
  deliveryLabel: string | null;
  statusLabel: string;
  statusTone: "neutral" | "accent" | "ok" | "warn" | "danger";
  receivedLabel: string;
  enquiryId: string;
  activeTab: EnquiryTab;
}) {
  return (
    <div id="workspace-top" className="min-w-0 scroll-mt-20 space-y-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] uppercase tracking-wide text-muted">
        <Link href="/enquiries" className="argus-focus inline-flex min-h-8 items-center gap-1 rounded hover:text-accent">
          <ArrowLeft size={13} aria-hidden /> Enquiries
        </Link>
        <span aria-hidden>/</span>
        <span className="break-all font-mono text-accent">{publicRef}</span>
        {isDemo ? <span>Sample</span> : null}
      </div>

      <div className="argus-card overflow-hidden">
        <header className="flex flex-wrap items-start justify-between gap-x-5 gap-y-2 px-4 py-4 sm:px-6">
          <div className="min-w-0">
            <h1 className="argus-serif break-words text-2xl leading-tight text-ink sm:text-[32px]">{customerName}</h1>
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Enquiry details">
              <li>Received {receivedLabel}</li>
              {location ? <li className="break-words">{location}</li> : null}
              {deliveryLabel ? <li>Required {deliveryLabel}</li> : null}
            </ul>
          </div>
          <Badge tone={statusTone}>{statusLabel}</Badge>
        </header>

        <nav className="flex flex-wrap gap-x-1 border-t border-line px-2 sm:px-4" aria-label="Enquiry workspace">
          {/* These server-rendered query tabs are distinct document views of the same
              canonical enquiry. A normal href guarantees a fresh actual navigation
              rather than a stale same-segment client router payload. */}
          {ENQUIRY_TABS.map(({ key, label }) => (
            <a
              key={key}
              href={enquiryTabHref(enquiryId, key)}
              className="argus-tab argus-focus min-h-11"
              aria-current={activeTab === key ? "page" : undefined}
              data-active={activeTab === key}
            >
              {label}
            </a>
          ))}
        </nav>
      </div>
    </div>
  );
}
