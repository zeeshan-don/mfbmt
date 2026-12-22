import PDFDocument from "pdfkit";
import { db } from "./db";
import { getRate } from "./costing/fx";
import { monthBounds } from "./limits";
import { loadOptionProviderUsage, type OptionUsageSummary } from "./unattended/optionUsage";

export type MonthlyUsage = {
  month: string;
  enquiriesReceived: number;
  rfqsCreated: number;
  quotationsSent: number;
  searchQueries: number;
  optionProviderUsage: OptionUsageSummary | null;
  aiInputTokens: number;
  aiOutputTokens: number;
  aiCostUsd: number | null;
  aiCostKnownSubtotalUsd: number;
  aiCostUnvaluedCalls: number;
  aiCalls: number;
  fxRate: number | null;
  aiCostAed: number | null;
};

export async function getMonthlyUsage(month?: string): Promise<MonthlyUsage> {
  const { start, end, label } = monthBounds(month);
  const range = { gte: start, lt: end };
  const [enquiriesReceived, rfqsCreated, quotationsSent, searchQueries, ai, rate, optionProviderUsage] = await Promise.all([
    db.enquiry.count({ where: { createdAt: range } }),
    db.supplierQuote.count({ where: { createdAt: range } }),
    db.customerQuotation.count({ where: { sentAt: range } }),
    db.searchQuery.count({ where: { createdAt: range } }),
    db.aiUsage.aggregate({
      where: { createdAt: range },
      _sum: { inputTokens: true, outputTokens: true, estimatedCostUsd: true },
      _count: { _all: true, estimatedCostUsd: true },
    }),
    getRate("USD", "AED").catch(() => null),
    loadOptionProviderUsage({since:start,until:end}),
  ]);
  const aiCostUnvaluedCalls = ai._count._all - ai._count.estimatedCostUsd;
  const aiCostKnownSubtotalUsd = ai._sum.estimatedCostUsd ?? 0;
  const aiCostUsd = aiCostUnvaluedCalls ? null : aiCostKnownSubtotalUsd;
  return {
    month: label,
    enquiriesReceived,
    rfqsCreated,
    quotationsSent,
    searchQueries,
    optionProviderUsage,
    aiInputTokens: ai._sum.inputTokens ?? 0,
    aiOutputTokens: ai._sum.outputTokens ?? 0,
    aiCostUsd, aiCostKnownSubtotalUsd, aiCostUnvaluedCalls,
    aiCalls: ai._count._all,
    fxRate: rate?.rate ?? null,
    aiCostAed: rate && aiCostUsd != null ? aiCostUsd * rate.rate : null,
  };
}

function csvCell(value: string | number | null): string {
  const text = value == null ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

export function usageCsv(usage: MonthlyUsage): string {
  const rows: Array<[string, string | number | null]> = [
    ["month", usage.month],
    ["enquiries_received", usage.enquiriesReceived],
    ["rfqs_created", usage.rfqsCreated],
    ["quotations_sent", usage.quotationsSent],
    ["search_queries", usage.searchQueries],
    ["option_provider_requests_recorded", usage.optionProviderUsage?.providerRequests ?? null],
    ["option_provider_responses_reused", usage.optionProviderUsage?.reusedProviderResponses ?? null],
    ["option_recovery_provider_requests_recorded", usage.optionProviderUsage?.recoveryProviderRequests ?? null],
    ["option_provider_operations_unmeasured", usage.optionProviderUsage?.unknownOperations ?? null],
    ["option_provider_usage_incomplete", usage.optionProviderUsage ? String(usage.optionProviderUsage.incomplete) : "not recorded"],
    ["ai_calls", usage.aiCalls],
    ["ai_input_tokens", usage.aiInputTokens],
    ["ai_output_tokens", usage.aiOutputTokens],
    ["ai_cost_usd", usage.aiCostUsd?.toFixed(6) ?? null],
    ["ai_cost_known_subtotal_usd", usage.aiCostKnownSubtotalUsd.toFixed(6)],
    ["ai_cost_unvalued_calls", usage.aiCostUnvaluedCalls],
    ["ai_cost_basis", "recorded estimates, not a provider invoice"],
    ["usd_aed_rate", usage.fxRate],
    ["ai_cost_aed", usage.aiCostAed?.toFixed(2) ?? null],
  ];
  return ["metric,value", ...rows.map(([key, value]) => `${csvCell(key)},${csvCell(value)}`)].join("\r\n");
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
  doc.moveDown(0.4).fontSize(10).fillColor("#444").text(`Month: ${usage.month}`);
  doc.moveDown(1).fillColor("#111").fontSize(12).text("Commercial activity");
  const rows = [
    ["Enquiries received", String(usage.enquiriesReceived)],
    ["Supplier RFQs created", String(usage.rfqsCreated)],
    ["Quotations sent", String(usage.quotationsSent)],
    ["Search queries logged", String(usage.searchQueries)],
    ["Options provider requests recorded", usage.optionProviderUsage?.providerRequests == null ? "not recorded" : String(usage.optionProviderUsage.providerRequests)],
    ["Options provider responses reused", usage.optionProviderUsage?.reusedProviderResponses == null ? "not recorded" : String(usage.optionProviderUsage.reusedProviderResponses)],
    ["Options recovery requests recorded", usage.optionProviderUsage?.recoveryProviderRequests == null ? "not recorded" : String(usage.optionProviderUsage.recoveryProviderRequests)],
    ["AI calls", String(usage.aiCalls)],
    ["AI input tokens", String(usage.aiInputTokens)],
    ["AI output tokens", String(usage.aiOutputTokens)],
    ["Estimated AI cost (USD)", usage.aiCostUsd?.toFixed(4) ?? "incomplete"],
    ["Known AI estimate subtotal (USD)", usage.aiCostKnownSubtotalUsd.toFixed(4)],
    ["Calls without an estimate", String(usage.aiCostUnvaluedCalls)],
    ["USD → AED rate", usage.fxRate == null ? "not available" : usage.fxRate.toFixed(6)],
    ["Estimated AI cost (AED)", usage.aiCostAed?.toFixed(2) ?? "incomplete"],
  ];
  doc.moveDown(0.5).fontSize(10);
  for (const [label, value] of rows) doc.text(`${label}: ${value}`);
  if (usage.optionProviderUsage?.incomplete) doc.text("Some options search counts are unavailable; recorded counts are not a total.");
  doc.text("Options search counts do not report provider charges. AI costs are estimates, not an invoice.");
  doc.moveDown(1).fontSize(8).fillColor("#666").text("Generated from deterministic usage records. No supplier cost or margin is included.");
  doc.end();
  return finished;
}
