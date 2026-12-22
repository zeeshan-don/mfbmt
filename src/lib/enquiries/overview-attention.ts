import { parseJson } from "../json";
import { discoveryDisplay, publicLeadUrl, type DiscoveryDisplayRow } from "../workflow/sourcing-discovery-display";

type Line = { id: string; lineNo: number; needsProductReview: boolean; covered: boolean; productReviewReasons?: readonly string[] };
type Evidence = {
  enquiryItemId: string;
  url: string | null;
  outcome: string | null;
  missingCompoundSize: boolean;
  check: string | null;
  email: string | null;
  reviewEmail: string | null;
};
export type SupplierSendAttention = { status: string; lineNumbers: number[] };
export type SupplierRecoveryAttention = { lineNo: number; status: string | null; outcome: string | null };
export type AttentionGroup = { key: string; title: string; detail: string; lineNumbers: number[]; messageCount?: number };
export type OverviewAttention = {
  summary: string | null;
  reviewOnlyCount: number;
  groups: AttentionGroup[];
  supplierMessageCount: number;
  sourcingCount: number;
  supplierRetryCount: number;
  jobFailed: boolean;
};

const reasonCopy = {
  PRODUCT_CHECK: ["Product details need checking", "These lines have missing or uncertain details. Review them under Products."],
  PRODUCT_SOURCE: ["A product specification is not tied to its source row", "An earlier version may have read a specification from a different row. Argus will not use these lines for automatic quote requests until the original requirement is confirmed."],
  SPEC_CHECK: ["Supplier specifications need confirmation", "Catalogue leads did not confirm the required fitting type or sizes. These leads were not used for automatic quote requests."],
  CONTACT_CHECK: ["Supplier email is not verified", "A possible supplier was found, but its email was not confirmed for automatic sending. A contact form or phone number does not verify an email address."],
  LEAD_REVIEW: ["A possible supplier needs review", "A public lead is saved, but the search did not verify that it was suitable for automatic outreach."],
  PROVIDER_INCOMPLETE: ["Supplier search did not complete", "The web search was unavailable, limited or unfinished. This does not mean there are no suppliers."],
  NO_LEADS: ["No usable leads returned", "The recorded search returned no usable supplier leads. A wider search may still find one."],
  UNKNOWN: ["No verified supplier in the saved result", "The saved search does not say why no supplier was verified. Review the results before deciding what to do next."],
  PENDING: ["Supplier search in progress", "These lines are queued or still being checked. They are not counted as failed searches."],
  RECOVERY_MATCH: ["Extra search found a candidate", "A candidate passed the additional search checks. This does not confirm that a quote request was sent."],
  RECOVERY_NO_MATCH: ["Extra search did not verify a supplier", "Argus ran an additional check, but it did not find a supplier that passed the checks."],
  RECOVERY_UNAVAILABLE: ["Extra search could not run or finish", "The additional check hit a usage limit or the service was unavailable. This does not rule out other suppliers."],
  RECOVERY_SKIPPED: ["No additional search was run", "Argus had no confirmed safe extra search to run for these lines. The recorded results are from the ordinary search."],
  RECOVERY_UNKNOWN: ["Extra search outcome is not recorded", "An additional check was requested, but no result was recorded."],
} as const;
type Reason = keyof typeof reasonCopy;

const incomplete = new Set(["FAILED", "RATE_LIMITED", "PARTIAL", "SKIPPED", "NOT_CONFIGURED"]);
const empty = new Set(["EMPTY", "NO_RESULTS"]);

export function enquiryOverviewAttention(input: {
  lines: readonly Line[];
  discovery: readonly DiscoveryDisplayRow[];
  evidence: readonly Evidence[];
  sends: readonly SupplierSendAttention[];
  latestJob?: { state: string; type: string | null } | null;
  recovery?: readonly SupplierRecoveryAttention[];
}): OverviewAttention {
  const discovery = new Map(input.discovery.map((row) => [row.enquiryItemId, row]));
  const activeLineNumbers = new Set(input.lines.map((line) => line.lineNo));
  const leads = new Map<string, Evidence[]>();
  const evidenceOutcome = new Map<string, string>();
  for (const row of input.evidence) {
    if (row.outcome) evidenceOutcome.set(row.enquiryItemId, row.outcome);
    if (!publicLeadUrl(row.url)) continue;
    const list = leads.get(row.enquiryItemId) ?? [];
    list.push(row);
    leads.set(row.enquiryItemId, list);
  }
  const byReason = new Map<Reason, Set<number>>();
  const note = (reason: Reason, lineNo: number) => {
    const affected = byReason.get(reason) ?? new Set<number>();
    affected.add(lineNo);
    byReason.set(reason, affected);
  };
  const unverified = new Set<number>();
  let reviewOnlyCount = 0;
  for (const line of input.lines) {
    if (line.needsProductReview) {
      note(line.productReviewReasons?.includes("unverified_package_specs") ? "PRODUCT_SOURCE" : "PRODUCT_CHECK", line.lineNo);
    }
    if (line.covered) continue;
    const search = discovery.get(line.id);
    if (!search) continue;
    if (search.status === "PENDING" || search.status === "RUNNING") {
      note("PENDING", line.lineNo);
      continue;
    }
    const display = discoveryDisplay(search);
    if (search.status !== "FAILED" && display?.label !== "No qualifying suppliers") continue;

    unverified.add(line.lineNo);
    const prospects = leads.get(line.id) ?? [];
    const current = parseJson<{ providerOutcome?: string | null }>(search.resultJson, {});
    const providerOutcome = current?.providerOutcome || evidenceOutcome.get(line.id) || "";
    if (search.status === "DONE" && prospects.length > 0) {
      reviewOnlyCount++;
      if (prospects.every((lead) => lead.missingCompoundSize)) {
        note("SPEC_CHECK", line.lineNo);
      } else if (prospects.some((lead) => !lead.missingCompoundSize) && prospects.every((lead) =>
        lead.missingCompoundSize || (lead.email !== "true" && (lead.reviewEmail === "true" || lead.check != null || lead.email === "false")))) {
        note("CONTACT_CHECK", line.lineNo);
      } else {
        note("LEAD_REVIEW", line.lineNo);
      }
    } else if (search.status === "FAILED" || incomplete.has(providerOutcome)) {
      note("PROVIDER_INCOMPLETE", line.lineNo);
    } else if (empty.has(providerOutcome)) {
      note("NO_LEADS", line.lineNo);
    } else {
      note("UNKNOWN", line.lineNo);
    }
  }

  for (const row of input.recovery ?? []) {
    if (!activeLineNumbers.has(row.lineNo)) continue;
    if (row.outcome === "CANDIDATE_PASSED_SEARCH_CHECKS") note("RECOVERY_MATCH", row.lineNo);
    else if (row.outcome === "NO_QUALIFIED_SUPPLIER") note("RECOVERY_NO_MATCH", row.lineNo);
    else if (["BUDGET_BLOCKED", "SEARCH_UNAVAILABLE"].includes(row.outcome ?? "") ||
        ["BUDGET_BLOCKED", "RUN_LIMIT", "MODEL_UNAVAILABLE", "MODEL_NOT_CONFIGURED"].includes(row.status ?? "")) {
      note("RECOVERY_UNAVAILABLE", row.lineNo);
    } else if (row.status === "NO_SAFE_SPEC" || row.status === "MODEL_DECLINED") note("RECOVERY_SKIPPED", row.lineNo);
    else if (row.status === "RECOVERY_SEARCH") note("RECOVERY_UNKNOWN", row.lineNo);
  }

  const groups: AttentionGroup[] = (Object.keys(reasonCopy) as Reason[]).flatMap((key) => {
    const lines = byReason.get(key);
    if (!lines?.size) return [];
    const [title, detail] = reasonCopy[key];
    return [{ key, title, detail, lineNumbers: [...lines].sort((a, b) => a - b) } satisfies AttentionGroup];
  });

  const sendGroups: AttentionGroup[] = [
    { key: "AMENDMENT_RECEIPT_RECONCILE", title: "Amendment delivery and quantities need reconciliation", detail: "Argus could not match the amendment to its sending record. Do not resend. Check the procurement mailbox and affected lines before using these totals.", lineNumbers: [] },
    { key: "AMENDMENT_SENT_RECONCILE", title: "Amendment sent; quantities need reconciliation", detail: "The supplier email was sent, but Argus could not match its quantities to the enquiry lines. Do not resend. Compare the sent amendment with the affected lines before using these totals.", lineNumbers: [] },
    { key: "AMENDMENT_TEST_RECONCILE", title: "Test amendment quantities need reconciliation", detail: "No external email was sent. The recorded test amendment does not match the enquiry totals. Check the affected lines before live sending.", lineNumbers: [] },
    { key: "EARLIER_LEGACY_RFQ_UNCERTAIN", title: "An earlier supplier send needs checking", detail: "Argus held the grouped draft because one of its lines was part of an earlier request with an unconfirmed send. Confirm the earlier outcome before retrying.", lineNumbers: [] },
    { key: "EARLIER_LEGACY_RFQ_ACCEPTED", title: "A supplier request already covers these lines", detail: "Argus did not send a repeat request after sourcing mode changed. Keep any remaining quantities on the earlier supplier request.", lineNumbers: [] },
    { key: "INITIAL_DRAFT_UNLINKED", title: "An older supplier draft is on hold", detail: "Argus could not find a linked send record for this frozen draft. It did not rebuild or retry the draft. Check the original supplier thread before creating another request.", lineNumbers: [] },
    { key: "OUTLOOK_DAILY_QUOTA", title: "Outlook reached its daily sending limit", detail: "Outlook rejected these supplier emails, so they did not go out. Wait for sending to become available before retrying.", lineNumbers: [] },
    { key: "MAILBOX", title: "Procurement mailbox needs attention", detail: "A recorded supplier send failure pointed to the procurement mailbox. Check its connection and sending access in Settings.", lineNumbers: [] },
    { key: "GOVERNOR_HOLD", title: "Governor held a supplier request", detail: "The message could not be confirmed against the current product lines or terms. It was not sent. Check the affected lines and the draft.", lineNumbers: [] },
    { key: "GOVERNOR_RECHECK", title: "Governor check will retry", detail: "The second check could not finish. The supplier request has not been sent; Argus will check again before sending.", lineNumbers: [] },
    { key: "FAILED_SAFE", title: "Supplier requests did not send", detail: "Argus recorded a send failure. Review the affected supplier requests in Supplier quotes.", lineNumbers: [] },
    { key: "RETRY_SCHEDULED", title: "An automatic retry is scheduled", detail: "Argus has another attempt queued. No action is needed while it retries.", lineNumbers: [] },
    { key: "UNCERTAIN", title: "Supplier request delivery is unconfirmed", detail: "Argus could not confirm whether these emails went out. Check before sending again to avoid duplicates.", lineNumbers: [] },
  ].flatMap((group) => {
    const affected = input.sends.filter((send) => send.status === group.key);
    if (!affected.length) return [];
    const lineNumbers = [...new Set(affected.flatMap((send) =>
      send.lineNumbers.filter((lineNo) => activeLineNumbers.has(lineNo))))].sort((a, b) => a - b);
    return [{ ...group, lineNumbers, messageCount: affected.length }];
  });
  const supplierMessageCount = sendGroups.filter((group) => group.key !== "RETRY_SCHEDULED" && group.key !== "GOVERNOR_RECHECK")
    .reduce((sum, group) => sum + (group.messageCount ?? 0), 0);
  const quotaCount = sendGroups.find((group) => group.key === "OUTLOOK_DAILY_QUOTA")?.messageCount ?? 0;
  const supplierRetryCount = sendGroups.filter((group) => group.key === "RETRY_SCHEDULED" || group.key === "GOVERNOR_RECHECK")
    .reduce((sum, group) => sum + (group.messageCount ?? 0), 0);
  const jobFailed = input.latestJob?.state === "FAILED";
  const intakeFailed = jobFailed && ["INGEST_MESSAGE", "EXTRACT_ENQUIRY", "REPROCESS_DOCUMENTS"].includes(input.latestJob?.type ?? "");
  if (jobFailed) {
    groups.push(intakeFailed ? {
      key: "INTAKE_FAILED", title: "Argus could not finish reading the enquiry",
      detail: "A recorded intake or document-reading task failed. Open Products to check the source request, or Activity for progress.",
      lineNumbers: [],
    } : {
      key: "JOB_FAILED", title: "Processing needs a check",
      detail: "The latest recorded task for this enquiry failed. Check Activity before retrying.",
      lineNumbers: [],
    });
  }
  const sent = new Set(input.sends.filter((send) => send.status === "AUTO_SENT").flatMap((send) =>
    send.lineNumbers.filter((lineNo) => activeLineNumbers.has(lineNo))));
  let summary: string | null = null;
  if (unverified.size) {
    const countText = " line" + (unverified.size === 1 ? " still needs" : "s still need") + " a verified supplier.";
    const verifiedGap = ![...unverified].some((lineNo) => sent.has(lineNo));
    if (sent.size && verifiedGap) {
      summary = `Automatic quote requests were sent for ${sent.size} of ${input.lines.length} product lines. ${unverified.size}${countText}`;
    } else if (reviewOnlyCount) {
      summary = `Possible suppliers were found for ${reviewOnlyCount} of ${unverified.size} lines that still need a verified supplier.`;
    } else {
      summary = `${unverified.size}${countText} The details show what the searches could and couldn't confirm.`;
    }
    if (reviewOnlyCount && sent.size && verifiedGap) {
      summary += reviewOnlyCount === unverified.size
        ? " Possible leads exist for all of the remaining lines, but they weren't verified for automatic emailing."
        : ` Possible leads exist for ${reviewOnlyCount} of those lines, but they weren't verified for automatic emailing.`;
    } else if (reviewOnlyCount) {
      summary += " Argus did not use those unverified leads for automatic quote requests.";
    }
  } else if (sendGroups.some(group => group.key === "AMENDMENT_RECEIPT_RECONCILE")) {
    summary = "Amendment delivery and quantities need reconciliation. Do not resend.";
  } else if (sendGroups.some(group => group.key === "AMENDMENT_SENT_RECONCILE")) {
    summary = "A supplier amendment was sent, but its quantities need reconciliation. Do not resend.";
  } else if (sendGroups.some(group => group.key === "AMENDMENT_TEST_RECONCILE")) {
    summary = "A recorded test amendment needs a quantity check. No external email was sent for that amendment.";
  } else if (quotaCount) {
    summary = quotaCount === supplierMessageCount
      ? "Outlook reached its daily sending limit. The affected supplier emails did not go out."
      : "Outlook rejected some supplier emails because it reached its daily sending limit. Other sending issues also need a check.";
  } else if (supplierMessageCount) {
    summary = "Some supplier requests could not be sent or their delivery could not be confirmed.";
  } else if (jobFailed) {
    summary = intakeFailed ? "Argus couldn't finish reading the enquiry and its documents." : "The latest processing task for this enquiry didn't finish.";
  } else if (byReason.has("PRODUCT_CHECK") || byReason.has("PRODUCT_SOURCE")) {
    summary = "Some product information needs review before those lines can move forward.";
  }
  return {
    summary,
    reviewOnlyCount,
    groups: [...groups, ...sendGroups],
    supplierMessageCount,
    sourcingCount: unverified.size,
    supplierRetryCount,
    jobFailed,
  };
}
