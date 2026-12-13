import Link from "next/link";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth";
import { ENQUIRY_STATUS_LABELS, label } from "@/lib/constants";
import { timeAgo } from "@/lib/format";
import { Card, EmptyState, PageHeader } from "@/components/ui";
import { BadgeCheck } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function negotiationPage() {
  const user = await requirePermission("enquiries.view");
  const tz = user.organizationTimezone;
  const enquiries = await db.enquiry.findMany({
    where: { archivedAt: null },
    orderBy: { createdAt: "desc" },
    take: 40,
  });
  return (
    <div className="space-y-5">
      <PageHeader title="Negotiation Agent" description="Policy-controlled negotiation loop with revised offers and audit trail." />
      <Card>
        {enquiries.length === 0 ? (
          <EmptyState icon={<BadgeCheck size={18} aria-hidden />} title="No purchase records yet" description="Enquiries will appear here once captured." />
        ) : (
          <ul className="divide-y divide-line">
            {enquiries.map((e) => (
              <li key={e.id} className="px-4 py-3">
                <Link href={`/enquiries/${e.id}`} className="text-sm font-medium text-ink hover:text-accent">
                  {e.customerName || e.customerPhone || "Unknown customer"} · {e.publicRef}
                </Link>
                <p className="mt-1 text-xs text-muted">
                  created {timeAgo(e.createdAt, tz)} · status {label(ENQUIRY_STATUS_LABELS, e.status)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
