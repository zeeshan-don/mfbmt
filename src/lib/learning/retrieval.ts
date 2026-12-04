import { db } from "@/lib/db";
import { runWithTenant } from "@/lib/tenant";
import { AUTHORITATIVE_KNOWLEDGE_STATUSES, type KnowledgeStatus } from "./types";

export interface EnquiryContext {
  tenantId: string;
  enquiryId?: string;
  itemDescriptions: string[];
  itemCategories: (string | null)[];
  supplierIds?: string[];
}

export interface RetrievedProductKnowledge {
  alias: { from: string; to: string } | null;
  specCorrection: Record<string, string>;
  categoryHint: string | null;
}

export interface SupplierKnowledgeSets {
  discoveredIds: Set<string>;
  quotedIds: Set<string>;
  selectedIds: Set<string>;
  deliveredIds: Set<string>;
  excludedIds: Set<string>;
}

export interface RetrievedWorkflowRule {
  /** Lifecycle state recorded on the rule. Only APPROVED/ACTIVE are returned. */
  ruleState: string;
  subjectKey: string;
  valueJson: Record<string, unknown>;
}

export interface RetrievedContext {
  products: RetrievedProductKnowledge[];
  suppliers: SupplierKnowledgeSets;
  preferences: Array<{
    scope: string;
    scopeRef?: string;
    attribute: string;
    valueJson: Record<string, unknown>;
  }>;
  activeWorkflowRules: RetrievedWorkflowRule[];
  similarEnquiryCount: number;
}

function parse(valueJson: string): Record<string, unknown> {
  try {
    return JSON.parse(valueJson) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Retrieve the *relevant* slice of business knowledge for one enquiry.
 *
 * Retrieval is deliberately bounded and deterministic: it looks up aliases and
 * spec corrections for the descriptions in front of it, supplier evidence for
 * the named suppliers, current preferences, approved workflow rules and a count
 * of comparable recent enquiries. It never replays history or ranks by model
 * confidence.
 */
export async function retrieveBusinessContext(ctx: EnquiryContext): Promise<RetrievedContext> {
  const tenantId = ctx.tenantId;

  return runWithTenant({ organizationId: tenantId, source: "internal" }, async () => {
    const authoritative = [...AUTHORITATIVE_KNOWLEDGE_STATUSES] as KnowledgeStatus[];

    // ── Product aliases and spec corrections ────────────────────────────────
    const productRows = await db.knowledgeRecord.findMany({
      where: {
        organizationId: tenantId,
        kind: { in: ["PRODUCT_ALIAS", "PRODUCT_SPEC"] },
        status: { in: authoritative },
        supersededById: null,
      },
      select: { kind: true, subjectKey: true, attribute: true, valueJson: true },
    });

    const aliasMap = new Map<string, { from: string; to: string }>();
    const specByDesc = new Map<string, Map<string, string>>();
    for (const row of productRows) {
      const value = parse(row.valueJson);
      if (row.kind === "PRODUCT_ALIAS") {
        // Aliases are keyed by the wording they replace, so a lookup by the
        // enquiry's own description finds the learned correction.
        if (typeof value.from === "string" && typeof value.to === "string") {
          const key = value.from.trim().toLowerCase();
          if (key && !aliasMap.has(key)) aliasMap.set(key, { from: value.from, to: value.to });
        }
        continue;
      }
      if (typeof value.field === "string" && value.value != null) {
        const fields = specByDesc.get(row.subjectKey) ?? new Map<string, string>();
        fields.set(value.field, String(value.value));
        specByDesc.set(row.subjectKey, fields);
      }
    }

    // ── Category hints (one batched lookup for descriptions still uncategorised) ──
    const hintKeys = ctx.itemDescriptions
      .map((desc, idx) => ({ key: desc.trim().toLowerCase(), category: ctx.itemCategories[idx] }))
      .filter((entry) => !entry.category?.trim() && entry.key)
      .map((entry) => entry.key);

    const categoryHints = new Map<string, string>();
    if (hintKeys.length > 0) {
      const hintRows = await db.knowledgeRecord.findMany({
        where: {
          organizationId: tenantId,
          kind: "PRODUCT_CATEGORY_HINT",
          status: { in: authoritative },
          supersededById: null,
          subjectKey: { in: [...new Set(hintKeys)] },
        },
        select: { subjectKey: true, valueJson: true },
      });
      for (const row of hintRows) {
        const value = parse(row.valueJson);
        if (typeof value.category === "string") categoryHints.set(row.subjectKey, value.category);
      }
    }

    const products: RetrievedProductKnowledge[] = ctx.itemDescriptions.map((desc, idx) => {
      const key = desc.trim().toLowerCase();
      const category = ctx.itemCategories[idx]?.trim();
      return {
        alias: aliasMap.get(key) ?? null,
        specCorrection: Object.fromEntries(specByDesc.get(key) ?? new Map<string, string>()),
        categoryHint: category ? null : categoryHints.get(key) ?? null,
      };
    });

    // ── Supplier evidence, only for the suppliers in front of us ─────────────
    const discoveredIds = new Set<string>();
    const quotedIds = new Set<string>();
    const selectedIds = new Set<string>();
    const deliveredIds = new Set<string>();
    const excludedIds = new Set<string>();

    const supplierIds = [...new Set(ctx.supplierIds ?? [])];
    if (supplierIds.length > 0) {
      const supplierRows = await db.knowledgeRecord.findMany({
        where: {
          organizationId: tenantId,
          kind: { in: ["SUPPLIER_CAPABILITY", "SUPPLIER_OBSERVATION", "SUPPLIER_EXCLUDED"] },
          status: { in: ["DISCOVERED", "RAW_SOURCE", "HUMAN_CORRECTED", "CONFIRMED_OUTCOME"] },
          supersededById: null,
          subjectKey: { in: supplierIds },
        },
        select: { subjectKey: true, attribute: true, valueJson: true },
      });

      for (const row of supplierRows) {
        const value = parse(row.valueJson);
        const claim = typeof value.claim === "string" ? value.claim : null;
        if (row.attribute === "discovered") discoveredIds.add(row.subjectKey);
        if (row.attribute === "quoted" || claim === "QUOTED") quotedIds.add(row.subjectKey);
        if (row.attribute === "selected" || claim === "SELECTED") selectedIds.add(row.subjectKey);
        if (row.attribute === "delivered" || claim === "DELIVERED") deliveredIds.add(row.subjectKey);
        if (row.attribute === "excluded" || claim === "EXCLUDED") excludedIds.add(row.subjectKey);
      }
    }

    // ── Tenant preferences and trusted workflow rules ────────────────────────
    const preferenceRows = await db.knowledgeRecord.findMany({
      where: {
        organizationId: tenantId,
        kind: "BUSINESS_PREFERENCE",
        status: "VERIFIED",
        supersededById: null,
      },
      select: { scope: true, scopeRef: true, attribute: true, valueJson: true },
    });

    const ruleRows = await db.knowledgeRecord.findMany({
      where: {
        organizationId: tenantId,
        kind: "WORKFLOW_RULE",
        status: "APPROVED",
        supersededById: null,
      },
      select: { subjectKey: true, valueJson: true },
    });

    const activeWorkflowRules: RetrievedWorkflowRule[] = ruleRows.map((row) => {
      const value = parse(row.valueJson);
      return {
        ruleState: typeof value.state === "string" ? value.state : "APPROVED",
        subjectKey: row.subjectKey,
        valueJson: value,
      };
    });

    // ── Bounded comparable-history count (never a history dump) ──────────────
    let similarEnquiryCount = 0;
    if (ctx.enquiryId) {
      similarEnquiryCount = await db.enquiry.count({
        where: {
          organizationId: tenantId,
          status: { in: ["APPROVED", "RESULTS_READY"] },
          createdAt: { gte: new Date(Date.now() - 90 * 86400000) },
          id: { not: ctx.enquiryId },
        },
      });
    }

    return {
      products,
      suppliers: { discoveredIds, quotedIds, selectedIds, deliveredIds, excludedIds },
      preferences: preferenceRows.map((row) => ({
        scope: row.scope,
        scopeRef: row.scopeRef ?? undefined,
        attribute: row.attribute ?? "",
        valueJson: parse(row.valueJson),
      })),
      activeWorkflowRules,
      similarEnquiryCount,
    };
  });
}
