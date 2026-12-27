import { db } from "./db";
import { env } from "./env";
import { getCurrentOrganization } from "./organization";
import { getSettingJson, setSettingJson } from "./settings";
import { getRate } from "./costing/fx";

export type OrgLimits = {
  maxItemsPerEnquiry: number;
  maxSearchQueriesPerItem: number;
  /**
   * Automatic sourcing strategy for eligible lines.
   *
   * DEEP (default) runs the multi-stage supplier-research workflow; QUICK keeps
   * the cheaper one-pass search. Both obey the same organization budget policy.
   */
  sourcingMode: "DEEP" | "QUICK";
  /** Supplier RFQ drafts prepared per sourced line (always approval-gated). */
  maxDraftRfqsPerItem: number;
  webSearchEnabled: boolean;
  monthlyAiBudgetAed: number;
  monthlyEnquiryAllowance: number;
  searchCacheTtlDays: number;
  lowConfidenceSecondPass: boolean;
  supplierAutoSendVerified: boolean;
  sourcingAutoApprove: boolean;
  sourcingAutoApproveValueLimitAed: number;
  sourcingAutoApproveEnquiryTotalAed: number;
  slaOverdueHours: number;
};

const GENERAL_DEFAULTS: OrgLimits = {
  maxItemsPerEnquiry: 5,
  // A supplier-discovery pass needs distinct query intents: exact
  // specification, terminology, manufacturer, distributor, region, catalogue
  // and directory/storefront discovery. Two or three phrases never covered
  // that, which is why shallow runs returned 0-1 suppliers.
  maxSearchQueriesPerItem: 8,
  sourcingMode: "DEEP",
  maxDraftRfqsPerItem: 5,
  webSearchEnabled: true,
  monthlyAiBudgetAed: 500,
  monthlyEnquiryAllowance: 3000,
  searchCacheTtlDays: 7,
  lowConfidenceSecondPass: false,
  supplierAutoSendVerified: false,
  sourcingAutoApprove: false,
  sourcingAutoApproveValueLimitAed: 5000,
  sourcingAutoApproveEnquiryTotalAed: 20000,
  slaOverdueHours: 48,
};

const OGS_DEFAULTS: OrgLimits = {
  ...GENERAL_DEFAULTS,
  maxItemsPerEnquiry: 10,
  maxSearchQueriesPerItem: 8,
  monthlyAiBudgetAed: 1500,
  monthlyEnquiryAllowance: 6000,
};

const LIMITS_KEY = "commercial.limits";

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function defaultLimitsForProfile(profile?: string | null): OrgLimits {
  return profile === "INDUSTRIAL" ? OGS_DEFAULTS : GENERAL_DEFAULTS;
}
/** All transactional readers must resolve the same existing stored/default
 * rule. An explicit owner false is always authoritative. */
export function effectiveWebSearchEnabled(value: unknown, defaults: Pick<OrgLimits,"webSearchEnabled">) {
  return typeof value === "boolean" ? value : defaults.webSearchEnabled;
}
export async function getDefaultLimits(): Promise<OrgLimits> {
  const organization = await getCurrentOrganization().catch(() => null);
  return defaultLimitsForProfile(organization?.procurementProfile);
}

export async function getOrgLimits(): Promise<OrgLimits> {
  const [defaults, stored] = await Promise.all([
    getDefaultLimits(),
    getSettingJson<Partial<OrgLimits>>(LIMITS_KEY, {}),
  ]);
  return {
    maxItemsPerEnquiry: clampNumber(stored.maxItemsPerEnquiry, defaults.maxItemsPerEnquiry, 1, 50),
    maxSearchQueriesPerItem: clampNumber(stored.maxSearchQueriesPerItem, defaults.maxSearchQueriesPerItem, 1, 20),
    sourcingMode: stored.sourcingMode === "QUICK" ? "QUICK" : "DEEP",
    maxDraftRfqsPerItem: clampNumber(stored.maxDraftRfqsPerItem, defaults.maxDraftRfqsPerItem, 0, 20),
    webSearchEnabled: effectiveWebSearchEnabled(stored.webSearchEnabled, defaults),
    monthlyAiBudgetAed: clampNumber(stored.monthlyAiBudgetAed, defaults.monthlyAiBudgetAed, 0, 100_000),
    monthlyEnquiryAllowance: clampNumber(stored.monthlyEnquiryAllowance, defaults.monthlyEnquiryAllowance, 0, 100_000),
    slaOverdueHours: clampNumber(stored.slaOverdueHours, defaults.slaOverdueHours, 1, 720),
    searchCacheTtlDays: clampNumber(stored.searchCacheTtlDays, defaults.searchCacheTtlDays, 1, 90),
    lowConfidenceSecondPass: stored.lowConfidenceSecondPass === true,
    supplierAutoSendVerified: stored.supplierAutoSendVerified === true,
    sourcingAutoApprove: stored.sourcingAutoApprove === undefined ? false : stored.sourcingAutoApprove === true,
    sourcingAutoApproveValueLimitAed: clampNumber(stored.sourcingAutoApproveValueLimitAed, 5000, 0, 1_000_000),
    sourcingAutoApproveEnquiryTotalAed: clampNumber(stored.sourcingAutoApproveEnquiryTotalAed, 20000, 0, 10_000_000),
  };
}

export async function saveOrgLimits(input: Partial<OrgLimits>): Promise<OrgLimits> {
  const current = await getOrgLimits();
  const next: OrgLimits = {
    ...current,
    ...input,
    maxItemsPerEnquiry: clampNumber(input.maxItemsPerEnquiry ?? current.maxItemsPerEnquiry, current.maxItemsPerEnquiry, 1, 50),
    maxSearchQueriesPerItem: clampNumber(input.maxSearchQueriesPerItem ?? current.maxSearchQueriesPerItem, current.maxSearchQueriesPerItem, 1, 20),
    sourcingMode: input.sourcingMode === "QUICK" ? "QUICK" : input.sourcingMode === "DEEP" ? "DEEP" : current.sourcingMode,
    maxDraftRfqsPerItem: clampNumber(input.maxDraftRfqsPerItem ?? current.maxDraftRfqsPerItem, current.maxDraftRfqsPerItem, 0, 20),
    monthlyAiBudgetAed: clampNumber(input.monthlyAiBudgetAed ?? current.monthlyAiBudgetAed, current.monthlyAiBudgetAed, 0, 100_000),
    monthlyEnquiryAllowance: clampNumber(input.monthlyEnquiryAllowance ?? current.monthlyEnquiryAllowance, current.monthlyEnquiryAllowance, 0, 100_000),
    searchCacheTtlDays: clampNumber(input.searchCacheTtlDays ?? current.searchCacheTtlDays, current.searchCacheTtlDays, 1, 90),
    supplierAutoSendVerified: input.supplierAutoSendVerified ?? current.supplierAutoSendVerified,
    sourcingAutoApprove: input.sourcingAutoApprove ?? current.sourcingAutoApprove,
    sourcingAutoApproveValueLimitAed: clampNumber(input.sourcingAutoApproveValueLimitAed ?? current.sourcingAutoApproveValueLimitAed, current.sourcingAutoApproveValueLimitAed, 0, 1_000_000),
    sourcingAutoApproveEnquiryTotalAed: clampNumber(input.sourcingAutoApproveEnquiryTotalAed ?? current.sourcingAutoApproveEnquiryTotalAed, current.sourcingAutoApproveEnquiryTotalAed, 0, 10_000_000),
    slaOverdueHours: clampNumber(input.slaOverdueHours ?? current.slaOverdueHours, current.slaOverdueHours, 1, 720),
  };
  await setSettingJson(LIMITS_KEY, next);
  return next;
}

export function monthBounds(month?: string): { start: Date; end: Date; label: string } {
  const selected = /^\d{4}-\d{2}$/.test(month ?? "") ? (month as string) : new Date().toISOString().slice(0, 7);
  const start = new Date(`${selected}-01T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return { start, end, label: selected };
}

export async function aiBudgetStatus(limit?: OrgLimits): Promise<{
  allowed: boolean;
  spentAed: number | null;
  budgetAed: number;
  reason: "UNVALUED_CALLS" | "NO_FX" | "AT_LIMIT" | null;
  warning: "NONE" | "80" | "100";
}> {
  const limits = limit ?? (await getOrgLimits());
  const { start, end } = monthBounds();
  const sum = await db.aiUsage.aggregate({
    where: { createdAt: { gte: start, lt: end } },
    _count: { _all: true, estimatedCostUsd: true },
    _sum: { estimatedCostUsd: true },
  });
  if (sum._count.estimatedCostUsd !== sum._count._all) {
    return { allowed: false, spentAed: null, budgetAed: limits.monthlyAiBudgetAed, warning: "100", reason: "UNVALUED_CALLS" };
  }
  const usd = sum._sum.estimatedCostUsd ?? 0;
  const rate = await getRate("USD", "AED").catch(() => null);
  // An unvalued budget must never fail open. Use the explicitly configured
  // USD/AED peg when live FX is unavailable; if even that is unset, block and
  // report it rather than allowing unbounded spending.
  const fallbackRate = Number.isFinite(env.FIXED_USD_AED) && env.FIXED_USD_AED > 0 ? env.FIXED_USD_AED : null;
  const effectiveRate = rate?.rate ?? fallbackRate;
  const researchRows = await db.researchCostReservation.groupBy({
    by: ["status"],
    where: { createdAt: { gte: start, lt: end }, monetaryCovered: true, status: { in: ["RESERVED", "SETTLED"] } },
    _sum: { reservedCostAed: true, actualCostAed: true },
  });
  const researchAed = researchRows.reduce(
    (acc, row) => acc + Number(row.status === "RESERVED" ? row._sum.reservedCostAed ?? 0 : row._sum.actualCostAed ?? 0),
    0,
  );
  const spentAed = effectiveRate == null ? null : usd * effectiveRate + researchAed;
  if (spentAed == null) {
    return { allowed: false, spentAed: null, budgetAed: limits.monthlyAiBudgetAed, warning: "100", reason: "NO_FX" };
  }
  const warning = spentAed >= limits.monthlyAiBudgetAed ? "100" : spentAed >= limits.monthlyAiBudgetAed * 0.8 ? "80" : "NONE";
  return {
    allowed: limits.monthlyAiBudgetAed === 0 ? false : spentAed < limits.monthlyAiBudgetAed,
    spentAed,
    budgetAed: limits.monthlyAiBudgetAed,
    reason: warning === "100" ? "AT_LIMIT" : null,
    warning,
  };
}

export async function enquiryAllowanceStatus(limit?: OrgLimits): Promise<{
  used: number;
  allowance: number;
  warning: "NONE" | "80" | "100";
  allowed: boolean;
}> {
  const limits = limit ?? (await getOrgLimits());
  const { start } = monthBounds();
  const used = await db.enquiry.count({ where: { createdAt: { gte: start } } });
  const warning = used >= limits.monthlyEnquiryAllowance ? "100" : used >= limits.monthlyEnquiryAllowance * 0.8 ? "80" : "NONE";
  return { used, allowance: limits.monthlyEnquiryAllowance, warning, allowed: limits.monthlyEnquiryAllowance === 0 ? false : used < limits.monthlyEnquiryAllowance };
}
