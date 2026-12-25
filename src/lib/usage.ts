import PDFDocument from "pdfkit";
import { db } from "./db";
import { getRate } from "./costing/fx";
import { env } from "./env";
import { monthBounds } from "./limits";
import { loadOptionProviderUsage, type OptionUsageSummary } from "./unattended/optionUsage";
import { countBillableEnquiries } from "./billing/enquiryMeter";

export type EnquiryProviderCost = {
  provider: string;
  model: string;
  service: string;
  calls: number;
  retries: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  costAed: number;
  unvaluedCalls: number;
};

export type EnquiryCostRollup = {
  enquiryId: string;
  publicRef: string | null;
  aiCalls: number;
  aiRetries: number;
  aiInputTokens: number;
  aiCachedInputTokens: number;
  aiOutputTokens: number;
  aiCostUsd: number;
  aiUnvaluedCalls: number;
  researchProviderCalls: number;
  researchCostAed: number;
  researchUnpricedCalls: number;
  fxRate: number | null;
  totalEstimatedCostAed: number | null;
  providers: EnquiryProviderCost[];
};

export type MonthlyUsage = {
  month: string;
  enquiriesReceived: number;
  billableEnquiries: number;
  rfqsCreated: number;
  quotationsSent: number;
  searchQueries: number;
  optionProviderUsage: OptionUsageSummary | null;
  aiInputTokens: number;
  aiCachedInputTokens: number;
  aiOutputTokens: number;
  aiRetryCount: number;
  aiCostUsd: number | null;
  aiCostKnownSubtotalUsd: number;
  aiCostUnvaluedCalls: number;
  aiCalls: number;
  researchProviderCalls: number;
  researchCostAed: number;
  researchUnpricedCalls: number;
  fxRate: number | null;
  aiCostAed: number | null;
  totalEstimatedCostAed: number | null;
  perEnquiryCosts: EnquiryCostRollup[];
};

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

async function resolveUsdAedRate(): Promise<number | null> {
  const rate = await getRate("USD", "AED").catch(() => null);
  if (rate?.rate && Number.isFinite(rate.rate) && rate.rate > 0) return rate.rate;
  return Number.isFinite(env.FIXED_USD_AED) && env.FIXED_USD_AED > 0 ? env.FIXED_USD_AED : null;
}

/**
 * Complete per-enquiry cost rollup across ALL AI models (including cached_tokens
 * and retries) AND ALL search/research providers (Tavily, Serper, Brave, OpenAI
 * web_search) linked by indexed enquiryId (plus ResearchRun.enquiryId).
 */
export async function getEnquiryCostRollup(enquiryId: string): Promise<EnquiryCostRollup> {
  const [enquiry, aiRows, resRows, fxRate] = await Promise.all([
    db.enquiry.findFirst({ where: { id: enquiryId }, select: { id: true, publicRef: true } }),
    db.aiUsage.findMany({
      where: { enquiryId },
      select: {
        provider: true,
        model: true,
        jobType: true,
        inputTokens: true,
        cachedInputTokens: true,
        outputTokens: true,
        estimatedCostUsd: true,
        retryCount: true,
      },
    }),
    db.researchCostReservation.findMany({
      where: {
        OR: [{ enquiryId }, { run: { enquiryId } }],
        status: { in: ["RESERVED", "SETTLED", "UNPRICED_RESERVED", "UNPRICED_SETTLED"] },
      },
      select: {
        provider: true,
        service: true,
        model: true,
        status: true,
        monetaryCovered: true,
        requestCount: true,
        reservedCostAed: true,
        actualCostAed: true,
      },
    }),
    resolveUsdAedRate(),
  ]);

  const byKey = new Map<string, EnquiryProviderCost>();
  let aiCalls = 0;
  let aiRetries = 0;
  let aiInputTokens = 0;
  let aiCachedInputTokens = 0;
  let aiOutputTokens = 0;
  let aiCostUsd = 0;
  let aiUnvaluedCalls = 0;

  for (const row of aiRows) {
    aiCalls += 1;
    aiRetries += row.retryCount ?? 0;
    aiInputTokens += row.inputTokens;
    aiCachedInputTokens += row.cachedInputTokens ?? 0;
    aiOutputTokens += row.outputTokens;
    if (row.estimatedCostUsd == null) {
      aiUnvaluedCalls += 1;
    } else {
      aiCostUsd += row.estimatedCostUsd;
    }
    const key = ["AI", row.provider, row.model].join("|");
    const entry = byKey.get(key) ?? {
      provider: row.provider,
      model: row.model,
      service: "AI",
      calls: 0,
      retries: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      costAed: 0,
      unvaluedCalls: 0,
    };
    entry.calls += 1;
    entry.retries += row.retryCount ?? 0;
    entry.inputTokens += row.inputTokens;
    entry.cachedInputTokens += row.cachedInputTokens ?? 0;
    entry.outputTokens += row.outputTokens;
    if (row.estimatedCostUsd == null) {
      entry.unvaluedCalls += 1;
    } else {
      entry.costUsd = round6(entry.costUsd + row.estimatedCostUsd);
      if (fxRate != null) entry.costAed = round6(entry.costAed + row.estimatedCostUsd * fxRate);
    }
    byKey.set(key, entry);
  }

  let researchProviderCalls = 0;
  let researchCostAed = 0;
  let researchUnpricedCalls = 0;

  for (const row of resRows) {
    researchProviderCalls += row.requestCount;
    const rowAed = row.monetaryCovered
      ? Number(row.status === "RESERVED" ? row.reservedCostAed : row.actualCostAed ?? row.reservedCostAed)
      : 0;
    if (!row.monetaryCovered) {
      researchUnpricedCalls += row.requestCount;
    } else {
      researchCostAed += rowAed;
    }
    const key = [row.service, row.provider, row.model ?? "*"].join("|");
    const entry = byKey.get(key) ?? {
      provider: row.provider,
      model: row.model ?? "*",
      service: row.service,
      calls: 0,
      retries: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      costAed: 0,
      unvaluedCalls: 0,
    };
    entry.calls += row.requestCount;
    if (!row.monetaryCovered) {
      entry.unvaluedCalls += row.requestCount;
    } else {
      entry.costAed = round6(entry.costAed + rowAed);
      if (fxRate != null && fxRate > 0) entry.costUsd = round6(entry.costUsd + rowAed / fxRate);
    }
    byKey.set(key, entry);
  }

  const aiCostAed = fxRate != null && aiUnvaluedCalls === 0 ? aiCostUsd * fxRate : null;
  const totalEstimatedCostAed =
    aiCostAed != null && researchUnpricedCalls === 0 ? round6(aiCostAed + researchCostAed) : null;

  return {
    enquiryId,
    publicRef: enquiry?.publicRef ?? null,
    aiCalls,
    aiRetries,
    aiInputTokens,
    aiCachedInputTokens,
    aiOutputTokens,
    aiCostUsd: round6(aiCostUsd),
    aiUnvaluedCalls,
    researchProviderCalls,
    researchCostAed: round6(researchCostAed),
    researchUnpricedCalls,
    fxRate,
    totalEstimatedCostAed,
    providers: [...byKey.values()].sort((a, b) => (a.service + a.provider + a.model).localeCompare(b.service + b.provider + b.model)),
  };
}

export async function getMonthlyEnquiryCostRollups(month?: string, limit = 50): Promise<EnquiryCostRollup[]> {
  const { start, end } = monthBounds(month);
  const range = { gte: start, lt: end };
  const [aiGroups, resRows] = await Promise.all([
    db.aiUsage.groupBy({
      by: ["enquiryId"],
      where: { createdAt: range, enquiryId: { not: null } },
      _count: { _all: true },
    }),
    db.researchCostReservation.findMany({
      where: { createdAt: range },
      select: { enquiryId: true, runId: true },
    }),
  ]);
  const ids = new Set<string>();
  for (const g of aiGroups) if (g.enquiryId) ids.add(g.enquiryId);
  const missingRunIds = [...new Set(resRows.filter((r) => !r.enquiryId).map((r) => r.runId))];
  const runById = missingRunIds.length
    ? new Map((await db.researchRun.findMany({ where: { id: { in: missingRunIds } }, select: { id: true, enquiryId: true } })).map((r) => [r.id, r.enquiryId]))
    : new Map<string, string>();
  for (const r of resRows) {
    const id = r.enquiryId ?? runById.get(r.runId);
    if (id) ids.add(id);
  }
  const selected = [...ids].slice(0, Math.max(1, limit));
  const rollups = await Promise.all(selected.map((id) => getEnquiryCostRollup(id)));
  return rollups.sort((a, b) => (b.totalEstimatedCostAed ?? -1) - (a.totalEstimatedCostAed ?? -1));
}

export async function getMonthlyUsage(month?: string): Promise<MonthlyUsage> {
  const { start, end, label } = monthBounds(month);
  const range = { gte: start, lt: end };
  const [
    enquiriesReceived,
    billableEnquiries,
    rfqsCreated,
    quotationsSent,
    searchQueries,
    ai,
    researchRows,
    rate,
    optionProviderUsage,
    perEnquiryCosts,
  ] = await Promise.all([
    db.enquiry.count({ where: { createdAt: range } }),
    countBillableEnquiries(range),
    db.supplierQuote.count({ where: { createdAt: range } }),
    db.customerQuotation.count({ where: { sentAt: range } }),
    db.searchQuery.count({ where: { createdAt: range } }),
    db.aiUsage.aggregate({
      where: { createdAt: range },
      _sum: { inputTokens: true, cachedInputTokens: true, outputTokens: true, estimatedCostUsd: true, retryCount: true },
      _count: { _all: true, estimatedCostUsd: true },
    }),
    db.researchCostReservation.findMany({
      where: {
        createdAt: range,
        status: { in: ["RESERVED", "SETTLED", "UNPRICED_RESERVED", "UNPRICED_SETTLED"] },
      },
      select: { status: true, monetaryCovered: true, requestCount: true, reservedCostAed: true, actualCostAed: true },
    }),
    getRate("USD", "AED").catch(() => null),
    loadOptionProviderUsage({ since: start, until: end }),
    getMonthlyEnquiryCostRollups(month, 25),
  ]);
  const aiCostUnvaluedCalls = ai._count._all - ai._count.estimatedCostUsd;
  const aiCostKnownSubtotalUsd = ai._sum.estimatedCostUsd ?? 0;
  const aiCostUsd = aiCostUnvaluedCalls ? null : aiCostKnownSubtotalUsd;
  let researchProviderCalls = 0;
  let researchCostAed = 0;
  let researchUnpricedCalls = 0;
  for (const row of researchRows) {
    researchProviderCalls += row.requestCount;
    if (!row.monetaryCovered) {
      researchUnpricedCalls += row.requestCount;
    } else {
      researchCostAed += Number(row.status === "RESERVED" ? row.reservedCostAed : row.actualCostAed ?? row.reservedCostAed);
    }
  }
  const fxRate = rate?.rate ?? null;
  const aiCostAed = fxRate != null && aiCostUsd != null ? aiCostUsd * fxRate : null;
  const totalEstimatedCostAed =
    aiCostAed != null && researchUnpricedCalls === 0 ? round6(aiCostAed + researchCostAed) : null;
  return {
    month: label,
    enquiriesReceived,
    billableEnquiries,
    rfqsCreated,
    quotationsSent,
    searchQueries,
    optionProviderUsage,
    aiInputTokens: ai._sum.inputTokens ?? 0,
    aiCachedInputTokens: ai._sum.cachedInputTokens ?? 0,
    aiOutputTokens: ai._sum.outputTokens ?? 0,
    aiRetryCount: ai._sum.retryCount ?? 0,
    aiCostUsd,
    aiCostKnownSubtotalUsd,
    aiCostUnvaluedCalls,
    aiCalls: ai._count._all,
    researchProviderCalls,
    researchCostAed: round6(researchCostAed),
    researchUnpricedCalls,
    fxRate,
    aiCostAed,
    totalEstimatedCostAed,
    perEnquiryCosts,
  };
}

function csvCell(value: string | number | null): string {
  const text = value == null ? "" : String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

export function usageCsv(usage: MonthlyUsage): string {
  const rows: Array<[string, string | number | null]> = [
    ["month", usage.month],
    ["enquiries_received", usage.enquiriesReceived],
    ["billable_demand_enquiries", usage.billableEnquiries],
    ["rfqs_created", usage.rfqsCreated],
    ["quotations_sent", usage.quotationsSent],
    ["search_queries", usage.searchQueries],
    ["option_provider_requests_recorded", usage.optionProviderUsage?.providerRequests ?? null],
    ["option_provider_responses_reused", usage.optionProviderUsage?.reusedProviderResponses ?? null],
    ["option_recovery_provider_requests_recorded", usage.optionProviderUsage?.recoveryProviderRequests ?? null],
    ["option_provider_operations_unmeasured", usage.optionProviderUsage?.unknownOperations ?? null],
    ["option_provider_usage_incomplete", usage.optionProviderUsage ? String(usage.optionProviderUsage.incomplete) : "not recorded"],
    ["ai_calls", usage.aiCalls],
    ["ai_retries", usage.aiRetryCount],
    ["ai_input_tokens", usage.aiInputTokens],
    ["ai_cached_input_tokens", usage.aiCachedInputTokens],
    ["ai_output_tokens", usage.aiOutputTokens],
    ["ai_cost_usd", usage.aiCostUsd?.toFixed(6) ?? null],
    ["ai_cost_known_subtotal_usd", usage.aiCostKnownSubtotalUsd.toFixed(6)],
    ["ai_cost_unvalued_calls", usage.aiCostUnvaluedCalls],
    ["research_provider_calls", usage.researchProviderCalls],
    ["research_cost_aed", usage.researchCostAed.toFixed(6)],
    ["research_unpriced_calls", usage.researchUnpricedCalls],
    ["ai_cost_basis", "recorded estimates, not a provider invoice"],
    ["usd_aed_rate", usage.fxRate],
    ["ai_cost_aed", usage.aiCostAed?.toFixed(2) ?? null],
    ["total_estimated_cost_aed", usage.totalEstimatedCostAed?.toFixed(2) ?? null],
  ];
  const lines = ["metric,value", ...rows.map(([key, value]) => csvCell(key) + "," + csvCell(value))];
  if (usage.perEnquiryCosts.length > 0) {
    lines.push("");
    lines.push("enquiry_id,public_ref,ai_calls,ai_retries,ai_input_tokens,ai_cached_input_tokens,ai_output_tokens,ai_cost_usd,research_calls,research_cost_aed,total_cost_aed");
    for (const e of usage.perEnquiryCosts) {
      lines.push([
        csvCell(e.enquiryId),
        csvCell(e.publicRef),
        csvCell(e.aiCalls),
        csvCell(e.aiRetries),
        csvCell(e.aiInputTokens),
        csvCell(e.aiCachedInputTokens),
        csvCell(e.aiOutputTokens),
        csvCell(e.aiCostUsd.toFixed(6)),
        csvCell(e.researchProviderCalls),
        csvCell(e.researchCostAed.toFixed(6)),
        csvCell(e.totalEstimatedCostAed?.toFixed(6) ?? null),
      ].join(","));
    }
  }
  return lines.join("\r\n");
}

export function enquiryCostCsv(rollup: EnquiryCostRollup): string {
  const lines = [
    "service,provider,model,calls,retries,input_tokens,cached_input_tokens,output_tokens,cost_usd,cost_aed,unvalued_calls",
    ...rollup.providers.map((p) =>
      [
        csvCell(p.service),
        csvCell(p.provider),
        csvCell(p.model),
        csvCell(p.calls),
        csvCell(p.retries),
        csvCell(p.inputTokens),
        csvCell(p.cachedInputTokens),
        csvCell(p.outputTokens),
        csvCell(p.costUsd.toFixed(6)),
        csvCell(p.costAed.toFixed(6)),
        csvCell(p.unvaluedCalls),
      ].join(","),
    ),
  ];
  return lines.join("\r\n");
}

export async function usagePdf(usage: MonthlyUsage): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 48 });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  doc.fontSize(18).text("Monthly usage report", { underline: true });
  doc.moveDown(0.4).fontSize(10).fillColor("#444").text("Month: " + usage.month);
  doc.moveDown(1).fillColor("#111").fontSize(12).text("Commercial activity");
  const rows = [
    ["Enquiries received", String(usage.enquiriesReceived)],
    ["Billable demand enquiries", String(usage.billableEnquiries)],
    ["Supplier RFQs created", String(usage.rfqsCreated)],
    ["Quotations sent", String(usage.quotationsSent)],
    ["Search queries logged", String(usage.searchQueries)],
    ["Options provider requests recorded", usage.optionProviderUsage?.providerRequests == null ? "not recorded" : String(usage.optionProviderUsage.providerRequests)],
    ["Options provider responses reused", usage.optionProviderUsage?.reusedProviderResponses == null ? "not recorded" : String(usage.optionProviderUsage.reusedProviderResponses)],
    ["Options recovery requests recorded", usage.optionProviderUsage?.recoveryProviderRequests == null ? "not recorded" : String(usage.optionProviderUsage.recoveryProviderRequests)],
    ["AI calls", String(usage.aiCalls)],
    ["AI retries", String(usage.aiRetryCount)],
    ["AI input tokens", String(usage.aiInputTokens)],
    ["AI cached input tokens", String(usage.aiCachedInputTokens)],
    ["AI output tokens", String(usage.aiOutputTokens)],
    ["Estimated AI cost (USD)", usage.aiCostUsd?.toFixed(4) ?? "incomplete"],
    ["Known AI estimate subtotal (USD)", usage.aiCostKnownSubtotalUsd.toFixed(4)],
    ["Calls without an estimate", String(usage.aiCostUnvaluedCalls)],
    ["Research provider calls", String(usage.researchProviderCalls)],
    ["Research provider cost (AED)", usage.researchCostAed.toFixed(4)],
    ["USD -> AED rate", usage.fxRate == null ? "not available" : usage.fxRate.toFixed(6)],
    ["Estimated AI cost (AED)", usage.aiCostAed?.toFixed(2) ?? "incomplete"],
    ["Total estimated cost (AED)", usage.totalEstimatedCostAed?.toFixed(2) ?? "incomplete"],
  ];
  doc.moveDown(0.5).fontSize(10);
  for (const [label, value] of rows) doc.text(label + ": " + value);
  if (usage.optionProviderUsage?.incomplete) doc.text("Some options search counts are unavailable; recorded counts are not a total.");
  doc.text("Options search counts do not report provider charges. AI costs are estimates, not an invoice.");
  doc.moveDown(1).fontSize(8).fillColor("#666").text("Generated from deterministic usage records. No supplier cost or margin is included.");
  doc.end();
  return finished;
}
