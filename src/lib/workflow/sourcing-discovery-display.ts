import { parseJson } from "../json";

export type DiscoveryDisplayRow = {
  enquiryItemId: string;
  status: string;
  resultJson: string;
  updatedAt: Date;
};

export function discoveryDisplay(row: DiscoveryDisplayRow | undefined) {
  if (!row) return null;
  const data = parseJson<{ action?: string; reason?: string; qualified?: unknown[] }>(row.resultJson, {});
  const qualified = Array.isArray(data?.qualified) ? data.qualified.length : 0;
  if (row.status === "DONE") {
    if (data?.action === "NONE") return { label: "Covered by stock", tone: "ok" as const, qualified };
    if (qualified > 0) return { label: "Supplier leads found", tone: "ok" as const, qualified };
    return { label: "No qualifying suppliers", tone: "warn" as const, qualified };
  }
  if (row.status === "FAILED") return { label: "Supplier search failed", tone: "warn" as const, qualified: 0 };
  if (row.status === "SKIPPED") return { label: "Sourcing skipped", tone: "warn" as const, qualified: 0 };
  return { label: row.status === "RUNNING" ? "Automatic sourcing running" : "Automatic sourcing pending", tone: "neutral" as const, qualified: 0 };
}

export function discoverySummary(rows: DiscoveryDisplayRow[]) {
  return {
    checked: rows.filter((row) => row.status === "DONE").length,
    leads: rows.filter((row) => discoveryDisplay(row)?.qualified).length,
    noMatch: rows.filter((row) => discoveryDisplay(row)?.label === "No qualifying suppliers").length,
    skipped: rows.filter((row) => row.status === "SKIPPED").length,
    failed: rows.filter((row) => row.status === "FAILED").length,
    waiting: rows.filter((row) => row.status === "PENDING" || row.status === "RUNNING").length,
  };
}
