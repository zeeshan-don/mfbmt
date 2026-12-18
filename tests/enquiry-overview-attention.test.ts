import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { EnquiryWorkspaceOverview } from "@/components/enquiry-workspace-overview";
import { enquiryOverviewAttention } from "@/lib/enquiries/overview-attention";

const makeLine = (lineNo: number) => ({ id: `item-${lineNo}`, lineNo, covered: false, needsProductReview: false });
const makeSearch = (lineNo: number, status: string, result: Record<string, unknown> = {}) => ({
  enquiryItemId: `item-${lineNo}`, status, resultJson: JSON.stringify(result), updatedAt: new Date(0),
});
const reviewLead = (lineNo: number, spec: boolean) => ({
  enquiryItemId: `item-${lineNo}`, url: "https://example.test/catalogue", outcome: null, missingCompoundSize: spec,
  check: "INCOMPLETE", email: "false", reviewEmail: "true",
});

function fixture0003() {
  const lines = Array.from({ length: 19 }, (_, index) => makeLine(index + 1));
  return enquiryOverviewAttention({
    lines,
    discovery: lines.map(({ lineNo }) => makeSearch(lineNo, "DONE", {
      action: "DISCOVER",
      providerOutcome: "OK",
      qualified: lineNo <= 12 ? [{ supplierEmail: "never-display@example.test" }] : [],
    })),
    evidence: lines.slice(12).map(({ lineNo }) => reviewLead(lineNo, lineNo <= 16)),
    sends: [
      { status: "AUTO_SENT", lineNumbers: [1, 2, 3, 4, 5, 6, 7, 8] },
      { status: "AUTO_SENT", lineNumbers: [7, 8, 9, 10, 11, 12] },
    ],
  });
}

describe("owner enquiry attention", () => {
  it("distinguishes the 12 lines actually emailed from the seven review-only leads", () => {
    const attention = fixture0003();
    expect(attention.summary).toBe("Automatic quote requests were sent for 12 of 19 product lines. 7 lines still need a verified supplier. Possible leads exist for all of the remaining lines, but they weren't verified for automatic emailing.");
    expect(attention.reviewOnlyCount).toBe(7);
    expect(attention.sourcingCount).toBe(7);
    expect(attention.groups.map(({ key, lineNumbers }) => [key, lineNumbers])).toEqual([
      ["SPEC_CHECK", [13, 14, 15, 16]], ["CONTACT_CHECK", [17, 18, 19]],
    ]);
    expect(JSON.stringify(attention)).not.toMatch(/never-display|example\.test/i);
  });

  it("separates failed, pending, empty, incomplete, and older unknown results", () => {
    const attention = enquiryOverviewAttention({
      lines: [1, 2, 3, 4, 5, 6, 7, 8].map(makeLine),
      discovery: [
        makeSearch(1, "FAILED", { error: "oauth-secret shouldn't be displayed" }),
        makeSearch(2, "RUNNING"),
        makeSearch(3, "DONE", { providerOutcome: "EMPTY" }),
        makeSearch(4, "DONE", { providerOutcome: "RATE_LIMITED" }),
        makeSearch(5, "DONE"),
        makeSearch(6, "DONE", { action: "NONE" }),
        makeSearch(7, "PENDING"),
        makeSearch(8, "DONE", { providerOutcome: "OK", qualified: [1] }),
      ],
      evidence: [], sends: [],
    });
    expect(attention.sourcingCount).toBe(4);
    expect(Object.fromEntries(attention.groups.map(({ key, lineNumbers }) => [key, lineNumbers]))).toEqual({
      PROVIDER_INCOMPLETE: [1, 4], NO_LEADS: [3], UNKNOWN: [5], PENDING: [2, 7],
    });
    expect(attention.summary).not.toContain("sent");
    expect(JSON.stringify(attention)).not.toContain("oauth-secret");
  });

  it("reports confirmed failures and uncertain delivery separately, and sanitizes intake issues", () => {
    const attention = enquiryOverviewAttention({
      lines: [makeLine(4), makeLine(8)], discovery: [], evidence: [],
      sends: [
        { status: "FAILED_SAFE", lineNumbers: [4, 4, 500] },
        { status: "UNCERTAIN", lineNumbers: [] },
        { status: "MAILBOX", lineNumbers: [8] },
      ],
      latestJob: { state: "FAILED", type: "EXTRACT_ENQUIRY" },
    });
    expect(attention.supplierMessageCount).toBe(3);
    expect(attention.groups.map(({ key, lineNumbers }) => [key, lineNumbers])).toEqual([
      ["INTAKE_FAILED", []], ["MAILBOX", [8]], ["FAILED_SAFE", [4]], ["UNCERTAIN", []],
    ]);
    expect(attention.groups.find((group) => group.key === "UNCERTAIN")?.detail).toMatch(/avoid duplicates/);
    expect(attention.jobFailed).toBe(true);
  });

  it("explains confirmed Outlook quota rejections without calling uncertain delivery a failure", () => {
    const quota = { status: "OUTLOOK_DAILY_QUOTA", lineNumbers: [1] };
    const input = { lines: [makeLine(1), makeLine(2)], discovery: [], evidence: [] };
    const confirmed = enquiryOverviewAttention({ ...input, sends: [quota] });
    expect(confirmed.summary).toBe("Outlook reached its daily sending limit. The affected supplier emails did not go out.");
    const mixed = enquiryOverviewAttention({ ...input, sends: [quota, { status: "UNCERTAIN", lineNumbers: [2] }] });
    expect(mixed.supplierRetryCount).toBe(0);
    expect(mixed.groups.map(({ key, lineNumbers }) => [key, lineNumbers])).toEqual([
      ["OUTLOOK_DAILY_QUOTA", [1]], ["UNCERTAIN", [2]],
    ]);
    expect(mixed.groups[0].detail).toContain("did not go out");
    expect(mixed.groups[1].detail).toMatch(/could not confirm/);
    expect(JSON.stringify(mixed)).not.toMatch(/RefuseQuota|Recipient limit exceeded|procurement mailbox/);
  });

  it("describes extra checks without counting Governor status as a supplier or a sent request", () => {
    const attention = enquiryOverviewAttention({
      lines: [1, 2, 3, 4].map(makeLine),
      discovery: [1, 2, 3, 4].map((lineNo) => makeSearch(lineNo, "DONE", { action: "DISCOVER" })),
      evidence: [], sends: [],
      recovery: [
        { lineNo: 1, status: "RECOVERY_SEARCH", outcome: "CANDIDATE_PASSED_SEARCH_CHECKS" },
        { lineNo: 2, status: "RECOVERY_SEARCH", outcome: "NO_QUALIFIED_SUPPLIER" },
        { lineNo: 3, status: "MODEL_UNAVAILABLE", outcome: null },
        { lineNo: 4, status: "RECOVERY_SEARCH", outcome: null },
      ],
    });
    expect(attention.reviewOnlyCount).toBe(0);
    expect(attention.summary).not.toContain("were sent");
    expect(attention.groups.filter(({ key }) => key.startsWith("RECOVERY")).map(({ key, lineNumbers }) => [key, lineNumbers])).toEqual([
      ["RECOVERY_MATCH", [1]], ["RECOVERY_NO_MATCH", [2]], ["RECOVERY_UNAVAILABLE", [3]], ["RECOVERY_UNKNOWN", [4]],
    ]);
  });

  it("lets a scheduled retry run without asking the owner to intervene", () => {
    const attention = enquiryOverviewAttention({
      lines: [makeLine(2)], discovery: [makeSearch(2, "RUNNING")], evidence: [],
      sends: [{ status: "RETRY_SCHEDULED", lineNumbers: [2] }],
    });
    expect(attention.supplierMessageCount).toBe(0);
    expect(attention.supplierRetryCount).toBe(1);
    expect(attention.sourcingCount).toBe(0);
    const html = renderToStaticMarkup(createElement(EnquiryWorkspaceOverview, {
      enquiryId: "retrying", nextStep: { title: "In progress", detail: "Waiting." }, products: 1,
      ready: 1, quoteValue: null, blockers: { products: 0, sourcing: 0, approvals: 0 }, attention,
    }));
    expect(html).toContain("automatic supplier email retry");
    expect(html).not.toContain("Needs attention");
    expect(html).toContain("No action needed");
  });

  it("shows brief owner details collapsed and does not add them for restricted viewers", () => {
    const props = {
      enquiryId: "fixture-0003",
      nextStep: { title: "Check supplier sourcing", detail: "Review the results." },
      products: 19, ready: 19, quoteValue: null,
      blockers: { products: 0, sourcing: 7, approvals: 0 },
    };
    const owner = renderToStaticMarkup(createElement(EnquiryWorkspaceOverview, { ...props, attention: fixture0003() }));
    const restricted = renderToStaticMarkup(createElement(EnquiryWorkspaceOverview, props));
    expect(owner).toMatch(/<details id="attention-details"[^>]*>/);
    expect(owner).not.toMatch(/<details[^>]*\sopen(?:=|\s|>)/);
    expect(owner).toContain("View details");
    expect(owner).toContain("12 of 19 product lines");
    expect(owner).toContain("Product lines 13, 14, 15, 16");
    expect(restricted).toContain("Needs attention");
    expect(restricted).not.toMatch(/attention-details|View details|Product lines 13/);
  });
});
