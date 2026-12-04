import type { KnowledgeRecord } from "@prisma/client";
import { db } from "../db";
import { getTenantId, runWithTenant } from "../tenant";
import {
  KNOWLEDGE_STATUS_WITH_RANK,
  type KnowledgeKind,
  type KnowledgeOrRuleStatus,
  type KnowledgeScope,
  type KnowledgeStatus,
} from "./types";

// ─── Create / update ─────────────────────────────────────────────────────────

export interface UpsertKnowledgeInput {
  kind: KnowledgeKind;
  status: KnowledgeOrRuleStatus;
  scope: KnowledgeScope;
  scopeRef?: string | null;
  subjectKey: string;
  attribute?: string | null;
  valueJson: Record<string, unknown>;
  originalValueJson?: Record<string, unknown>;
  confidence?: number;
  evidenceJson?: Record<string, unknown>[];
  sourceEventId?: string | null;
  sourceEnquiryId?: string | null;
  expiresAt?: Date;
  createdByLabel?: string;
  /** Explicit, server-derived tenant. Falls back to the ambient context. */
  organizationId?: string;
}

function tenantOfWork(explicit?: string): string {
  const tenantId = explicit ?? getTenantId();
  if (!tenantId) throw new Error("Learning knowledge requires a tenant context.");
  return tenantId;
}

/**
 * Persist a knowledge record, keeping history.
 *
 * A knowledge identity is (kind, scope, scopeRef, subjectKey, attribute). When a
 * record with the same identity and a *different* value already exists, the
 * previous row is preserved and marked superseded by the new version. Nothing is
 * ever rewritten in place, so the original evidence stays auditable.
 */
export async function upsertKnowledgeRecord(input: UpsertKnowledgeInput): Promise<KnowledgeRecord> {
  const tenantId = tenantOfWork(input.organizationId);
  return runWithTenant({ organizationId: tenantId, source: "internal" }, () =>
    upsertInTenant(input, tenantId),
  );
}

async function upsertInTenant(input: UpsertKnowledgeInput, tenantId: string): Promise<KnowledgeRecord> {
  const identity = {
    organizationId: tenantId,
    kind: input.kind,
    scope: input.scope,
    scopeRef: input.scopeRef ?? null,
    subjectKey: input.subjectKey,
    attribute: input.attribute ?? null,
  };

  const current = await db.knowledgeRecord.findFirst({
    where: { ...identity, supersededById: null },
    orderBy: { version: "desc" },
  });

  if (current) {
    // Same fact restated: keep the existing row (and its evidence) as-is.
    if (valuesEqual(current.valueJson, input.valueJson)) return current;
  }

  const created = await db.knowledgeRecord.create({
    data: {
      ...identity,
      status: input.status,
      valueJson: JSON.stringify(input.valueJson),
      originalValueJson: input.originalValueJson ? JSON.stringify(input.originalValueJson) : null,
      confidence: input.confidence ?? 0,
      evidenceJson: JSON.stringify(input.evidenceJson ?? []),
      sourceEventId: input.sourceEventId ?? null,
      sourceEnquiryId: input.sourceEnquiryId ?? null,
      version: (current?.version ?? 0) + 1,
      expiresAt: input.expiresAt ?? null,
      createdByLabel: input.createdByLabel ?? "system",
    },
  });

  if (current) {
    await db.knowledgeRecord.update({
      where: { id: current.id },
      data: { supersededById: created.id },
    });
  }

  return created;
}

function valuesEqual(aJson: string, b: Record<string, unknown>): boolean {
  try {
    return deepEqual(JSON.parse(aJson), b);
  } catch {
    return false;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return a === b;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object") {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    for (const k of keys) {
      if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
    }
    return true;
  }
  return false;
}

// ─── Approval / rejection ────────────────────────────────────────────────────

/**
 * Promote a record after an explicit owner decision. A single click is
 * authorisation, not new evidence: the recorded status still reflects what the
 * record *is* (a rule becomes APPROVED, a fact becomes VERIFIED).
 */
export async function approveKnowledgeRecord(
  id: string,
  userId: string,
  actorLabel: string,
  now = new Date(),
): Promise<KnowledgeRecord | null> {
  const existing = await findById(id);
  if (!existing) return null;

  // Only records that are not already authoritative and not rejected can be
  // promoted.
  if (existing.status === "REJECTED" || existing.status === "CONFIRMED_OUTCOME") {
    return existing;
  }

  return db.knowledgeRecord.update({
    where: { id },
    data: {
      status: existing.kind === "WORKFLOW_RULE" ? "APPROVED" : "VERIFIED",
      approvedById: userId,
      approvedAt: now,
      lastVerifiedAt: now,
    },
  });
}

export async function rejectKnowledgeRecord(
  id: string,
  _actorLabel: string,
): Promise<KnowledgeRecord | null> {
  const existing = await findById(id);
  if (!existing) return null;
  if (existing.status === "REJECTED") return existing;
  return db.knowledgeRecord.update({ where: { id }, data: { status: "REJECTED" } });
}

export async function deactivateKnowledgeRecord(
  id: string,
  _actorLabel: string,
): Promise<KnowledgeRecord | null> {
  const existing = await findById(id);
  if (!existing) return null;
  return db.knowledgeRecord.update({ where: { id }, data: { status: "STALE" } });
}

export async function revalidateKnowledgeRecord(
  id: string,
  _actorLabel: string,
  now = new Date(),
): Promise<KnowledgeRecord | null> {
  const existing = await findById(id);
  if (!existing) return null;
  if (existing.status !== "STALE") return existing;
  return db.knowledgeRecord.update({
    where: { id },
    data: {
      status: existing.kind === "WORKFLOW_RULE" ? "APPROVED" : "VERIFIED",
      lastVerifiedAt: now,
    },
  });
}

async function findById(id: string): Promise<KnowledgeRecord | null> {
  const tenantId = getTenantId();
  if (!tenantId) return null;
  return runWithTenant({ organizationId: tenantId, source: "internal" }, () =>
    db.knowledgeRecord.findUnique({ where: { id } }),
  );
}

// ─── Conflict detection ──────────────────────────────────────────────────────

/**
 * Find an existing record that would conflict with a proposed update. "Conflict"
 * means: same tenant + kind + scope + subjectKey + (when the attribute matters)
 * attribute, but a materially different value.
 *
 * The caller decides what "different" means — this helper returns the candidate
 * row and leaves the policy decision to it.
 */
export async function findConflictingKnowledge(
  input: {
    kind: KnowledgeKind;
    scope: KnowledgeScope;
    scopeRef?: string | null;
    subjectKey: string;
    attribute?: string | null;
    valueJson: Record<string, unknown>;
  },
  tenantId: string,
): Promise<KnowledgeRecord | null> {
  const candidate = await runWithTenant({ organizationId: tenantId, source: "internal" }, () =>
    db.knowledgeRecord.findFirst({
      where: {
        organizationId: tenantId,
        kind: input.kind,
        scope: input.scope,
        scopeRef: input.scopeRef ?? null,
        subjectKey: input.subjectKey,
        attribute: input.attribute ?? null,
        status: { notIn: ["REJECTED"] },
        supersededById: null,
      },
    }),
  );
  if (!candidate) return null;

  return valuesEqual(candidate.valueJson, input.valueJson) ? null : candidate;
}

// ─── Retrieval helpers ───────────────────────────────────────────────────────

/** Counts per trust status, for the dashboard. Superseded rows are excluded. */
export async function knowledgeRecordCountByStatus(
  tenantId: string,
  statuses: readonly KnowledgeStatus[] = KNOWLEDGE_STATUS_WITH_RANK,
): Promise<{ status: KnowledgeStatus; count: number }[]> {
  const rows = await runWithTenant({ organizationId: tenantId, source: "internal" }, () =>
    db.knowledgeRecord.groupBy({
      by: ["status"],
      where: {
        organizationId: tenantId,
        status: { in: [...statuses] },
        supersededById: null,
      },
      _count: { _all: true },
    }),
  );
  return rows
    .map((row) => ({ status: row.status as KnowledgeStatus, count: row._count._all }))
    .sort((a, b) => a.status.localeCompare(b.status));
}

export async function knowledgeCounts(tenantId: string) {
  return runWithTenant({ organizationId: tenantId, source: "internal" }, async () => {
    const [total, authoritative, recent] = await Promise.all([
      db.knowledgeRecord.count({
        where: { organizationId: tenantId, supersededById: null },
      }),
      db.knowledgeRecord.count({
        where: {
          organizationId: tenantId,
          status: { in: ["RAW_SOURCE", "VERIFIED", "HUMAN_CORRECTED", "CONFIRMED_OUTCOME"] },
          supersededById: null,
        },
      }),
      db.learningEvent.count({
        where: {
          organizationId: tenantId,
          createdAt: { gte: new Date(Date.now() - 7 * 86400000) },
        },
      }),
    ]);
    return { total, authoritative, recent };
  });
}

/** Latest version of a knowledge record, skipping superseded ones. */
export async function findActiveKnowledge(
  tenantId: string,
  kind: KnowledgeKind,
  scope: KnowledgeScope,
  subjectKey: string,
  attribute?: string,
): Promise<KnowledgeRecord | null> {
  return runWithTenant({ organizationId: tenantId, source: "internal" }, () =>
    db.knowledgeRecord.findFirst({
      where: {
        organizationId: tenantId,
        kind,
        scope,
        subjectKey,
        attribute: attribute ?? null,
        status: { notIn: ["REJECTED"] },
        supersededById: null,
      },
      orderBy: { version: "desc" },
    }),
  );
}

/** All current knowledge across the tenant, for the dashboard. */
export async function listActiveKnowledge(
  tenantId: string,
  { limit = 50, cursor }: { limit?: number; cursor?: string } = {},
) {
  return runWithTenant({ organizationId: tenantId, source: "internal" }, () =>
    db.knowledgeRecord.findMany({
      where: {
        organizationId: tenantId,
        supersededById: null,
        status: { notIn: ["REJECTED"] },
      },
      take: limit + 1,
      cursor: cursor ? { id: cursor } : undefined,
      orderBy: { createdAt: "desc" },
    }),
  );
}
