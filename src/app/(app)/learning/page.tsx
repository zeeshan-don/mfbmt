import type { Metadata } from "next";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/db";
import { formatDateTime } from "@/lib/format";
import { EventStatusBadge, KnowledgeKindBadge, KnowledgeStatusBadge } from "@/components/knowledge-badge";
import { Card, CardHeader, DataTable, EmptyState, Notice, PageHeader, Td, Th } from "@/components/ui";
import {
  knowledgeCounts,
  knowledgeRecordCountByStatus,
  listActiveKnowledge,
} from "@/lib/learning/knowledge";
import { KNOWLEDGE_STATUS_WITH_RANK } from "@/lib/learning/types";
import { learningEventStats } from "@/lib/learning/processor";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Business Learning",
  description: "Managed business knowledge, supplier intelligence and decision rules.",
};

function preview(valueJson: string): string {
  try {
    const value = JSON.parse(valueJson) as Record<string, unknown>;
    const text = JSON.stringify(value);
    return text.length > 90 ? `${text.slice(0, 90)}…` : text;
  } catch {
    return valueJson.slice(0, 90);
  }
}

export default async function LearningDashboardPage() {
  const user = await requireOwner();
  const tz = user.organizationTimezone;

  const [counts, byStatus, active, events, pipeline] = await Promise.all([
    knowledgeCounts(user.organizationId),
    knowledgeRecordCountByStatus(user.organizationId, KNOWLEDGE_STATUS_WITH_RANK),
    listActiveKnowledge(user.organizationId, { limit: 100 }),
    db.learningEvent.findMany({
      orderBy: { createdAt: "desc" },
      take: 60,
      select: {
        id: true,
        type: true,
        status: true,
        enquiryId: true,
        supplierId: true,
        actorLabel: true,
        attempts: true,
        statusReason: true,
        lastError: true,
        createdAt: true,
      },
    }),
    learningEventStats(user.organizationId),
  ]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Business Learning"
        description="What the business has learned, where it came from, and how much it can be trusted. Nothing here is inferred from AI guesses alone."
      />

      <Notice tone="info">
        Knowledge is versioned. A correction supersedes the previous record but never rewrites it, and
        supplier discovery is never treated as proof of delivery.
      </Notice>

      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader title="Current records" description="Excludes superseded and rejected knowledge." />
          <p className="px-4 pb-4 text-2xl font-semibold text-ink">{counts.total}</p>
        </Card>
        <Card>
          <CardHeader title="Authoritative" description="Raw source, verified, corrected or confirmed." />
          <p className="px-4 pb-4 text-2xl font-semibold text-ink">{counts.authoritative}</p>
        </Card>
        <Card>
          <CardHeader title="Events this week" description="Raw learning events recorded in the last 7 days." />
          <p className="px-4 pb-4 text-2xl font-semibold text-ink">{counts.recent}</p>
        </Card>
        <Card>
          <CardHeader title="Awaiting processing" description="Recorded events the consumer has not reached yet." />
          <p className="px-4 pb-4 text-2xl font-semibold text-ink">{pipeline.pending}</p>
          <p className="px-4 pb-4 text-[11px] text-muted">
            {pipeline.retrying > 0
              ? `${pipeline.retrying} retrying`
              : pipeline.inFlight > 0
                ? `${pipeline.inFlight} in flight`
                : "Nothing in flight"}
          </p>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Pipeline health"
          description="A quarantined event is a permanent failure and is never counted as learned."
        />
        <div className="grid gap-3 px-4 pb-4 sm:grid-cols-2 lg:grid-cols-4">
          <PipelineStat label="Processed" value={pipeline.processed} hint="Knowledge materialised" />
          <PipelineStat label="No-op" value={pipeline.noop} hint="Valid, intentionally no rule" />
          <PipelineStat label="Quarantined" value={pipeline.quarantined} hint="Needs an operator" />
          <PipelineStat label="Failed (retrying)" value={pipeline.failed} hint={`${pipeline.totalAttempts} total retries`} />
        </div>
        <p className="px-4 pb-4 text-[11px] text-muted">
          {pipeline.oldestPendingAt
            ? `Oldest pending event: ${formatDateTime(pipeline.oldestPendingAt, tz)} (${Math.round(pipeline.lagMs / 60000)} min lag). `
            : "No pending events. "}
          {pipeline.lastProcessedAt
            ? `Last successful drain: ${formatDateTime(pipeline.lastProcessedAt, tz)}. `
            : "No successful drain yet. "}
          {pipeline.processedLastHour} processed in the last hour.
        </p>
      </Card>

      <Card>
        <CardHeader title="By trust status" description="How much of the current knowledge is usable without review." />
        {byStatus.length === 0 ? (
          <EmptyState title="No knowledge yet" description="Corrections, supplier decisions and delivery proofs create knowledge here." />
        ) : (
          <ul className="flex flex-wrap gap-2 px-4 pb-4">
            {byStatus.map((row) => (
              <li key={row.status} className="flex items-center gap-2 rounded-lg border border-line px-3 py-1.5">
                <KnowledgeStatusBadge status={row.status} />
                <span className="text-sm text-muted">{row.count}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardHeader title="Current knowledge" description="The latest version of each learned fact." />
        {active.length === 0 ? (
          <EmptyState title="Nothing learned yet" description="Owner corrections, supplier selections and recorded deliveries populate this list." />
        ) : (
          <DataTable minWidth={900}>
            <thead>
              <tr>
                <Th>Kind</Th>
                <Th>Trust</Th>
                <Th>Scope</Th>
                <Th>Subject</Th>
                <Th>Value</Th>
                <Th>Source</Th>
                <Th align="right">V</Th>
                <Th>Created</Th>
              </tr>
            </thead>
            <tbody>
              {active.map((record) => (
                <tr key={record.id}>
                  <Td><KnowledgeKindBadge kind={record.kind} /></Td>
                  <Td><KnowledgeStatusBadge status={record.status} /></Td>
                  <Td>
                    <span className="text-xs text-muted">
                      {record.scope}
                      {record.scopeRef ? ` · ${record.scopeRef.slice(0, 24)}` : ""}
                    </span>
                  </Td>
                  <Td><span className="text-xs">{record.subjectKey.slice(0, 40)}</span></Td>
                  <Td><span className="font-mono text-[11px] text-muted">{preview(record.valueJson)}</span></Td>
                  <Td>
                    <span className="text-xs text-muted">
                      {record.sourceEnquiryId ? `enquiry ${record.sourceEnquiryId.slice(0, 10)}` : record.createdByLabel}
                    </span>
                  </Td>
                  <Td align="right"><span className="text-xs text-muted">{record.version}</span></Td>
                  <Td><span className="text-xs text-muted">{formatDateTime(record.createdAt, tz)}</span></Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </Card>

      <Card>
        <CardHeader title="Learning events" description="The raw, append-only pipeline log every rule reads from." />
        {events.length === 0 ? (
          <EmptyState title="No events recorded" description="Events are written when an enquiry, item correction, supplier decision or delivery happens." />
        ) : (
          <DataTable minWidth={820}>
            <thead>
              <tr>
                <Th>Type</Th>
                <Th>Processing</Th>
                <Th align="right">Tries</Th>
                <Th>Reason</Th>
                <Th>Enquiry</Th>
                <Th>Supplier</Th>
                <Th>Actor</Th>
                <Th>Recorded</Th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <Td><span className="font-mono text-[11px] text-ink">{event.type}</span></Td>
                  <Td><EventStatusBadge status={event.status} /></Td>
                  <Td align="right">
                    <span className="text-xs tabular text-muted">{event.attempts}</span>
                  </Td>
                  <Td>
                    <span className="text-[11px] text-muted" title={event.lastError ?? undefined}>
                      {(event.statusReason ?? event.lastError ?? "—").slice(0, 60)}
                    </span>
                  </Td>
                  <Td><span className="text-xs text-muted">{event.enquiryId ? event.enquiryId.slice(0, 12) : "—"}</span></Td>
                  <Td><span className="text-xs text-muted">{event.supplierId ? event.supplierId.slice(0, 12) : "—"}</span></Td>
                  <Td><span className="text-xs text-muted">{event.actorLabel}</span></Td>
                  <Td><span className="text-xs text-muted">{formatDateTime(event.createdAt, tz)}</span></Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </Card>
    </div>
  );
}

function PipelineStat({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <div className="rounded-lg border border-line px-3 py-2.5">
      <p className="text-[11px] uppercase tracking-wide text-muted">{label}</p>
      <p className="text-xl font-semibold text-ink">{value}</p>
      <p className="text-[11px] text-muted">{hint}</p>
    </div>
  );
}
