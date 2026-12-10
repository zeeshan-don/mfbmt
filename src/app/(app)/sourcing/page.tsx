import Link from "next/link";
import { supplierSearchEligibility } from "@/lib/workflow/supplierSearchEligibility";
import { activeProcurementLines } from "@/lib/workflow/procurementReadiness";
import { db } from "@/lib/db";
import { requirePermission, canSeeSupplierCosts } from "@/lib/auth";
import { parseJson } from "@/lib/json";
import { SOURCING_STATUS_LABELS, label } from "@/lib/constants";
import { formatMoney, timeAgo, truncate } from "@/lib/format";
import { Badge, ButtonLink, Card, CardHeader, DataTable, EmptyState, PageHeader, Td, Th, statusTone } from "@/components/ui";
import { MessageSquare, Radar } from "lucide-react";

export const dynamic = "force-dynamic";

export default async function SourcingPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  const user = await requirePermission("sourcing.view");
  const tz = user.organizationTimezone;
  const canViewCosts = canSeeSupplierCosts(user);
  const { tab } = await searchParams;

  const [items, responses] = await Promise.all([
    db.enquiryItem.findMany({
      where: { ...activeProcurementLines, OR: [{ quantity: { gt: 0 }, inventoryStatus: { not: "AVAILABLE" } }, { offers: { some: {} } }] },
      orderBy: { updatedAt: "desc" },
      take: 40,
      include: {
        enquiry: { select: { id: true, publicRef: true, customerName: true, currency: true } },
        offers: { select: { isEligible: true, matchStatus: true, landedCostJson: true } },
        searchSessions: { orderBy: { startedAt: "desc" }, take: 1 },
      },
    }),
    db.supplierQuote.findMany({
      where: { status: { in: ["RESPONDED", "SENT", "AWAITING_APPROVAL"] } },
      orderBy: { createdAt: "desc" },
      take: 30,
      include: {
        supplier: { select: { name: true, email: true, phone: true } },
        enquiryItem: {
          select: {
            id: true,
            description: true,
            enquiry: { select: { id: true, publicRef: true } },
          },
        },
        items: { select: { description: true, unitPrice: true, currency: true, moq: true }, take: 1 },
      },
    }),
  ]);

  if (tab === "responses") {
    return (
      <div className="space-y-5">
        <PageHeader
          title="Supplier quotations"
          description="Requests sent to suppliers and the prices they returned."
          actions={<ButtonLink href="/sourcing" size="sm">Back to sourcing</ButtonLink>}
        />
        <Card>
          <CardHeader title="Quotation requests" description="Only approved messages are sent." />
          {responses.length === 0 ? (
            <EmptyState
              icon={<MessageSquare size={18} aria-hidden />}
              title="No supplier quotations yet"
              description="Open a sourcing result and ask a supplier for a price. Their response appears here and in the comparison."
            />
          ) : (
            <DataTable minWidth={760}>
              <thead>
                <tr>
                  <Th>Supplier</Th>
                  <Th>Product</Th>
                  <Th>Request status</Th>
                  {canViewCosts ? <Th align="right">Price</Th> : null}
                  <Th>Updated</Th>
                </tr>
              </thead>
              <tbody>
                {responses.map((quote) => {
                  const line = quote.items[0];
                  return (
                    <tr key={quote.id} className="hover:bg-elevated/60">
                      <Td>
                        <span className="font-medium text-ink">{quote.supplier.name}</span>
                        <span className="mt-0.5 block text-[11px] text-muted">{quote.supplier.email ?? quote.supplier.phone ?? "No contact recorded"}</span>
                      </Td>
                      <Td>
                        <Link href={`/sourcing/${quote.enquiryItemId}`} className="text-ink hover:text-accent">
                          {truncate(quote.enquiryItem?.description ?? line?.description ?? "—", 60)}
                        </Link>
                        <span className="mt-0.5 block text-[11px] text-muted">{quote.enquiryItem?.enquiry.publicRef}</span>
                      </Td>
                      <Td>
                        <Badge tone={statusTone(quote.status)} dot>
                          {quote.status === "AWAITING_APPROVAL"
                            ? "Waiting for your approval"
                            : quote.status === "SENT"
                              ? "Sent — no reply yet"
                              : quote.status.toLowerCase()}
                        </Badge>
                      </Td>
                      {canViewCosts ? (
                        <Td align="right">
                          {line?.unitPrice != null
                            ? formatMoney(line.unitPrice, line.currency ?? "AED")
                            : "—"}
                          {line?.moq != null ? <span className="block text-[11px] text-muted">MOQ {line.moq}</span> : null}
                        </Td>
                      ) : null}
                      <Td>
                        <span className="text-xs text-soft">{timeAgo(quote.respondedAt ?? quote.sentAt ?? quote.createdAt, tz)}</span>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </DataTable>
          )}
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Sourcing"
        description="Products that are not fully covered by stock, and what each supplier search found."
        actions={<ButtonLink href="/sourcing?tab=responses">Supplier quotations</ButtonLink>}
      />

      <Card>
        <CardHeader title="Products being sourced" description="Open a line to compare supplier offers by total estimated cost." />
        {items.length === 0 ? (
          <EmptyState
            icon={<Radar size={18} aria-hidden />}
            title="Nothing needs sourcing"
            description="When a customer requests a product that is not in stock, the search results appear here."
          />
        ) : (
          <DataTable minWidth={900}>
            <thead>
              <tr>
                <Th>Product</Th>
                <Th>Customer</Th>
                <Th align="right">To buy</Th>
                <Th align="right">Options</Th>
                {canViewCosts ? <Th align="right">Best eligible total</Th> : null}
                <Th>Status</Th>
                <Th>Last checked</Th>
              </tr>
            </thead>
            <tbody>
              {(() => {
                const normalizedKey = (i: (typeof items)[number]) =>
                  [i.description, i.size, i.material, i.grade, i.pressureRating, i.schedule, i.standard, i.brand]
                    .filter(Boolean)
                    .join("|")
                    .toLowerCase()
                    .replace(/\s+/g, " ")
                    .trim();
                const keyCounts = new Map<string, number>();
                for (const i of items) {
                  const k = normalizedKey(i);
                  keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
                }
                return items.map((item) => {
                  const specKey = normalizedKey(item);
                  const sameItemCount = keyCounts.get(specKey) ?? 1;
                const eligible = item.offers
                  .filter((offer) => offer.isEligible)
                  .map((offer) => {
                    const snapshot = parseJson<{ landed?: { total?: number | null }; evaluation?: { rank?: number | null } }>(
                      offer.landedCostJson,
                      {},
                    );
                    return { total: snapshot.landed?.total ?? null, rank: snapshot.evaluation?.rank ?? 999 };
                  })
                  .sort((a, b) => a.rank - b.rank);
                const best = eligible[0];
                const exact = item.offers.filter((offer) => offer.matchStatus === "EXACT").length;
                return (
                  <tr key={item.id} className="hover:bg-elevated/60">
                    <Td>
                      <Link href={`/sourcing/${item.id}`} className="font-medium text-ink hover:text-accent">
                        {truncate(item.description, 60)}
                      </Link>
                      <span className="mt-0.5 block text-[11px] text-muted">
                        {[item.size, item.material, item.grade, item.pressureRating].filter(Boolean).join(" · ") || "No specification"}
                      </span>
                      {sameItemCount > 1 ? (
                        <span className="mt-0.5 block text-[11px] text-accent">Same item, {sameItemCount} enquiries</span>
                      ) : null}
                    </Td>
                    <Td>
                      <Link href={`/enquiries/${item.enquiry.id}`} className="text-xs text-soft hover:text-accent">
                        {item.enquiry.customerName ?? item.enquiry.publicRef}
                      </Link>
                    </Td>
                    <Td align="right">{supplierSearchEligibility(item).toSource ?? "—"} {item.unit}</Td>
                    <Td align="right">
                      {item.offers.length}
                      {exact > 0 ? <span className="block text-[11px] text-ok">{exact} exact</span> : null}
                    </Td>
                    {canViewCosts ? (
                      <Td align="right">
                        {best?.total != null ? formatMoney(best.total, "AED") : <span className="text-muted">—</span>}
                      </Td>
                    ) : null}
                    <Td>
                      <Badge tone={statusTone(item.sourcingStatus)} dot>
                        {label(SOURCING_STATUS_LABELS, item.sourcingStatus)}
                      </Badge>
                    </Td>
                    <Td>
                      <span className="text-xs text-soft">
                        {item.searchSessions[0] ? timeAgo(item.searchSessions[0].startedAt, tz) : "Not searched"}
                      </span>
                    </Td>
                  </tr>
                );
              });
              })()}
            </tbody>
          </DataTable>
        )}
      </Card>

      <p className="text-[11px] text-muted">
        Results always state which sources were searched. The system never claims to search the whole market and never presents a public listing as a confirmed supplier quotation.
      </p>
    </div>
  );
}
