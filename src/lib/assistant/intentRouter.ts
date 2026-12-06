/**
 * Lightweight deterministic intent resolver.
 *
 * Runs before the (expensive, unreliable) reasoning-model planner for obvious
 * read-only business requests. It returns a single tool call with validated
 * arguments, or null when the instruction is not a clear, structured lookup
 * (in which case the normal planner handles it).
 *
 * The router is keyword + synonym + value-extraction based, not exact-string
 * matching, so ordinary phrasing ("stock below 100", "running out", "zero stock")
 * resolves without an AI call.
 */
export type ResolvedIntent = { tool: string; args: Record<string, unknown>; reason: string };

const LOW_STOCK_KEYWORDS =
  /\b(stock|inventory|warehouse|warehouses|replenish\w*|reorder|shortage)\b/i;
const LOW_STOCK_TRIGGER =
  /\b(low|below|under|less than|running out|running low|replenish\w*|reorder|shortage|zero|out of stock|unavailable|missing|unknown|no stock|unverified)\b/i;

function extractThreshold(text: string): number | null {
  // "below 100", "under 50", "less than 10", "< 25"
  const m =
    text.match(/\b(?:below|under|less than|fewer than|<)\s*(\d+(?:\.\d+)?)\b/) ||
    text.match(/\b(\d+(?:\.\d+)?)\s*(?:units?|pcs|pieces)?\s*(?:or (?:less|fewer)|and below)\b/);
  if (m) return Number(m[1]);
  // "stock below 100 units"
  const m2 = text.match(/\b(\d+(?:\.\d+)?)\s*(?:units?|pcs|pieces)\b/);
  if (m2 && /below|under|less/i.test(text)) return Number(m2[1]);
  return null;
}

export function resolveIntent(instruction: string): ResolvedIntent | null {
  const text = instruction.trim();
  const lower = text.toLowerCase();

  // ── Inventory low stock / availability ──────────────────────────────────
  if (LOW_STOCK_KEYWORDS.test(lower) && LOW_STOCK_TRIGGER.test(lower)) {
    const zero = /\bzero stock\b|\bout of stock\b/i.test(lower);
    const unknown =
      /\b(missing|unknown|no stock (info|information|data|record)|unverified|not (verified|recorded))\b/i.test(
        lower,
      );
    const onlyUnknown = unknown && !/\b(below|under|less than|low|zero)\b/i.test(lower.replace(/missing|unknown|no stock (info|information|data|record)|unverified|not (verified|recorded)/gi, ""));
    let threshold: number;
    if (zero) threshold = 0;
    else {
      const t = extractThreshold(lower);
      threshold = t == null ? 10 : t;
    }
    const args: Record<string, unknown> = { threshold, limit: 100 };
    if (unknown) args.includeUnknown = true;
    if (onlyUnknown) args.onlyUnknown = true;
    return { tool: "inventory.lowStock", args, reason: "inventory low-stock intent" };
  }

  // ── Inventory general search (product lookup) ───────────────────────────
  if (/\b(find|search|list|show)\b.*\b(product|products|item|items|sku)\b/i.test(lower) && !LOW_STOCK_TRIGGER.test(lower)) {
    const q = lower
      .replace(/\b(find|search|list|show|me|all|the|products?|items?|inventory)\b/gi, "")
      .trim();
    if (q.length > 0) {
      return { tool: "inventory.search", args: { query: q.slice(0, 200), limit: 40 }, reason: "inventory search intent" };
    }
  }

  // ── Jobs status ─────────────────────────────────────────────────────────
  if (/\b(job|jobs|background|running|queued)\b/i.test(lower) && /\b(status|running|queued|failed|completed|current)\b/i.test(lower)) {
    return { tool: "jobs.status", args: { limit: 15 }, reason: "jobs status intent" };
  }

  // ── Unanswered customer messages / follow-ups ────────────────────────────
  if (
    /\b(unanswered|not (replied|responded)|waiting for (reply|response)|follow[- ]?up|overdue|haven'?t (replied|responded))\b/i.test(
      lower,
    )
  ) {
    const days = /\b(today)\b/i.test(lower) ? 1 : /\b(week)\b/i.test(lower) ? 7 : 14;
    return { tool: "messages.needsAttention", args: { days, limit: 20 }, reason: "unanswered messages intent" };
  }

  // ── Process all pending enquiries into quotations ────────────────────────
  if (
    /\b(enquir|rfq|enquiry|enquiries)\b/i.test(lower) &&
    /\b(process|quote (them|all|pending)|prepare (quotations?|drafts?)|all pending)\b/i.test(lower)
  ) {
    return { tool: "enquiries.processAll", args: { limit: 30 }, reason: "process all pending enquiries intent" };
  }

  // ── Quotations awaiting approval ────────────────────────────────────────
  if (/\bquotation(s)?\b/i.test(lower) && /\b(await|waiting|pending|approval)\b/i.test(lower)) {
    return { tool: "quotations.search", args: { status: "AWAITING_APPROVAL", limit: 30 }, reason: "quotations awaiting approval intent" };
  }

  // ── Bulk approve owner approvals / permissions ───────────────────────────
  if (
    /\b(approve|decide)\b/i.test(lower) &&
    /\b(all|bulk|pending|permissions?|approvals?|them|these)\b/i.test(lower)
  ) {
    if (!/\b(quotation|quote|po|purchase order)\s+[A-Za-z0-9-]+/i.test(lower)) {
      return { tool: "approvals.approveAll", args: { decision: "APPROVED", limit: 50 }, reason: "bulk approve approvals intent" };
    }
  }

  // ── Email sync on demand ────────────────────────────────────────────────
  if (/\b(sync|fetch|refresh|pull)\b/i.test(lower) && /\b(email|mail|mailbox|inbox|gmail|outlook|zoho)\b/i.test(lower)) {
    return { tool: "email.syncNow", args: { trigger: "manual" }, reason: "email sync intent" };
  }

  // ── Price-reply mode ────────────────────────────────────────────────────
  if (/\bprice repl/i.test(lower) && /\bmode\b/i.test(lower)) {
    if (/\b(auto)\b/i.test(lower) && /\b(enable|turn on|switch to|set|change)\b/i.test(lower)) {
      return { tool: "priceReplies.setMode", args: { mode: "AUTO" }, reason: "price reply mode intent" };
    }
    if (/\b(draft)\b/i.test(lower) && /\b(enable|turn on|switch to|set|change)\b/i.test(lower)) {
      return { tool: "priceReplies.setMode", args: { mode: "DRAFT" }, reason: "price reply mode intent" };
    }
    if (/\b(off)\b/i.test(lower) && /\b(turn off|disable|set|change|switch)\b/i.test(lower)) {
      return { tool: "priceReplies.setMode", args: { mode: "OFF" }, reason: "price reply mode intent" };
    }
    return { tool: "priceReplies.getMode", args: {}, reason: "price reply mode read intent" };
  }

  // ── Supplier RFQs awaiting replies ──────────────────────────────────────
  if (/\b(supplier|rfq)\b/i.test(lower) && /\b(await|waiting|pending|haven'?t replied|not replied|overdue|unanswered)\b/i.test(lower)) {
    const overdueOnly = /\boverdue\b/i.test(lower);
    return { tool: "supplierRfqs.listAwaitingReplies", args: { overdueOnly, limit: 40 }, reason: "supplier rfq awaiting replies intent" };
  }

  // ── Supplier contact discovery ──────────────────────────────────────────
  if (/\b(supplier|suppliers)\b/i.test(lower) && /\b(discover|find|search|research)\b/i.test(lower) && /\b(contact|contacts|email|emails|phone)\b/i.test(lower)) {
    const q = lower.replace(/\b(find|search|discover|research|supplier|suppliers|contacts?|emails?|phones?)\b/gi, "").trim();
    return { tool: "suppliers.discoverContacts", args: { query: q.slice(0, 200), limit: 40 }, reason: "supplier contact discovery intent" };
  }

  // ── Enquiries ───────────────────────────────────────────────────────────
  if (/\b(enquir|rfq|enquiry|enquiries)\b/i.test(lower) && /\b(find|show|list|search|pending|today|which|what)\b/i.test(lower)) {
    // Avoid hijacking action instructions like "send a quotation for the RFQ".
    if (/\b(send|email|create|prepare|generate|approve)\b/i.test(lower) && !/\b(find|show|list|search)\b/i.test(lower)) {
      // fall through to planner
    } else {
      const args: Record<string, unknown> = { limit: 30 };
      if (/\b(pending|new)\b/i.test(lower)) args.status = "NEW";
      else if (/\b(ready)\b/i.test(lower)) args.status = "READY";
      else if (/\b(approved)\b/i.test(lower)) args.status = "APPROVED";
      else if (/\b(quoted)\b/i.test(lower)) args.status = "QUOTED";
      else if (/\b(closed)\b/i.test(lower)) args.status = "CLOSED";
      return { tool: "enquiries.search", args, reason: "enquiries search intent" };
    }
  }

  return null;
}
