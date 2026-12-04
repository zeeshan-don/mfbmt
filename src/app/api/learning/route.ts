import { NextRequest, NextResponse } from "next/server";
import { authorizeOwner } from "@/lib/auth";
import {
  approveKnowledgeRecord,
  knowledgeCounts,
  knowledgeRecordCountByStatus,
  listActiveKnowledge,
  rejectKnowledgeRecord,
  revalidateKnowledgeRecord,
  deactivateKnowledgeRecord,
} from "@/lib/learning/knowledge";
import { KNOWLEDGE_STATUS_WITH_RANK } from "@/lib/learning/types";
import {
  drainLearningEvents,
  learningEventStats,
  retryLearningEvent,
} from "@/lib/learning/processor";

export const dynamic = "force-dynamic";

function serialize(record: {
  id: string;
  kind: string;
  status: string;
  scope: string;
  scopeRef: string | null;
  subjectKey: string;
  attribute: string | null;
  valueJson: string;
  originalValueJson: string | null;
  confidence: number;
  evidenceJson: string;
  sourceEventId: string | null;
  sourceEnquiryId: string | null;
  approvedById: string | null;
  approvedAt: Date | null;
  lastVerifiedAt: Date | null;
  expiresAt: Date | null;
  version: number;
  createdByLabel: string;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: record.id,
    kind: record.kind,
    status: record.status,
    scope: record.scope,
    scopeRef: record.scopeRef,
    subjectKey: record.subjectKey,
    attribute: record.attribute,
    valueJson: JSON.parse(record.valueJson),
    originalValueJson: record.originalValueJson ? JSON.parse(record.originalValueJson) : null,
    confidence: record.confidence,
    evidenceJson: JSON.parse(record.evidenceJson),
    sourceEventId: record.sourceEventId,
    sourceEnquiryId: record.sourceEnquiryId,
    approvedById: record.approvedById,
    approvedAt: record.approvedAt?.toISOString() ?? null,
    lastVerifiedAt: record.lastVerifiedAt?.toISOString() ?? null,
    expiresAt: record.expiresAt?.toISOString() ?? null,
    version: record.version,
    createdByLabel: record.createdByLabel,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export async function GET() {
  const user = await authorizeOwner();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const [counts, byStatus, recent, pipeline] = await Promise.all([
    knowledgeCounts(user.organizationId),
    knowledgeRecordCountByStatus(user.organizationId, KNOWLEDGE_STATUS_WITH_RANK),
    listActiveKnowledge(user.organizationId, { limit: 200 }),
    learningEventStats(user.organizationId),
  ]);

  return NextResponse.json({
    organization: { id: user.organizationId, slug: user.organizationSlug },
    counts,
    byStatus: Object.fromEntries(byStatus.map((row) => [row.status, row.count])),
    pipeline,
    recent: recent.map(serialize),
  });
}

export async function POST(req: NextRequest) {
  const user = await authorizeOwner();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { id?: string; action?: string };
  const knowledgeId = body.id;
  const action = body.action;

  if (!action) {
    return NextResponse.json({ error: "Missing action" }, { status: 400 });
  }

  // Operator-triggered drain: processes the durable event backlog immediately
  // instead of waiting for the recurring worker job. Bounded and idempotent.
  if (action === "drain") {
    const result = await drainLearningEvents({ organizationId: user.organizationId });
    return NextResponse.json({ ok: true, ...result });
  }

  if (!knowledgeId) {
    return NextResponse.json({ error: "Missing id" }, { status: 400 });
  }

  const actorLabel = user.name ?? user.email;

  // Operator recovery: re-queue a failed or quarantined event after its cause
  // has been corrected. Reprocessing stays idempotent.
  if (action === "retry") {
    const requeued = await retryLearningEvent({
      organizationId: user.organizationId,
      eventId: knowledgeId,
      actorLabel: user.name ?? user.email,
    });
    if (!requeued) {
      return NextResponse.json(
        { error: "Only a failed or quarantined event can be re-queued" },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: true, id: knowledgeId, status: "RECORDED" });
  }

  let record;
  switch (action) {
    case "approve":
      record = await approveKnowledgeRecord(knowledgeId, user.id, actorLabel);
      break;
    case "reject":
      record = await rejectKnowledgeRecord(knowledgeId, actorLabel);
      break;
    case "deactivate":
      record = await deactivateKnowledgeRecord(knowledgeId, actorLabel);
      break;
    case "revalidate":
      record = await revalidateKnowledgeRecord(knowledgeId, actorLabel);
      break;
    default:
      return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
  }

  if (!record) {
    return NextResponse.json({ error: "Knowledge record not found" }, { status: 404 });
  }

  return NextResponse.json(serialize(record));
}
