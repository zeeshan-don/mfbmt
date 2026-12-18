import { expect, it } from "vitest";
import { discoveryDisplay, discoverySummary } from "../src/lib/workflow/sourcing-discovery-display";

const row = (status: string, data: object = {}) => ({
  enquiryItemId: "line", status, resultJson: JSON.stringify(data), updatedAt: new Date(0),
});

it("reports a completed unattended run with zero candidates, without claiming a successful web search", () => {
  const rows = Array.from({ length: 47 }, () => row("DONE", { action: "DISCOVER", qualified: [] }));
  expect(discoveryDisplay(rows[0])?.label).toBe("No qualifying suppliers");
  expect(discoverySummary(rows)).toEqual({ checked: 47, leads: 0, noMatch: 47, skipped: 0, failed: 0, waiting: 0 });
});

it("distinguishes queued, stock-covered, skipped, failed and positive discovery", () => {
  const rows = [row("PENDING"), row("SKIPPED"), row("FAILED"),
    row("DONE", { action: "NONE" }), row("DONE", { action: "DISCOVER", qualified: [{ supplierId: "s" }] })];
  expect(discoverySummary(rows)).toEqual({ checked: 2, leads: 1, noMatch: 0, skipped: 1, failed: 1, waiting: 1 });
  expect(discoveryDisplay(rows[3])?.label).toBe("Covered by stock");
  expect(discoveryDisplay(rows[4])?.label).toBe("Supplier leads found");
  expect(discoveryDisplay(undefined)).toBeNull();
});
