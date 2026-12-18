import { expect, it } from "vitest";
import { discoveryDisplay, discoverySummary, providerOutcomeLabel, publicLeadUrl } from "../src/lib/workflow/sourcing-discovery-display";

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

it("shows provider outcomes without exposing raw provider text", () => {
  expect(providerOutcomeLabel("PARTIAL")).toBe("Web search returned no usable results");
  expect(providerOutcomeLabel("FAILED")).toBe("Web search failed");
  expect(providerOutcomeLabel("authorization: SECRET")).toBeNull();
});

it("only links public HTTP(S) sources and removes URL tokens", () => {
  expect(publicLeadUrl("https://vendor.example/catalog?token=secret#item")).toBe("https://vendor.example/catalog");
  expect(publicLeadUrl("https://username:password@vendor.example")).toBeNull();
  expect(publicLeadUrl("http://127.0.0.1/")).toBeNull();
  expect(publicLeadUrl("javascript:alert(1)")).toBeNull();
});
