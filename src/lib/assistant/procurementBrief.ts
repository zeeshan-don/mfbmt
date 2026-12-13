import { db } from "@/lib/db";
import { formatMoney } from "@/lib/format";
import { parseJson, parseStringArray } from "@/lib/json";

export type ProcurementBriefItem = {
  id: string;
  enquiryId: string;
  reference: string;
  customer: string;
  title: string;
  summary: string;
  next: string;
  needsOwner: boolean;
  tone: "approval" | "missing" | "waiting" | "progress" | "stale";
  packageId?: string;
  approvalId?: string;
  amountLine?: string;
  evidence: string[];
  links: {
    review: string;
    quotes: string;
  };
};

export type ProcurementBrief = {
  attention: ProcurementBriefItem[];
  progress: ProcurementBriefItem[];
};

function money(value: number | null | undefined, currency: string | null | undefined) {
  if (value == null) return null;
  return formatMoney(value, currency || "AED");
}

function oneLine(parts: Array<string | null | undefined>) {
  return parts.filter((part): part is string => Boolean(part && part.trim())).join(" ");
}

function comparisonDifference(value: string | null | undefined) {
  const parsed = parseJson<{ difference?: unknown; currency?: unknown } | null>(value, null);
  return {
    difference: typeof parsed?.difference === "number" && Number.isFinite(parsed.difference) ? parsed.difference : null,
    currency: typeof parsed?.currency === "string" ? parsed.currency : null,
  };
}

export async function buildProcurementBrief(organizationId: string): Promise<ProcurementBrief> {
  const rawPackages = await db.decisionPackage.findMany({
      where: { organizationId, enquiry: { organizationId, archivedAt: null } },
      orderBy: { updatedAt: "desc" },
      take: 40,
      include: {
        enquiry: { select: { publicRef: true, customerName: true, currency: true } },
        comparison: true,
      },
    });
  const pendingEnquiryIds = new Set(rawPackages.filter((p) => p.status === "PENDING").map((p) => p.enquiryId));
  const packages = rawPackages.filter((p) => !(p.status === "STALE" && pendingEnquiryIds.has(p.enquiryId)));
  const [quotes, enquiries, reviewEmails] = await Promise.all([
    db.supplierQuote.findMany({
      where: { organizationId, enquiryItem: { organizationId, enquiry: { archivedAt: null } } },
      orderBy: { createdAt: "desc" },
      take: 80,
      include: {
        supplier: { select: { name: true } },
        enquiryItem: {
          select: {
            id: true,
            description: true,
            enquiryId: true,
            enquiry: { select: { publicRef: true, customerName: true, currency: true } },
          },
        },
        items: { select: { id: true, unitPrice: true, currency: true } },
        sourceQuote: { select: { id: true } },
        _count: { select: { emailReplies: true } },
      },
    }),
    db.enquiry.findMany({
      where: {
        organizationId,
        archivedAt: null,
        status: { in: ["NEW", "EXTRACTING", "READY", "SOURCING", "AWAITING_APPROVAL"] },
      },
      orderBy: { updatedAt: "desc" },
      take: 30,
      select: {
        id: true,
        publicRef: true,
        customerName: true,
        currency: true,
        status: true,
        items: { select: { id: true, description: true, quantity: true, unit: true } },
      },
    }),
    db.procurementEmailMessage.findMany({
      where: { organizationId, status: "NEEDS_REVIEW" },
      orderBy: { receivedAt: "desc" },
      take: 10,
      select: {
        id: true,
        direction: true,
        subject: true,
        fromAddress: true,
        toAddress: true,
        reason: true,
        enquiryId: true,
      },
    }),
  ]);

  const buyerIds = [...new Set(packages.map((row) => row.comparison?.buyerOfferId).filter((id): id is string => Boolean(id)))];
  const independentIds = [...new Set(packages.map((row) => row.comparison?.independentOfferId).filter((id): id is string => Boolean(id)))];
  const quoteItemIds = quotes.flatMap((quote) => quote.items.map((item) => item.id));
  const quoteEnquiryItemIds = [...new Set(quotes.map((quote) => quote.enquiryItemId).filter((id): id is string => Boolean(id)))];
  const quoteEnquiryIds = [...new Set(quotes.map((quote) => quote.enquiryItem?.enquiryId).filter((id): id is string => Boolean(id)))];
  const [buyerOffers, independentOffers, quotedOffers, quoteBuyerOffers, quoteIndependentOffers] = await Promise.all([
    buyerIds.length
      ? db.buyerOffer.findMany({ where: { id: { in: buyerIds }, organizationId } })
      : Promise.resolve([]),
    independentIds.length
      ? db.supplierOffer.findMany({ where: { id: { in: independentIds }, organizationId } })
      : Promise.resolve([]),
    quoteItemIds.length
      ? db.supplierOffer.findMany({ where: { quoteItemId: { in: quoteItemIds }, organizationId } })
      : Promise.resolve([]),
    quoteEnquiryIds.length
      ? db.buyerOffer.findMany({ where: { enquiryId: { in: quoteEnquiryIds }, organizationId }, orderBy: { createdAt: "desc" } })
      : Promise.resolve([]),
    quoteEnquiryItemIds.length
      ? db.supplierOffer.findMany({
          where: {
            enquiryItemId: { in: quoteEnquiryItemIds },
            organizationId,
            offerSource: "INDEPENDENT",
            OR: [
              { isEligible: true },
              { verificationStatus: "UNVERIFIED", matchStatus: { in: ["EXACT", "EQUIVALENT"] } },
            ],
          },
          orderBy: { unitPrice: "asc" },
        })
      : Promise.resolve([]),
  ]);
  const pendingQuoteApprovals = quotes.length
    ? await db.approval.findMany({
        where: {
          organizationId,
          type: "SUPPLIER_QUOTE_SEND",
          status: "PENDING",
          entityType: "SupplierQuote",
          entityId: { in: quotes.map((quote) => quote.id) },
        },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const approvalByQuoteId = new Map(pendingQuoteApprovals.map((approval) => [approval.entityId, approval]));
  const buyerById = new Map(buyerOffers.map((offer) => [offer.id, offer]));
  const independentById = new Map(independentOffers.map((offer) => [offer.id, offer]));
  const offerByQuoteItem = new Map(quotedOffers.filter((offer) => offer.quoteItemId).map((offer) => [offer.quoteItemId as string, offer]));
  const quoteBuyerByEnquiryItem = new Map<string, (typeof quoteBuyerOffers)[number]>();
  for (const offer of quoteBuyerOffers) {
    if (offer.enquiryItemId && !quoteBuyerByEnquiryItem.has(offer.enquiryItemId)) quoteBuyerByEnquiryItem.set(offer.enquiryItemId, offer);
  }
  const quoteIndependentByItem = new Map<string, (typeof quoteIndependentOffers)[number]>();
  for (const offer of quoteIndependentOffers) {
    if (!offer.enquiryItemId || offer.unitPrice == null) continue;
    const evidence = parseJson<{ priceBasis?: unknown }>(offer.evidenceJson, {});
    if (!offer.isEligible && typeof evidence.priceBasis !== "string") continue;
    if (!quoteIndependentByItem.has(offer.enquiryItemId)) quoteIndependentByItem.set(offer.enquiryItemId, offer);
  }
  const quotesByItem = new Map<string, typeof quotes>();
  for (const quote of quotes) {
    if (!quote.enquiryItemId) continue;
    const list = quotesByItem.get(quote.enquiryItemId) ?? [];
    list.push(quote);
    quotesByItem.set(quote.enquiryItemId, list);
  }
  const quoteById = new Map(quotes.map((quote) => [quote.id, quote]));

  const seen = new Set<string>();
  const attention: ProcurementBriefItem[] = [];
  const progress: ProcurementBriefItem[] = [];

  for (const pkg of packages) {
    if (seen.has(pkg.enquiryId)) continue;
    seen.add(pkg.enquiryId);
    const comparison = pkg.comparison;
    const buyer = comparison?.buyerOfferId ? buyerById.get(comparison.buyerOfferId) : null;
    const independent = comparison?.independentOfferId ? independentById.get(comparison.independentOfferId) : null;
    const negotiationQuote = comparison?.enquiryItemId
      ? (quotesByItem.get(comparison.enquiryItemId) ?? []).find((quote) => quote.kind === "NEGOTIATION_COUNTEROFFER") ?? null
      : null;
    const negotiationOffer = negotiationQuote
      ? negotiationQuote.items.map((line) => offerByQuoteItem.get(line.id)).find(Boolean) ?? null
      : null;
    const pendingApproval = negotiationQuote ? approvalByQuoteId.get(negotiationQuote.id) ?? null : null;
    const sourceQuote = negotiationQuote?.sourceQuoteId ? quoteById.get(negotiationQuote.sourceQuoteId) ?? null : null;
    const sourceQuoteItem = sourceQuote?.items?.[0] ?? null;
    const supplierOriginalOffer = sourceQuoteItem ? offerByQuoteItem.get(sourceQuoteItem.id) ?? null : null;
    const supplierOriginalAmount = money(
      supplierOriginalOffer?.unitPrice ?? sourceQuote?.items?.[0]?.unitPrice,
      supplierOriginalOffer?.currency ?? sourceQuote?.items?.[0]?.currency ?? pkg.enquiry.currency,
    );
    const diff = comparisonDifference(comparison?.differenceJson);
    const missing = parseStringArray(comparison?.missingJson);
    const differences = parseStringArray(comparison?.differencesJson);
    const buyerAmount = money(buyer?.price, buyer?.currency ?? pkg.enquiry.currency);
    const independentAmount = money(independent?.unitPrice, independent?.currency ?? pkg.enquiry.currency);
    const revisedAmount = money(
      negotiationOffer?.unitPrice ?? negotiationQuote?.items[0]?.unitPrice,
      negotiationOffer?.currency ?? negotiationQuote?.items[0]?.currency ?? pkg.enquiry.currency,
    );
    const differenceAmount = money(diff.difference == null ? null : Math.abs(diff.difference), diff.currency ?? buyer?.currency ?? pkg.enquiry.currency);
    const evidence = [
      buyer ? `Buyer target: ${buyerAmount ?? "price not recorded"}${buyer.scope ? ` — ${buyer.scope}` : ""}` : null,
      supplierOriginalOffer ? `Supplier original offer: ${supplierOriginalAmount ?? "price not recorded"}` : null,
      negotiationQuote ? `Same supplier revised price: ${revisedAmount ?? "price not recorded"}` : null,
      independent ? `Independent quote: ${independentAmount ?? "price not recorded"}${independent.supplierName ? ` from ${independent.supplierName}` : ""}` : null,
      comparison?.status ? `Comparison: ${comparison.status === "COMPARABLE" ? "same scope, quantity and terms" : comparison.status === "INSUFFICIENT" ? "missing information" : "terms differ"}` : null,
    ].filter((line): line is string => Boolean(line));

    let title = "Review this purchase.";
    let summary = "A purchase is ready for your review.";
    let next = "Open the purchase to see the quotes and evidence.";
    let tone: ProcurementBriefItem["tone"] = "progress";
    let needsOwner = false;

    if (pkg.status === "STALE") {
      title = "The earlier decision needs a fresh review.";
      summary = "A quote changed after the decision package was prepared. The old decision can no longer be approved.";
      next = "Open the purchase and review the updated quotes.";
      tone = "stale";
      needsOwner = true;
    } else if (pkg.status === "PENDING" && comparison?.status === "COMPARABLE") {
      title = negotiationQuote?.status === "RESPONDED" ? "The supplier revised the quote." : "Ready for your approval.";
      if (diff.difference != null && differenceAmount) {
        summary = diff.difference < 0
          ? `I found a comparable offer for ${differenceAmount} less. Both quotes cover the same work and delivery date.`
          : diff.difference > 0
            ? `The buyer's offer is ${differenceAmount} lower than the comparable supplier quote for the same work.`
            : "The buyer's offer and the independent quote match for the same work and delivery date.";
      } else {
        summary = "Both quotes are comparable. The price difference is ready for your review.";
      }
      if (revisedAmount) {
        summary = oneLine([
          `The same supplier revised the price to ${revisedAmount}.`,
          buyerAmount ? `Your target buyer price was ${buyerAmount}.` : null,
          supplierOriginalAmount ? `The supplier's first written offer was ${supplierOriginalAmount}.` : null,
          independentAmount ? `The best independent quote is ${independentAmount}.` : "I am still waiting for a comparable independent quote.",
          "The comparison uses the same scope and delivery terms.",
        ]);
      }
      next = pendingApproval
        ? "Approve the one counteroffer here. The original quotes are one click away."
        : "Approve or request clarification here. The original quotes are one click away.";
      tone = "approval";
      needsOwner = true;
    } else if (pkg.status === "PENDING" && comparison?.status === "INSUFFICIENT") {
      title = "One detail is missing.";
      const basisMissing = missing.some((entry) => /price basis/i.test(entry));
      summary = basisMissing
        ? "I need the price basis before I can compare these prices. One quote does not say whether delivery is included."
        : missing.length > 0
          ? `I need ${missing.slice(0, 3).join(", ").toLowerCase()} before I can compare these prices.`
          : "The quotes do not have enough matching detail to compare yet.";
      next = "Confirm the missing detail, then I can finish the comparison.";
      tone = "missing";
      needsOwner = true;
    } else if (pkg.status === "PENDING") {
      title = "The quotes cannot be compared yet.";
      summary = differences.length > 0
        ? `The quotes differ on ${differences.slice(0, 3).join(", ").toLowerCase()}.`
        : "The quotes differ on scope, quantity, currency, or terms.";
      next = "Ask the supplier or buyer to confirm the differing terms.";
      tone = "missing";
      needsOwner = true;
    } else if (pkg.status === "APPROVED" || pkg.status === "REJECTED" || pkg.status === "CLARIFICATION_REQUESTED") {
      title = pkg.status === "APPROVED" ? "Decision approved." : pkg.status === "REJECTED" ? "Decision rejected." : "Clarification requested.";
      summary = "The latest decision is recorded on this purchase.";
      next = "The team can continue with the next procurement step.";
      tone = "progress";
    }

    const item: ProcurementBriefItem = {
      id: `package-${pkg.id}`,
      enquiryId: pkg.enquiryId,
      reference: pkg.enquiry.publicRef,
      customer: pkg.enquiry.customerName || "Unnamed purchase",
      title,
      summary,
      next,
      needsOwner,
      tone,
      packageId: pkg.status === "PENDING" && comparison?.status === "COMPARABLE" ? pkg.id : undefined,
      approvalId: pendingApproval?.id,
      amountLine: oneLine([
        buyerAmount ? `Buyer target ${buyerAmount}` : null,
        supplierOriginalAmount ? `Supplier original ${supplierOriginalAmount}` : null,
        revisedAmount ? `Same supplier revised ${revisedAmount}` : null,
        independentAmount ? `Best independent ${independentAmount}` : null,
      ]),
      evidence,
      links: {
        review: `/enquiries/${pkg.enquiryId}#procurement-review`,
        quotes: `/quote-tracking?purchase=${encodeURIComponent(pkg.enquiry.publicRef)}`,
      },
    };
    (needsOwner ? attention : progress).push(item);
  }

  // Quotes and negotiations that have no decision package yet.
  for (const quote of quotes) {
    const enquiryItem = quote.enquiryItem;
    if (!enquiryItem || !quote.enquiryItemId) continue;
    const enquiry = enquiryItem.enquiry;
    const enquiryId = enquiryItem.enquiryId;
    if (seen.has(enquiryId)) continue;
    if (quote.kind === "VERBAL_CONFIRMATION") {
      seen.add(enquiryId);
      const buyerOffer = quoteBuyerByEnquiryItem.get(quote.enquiryItemId) ?? null;
      if (quote.status === "RESPONDED" && buyerOffer?.status === "CONFIRMED") {
        progress.push({
          id: `verbal-confirmed-${quote.id}`,
          enquiryId,
          reference: enquiry.publicRef,
          customer: enquiry.customerName || "Unnamed purchase",
          title: "The supplier confirmed the deal.",
          summary: "The supplier confirmed the price and terms. You can open their written confirmation.",
          next: "The price check is running again with the confirmed deal.",
          needsOwner: false,
          tone: "progress",
          evidence: [`Written confirmation: ${quote.subject ?? "supplier reply"}`],
          links: {
            review: `/enquiries/${enquiryId}#procurement-review`,
            quotes: `/quote-tracking?purchase=${encodeURIComponent(enquiry.publicRef)}`,
          },
        });
      } else if (quote.status === "RESPONDED") {
        const reason = reviewEmails.find((email) => email.enquiryId === enquiryId)?.reason ?? "The supplier's reply needs clarification.";
        attention.push({
          id: `verbal-review-${quote.id}`,
          enquiryId,
          reference: enquiry.publicRef,
          customer: enquiry.customerName || "Unnamed purchase",
          title: "The supplier's confirmation needs attention.",
          summary: reason,
          next: "Open the supplier reply and confirm the missing or changed term.",
          needsOwner: true,
          tone: "missing",
          evidence: [reason],
          links: {
            review: `/enquiries/${enquiryId}#procurement-review`,
            quotes: `/suppliers/replies`,
          },
        });
      } else {
        progress.push({
          id: `verbal-waiting-${quote.id}`,
          enquiryId,
          reference: enquiry.publicRef,
          customer: enquiry.customerName || "Unnamed purchase",
          title: "Waiting for the supplier's written confirmation.",
          summary: `I asked ${quote.supplier.name} to confirm the agreed price and terms in writing.`,
          next: "No action is needed unless the reply is late.",
          needsOwner: false,
          tone: "waiting",
          evidence: [`Purchase line: ${enquiryItem.description}`],
          links: {
            review: `/enquiries/${enquiryId}#procurement-review`,
            quotes: `/quote-tracking?purchase=${encodeURIComponent(enquiry.publicRef)}`,
          },
        });
      }
      continue;
    }
    const isNegotiation = quote.kind === "NEGOTIATION_COUNTEROFFER";
    const offer = quote.items.map((line) => offerByQuoteItem.get(line.id)).find(Boolean);
    const amount = money(offer?.unitPrice ?? quote.items[0]?.unitPrice, offer?.currency ?? quote.items[0]?.currency ?? enquiry.currency);
    const approval = approvalByQuoteId.get(quote.id) ?? null;
    const buyerOffer = quoteBuyerByEnquiryItem.get(quote.enquiryItemId) ?? null;
    const buyerAmount = money(buyerOffer?.price, buyerOffer?.currency ?? enquiry.currency);
    if (isNegotiation && ["DRAFT", "AWAITING_APPROVAL"].includes(quote.status)) {
      seen.add(enquiryId);
      const requested = parseJson<{ targetPrice?: unknown; targetCurrency?: unknown }>(quote.requestedTermsJson, {});
      const targetAmount = money(
        typeof requested.targetPrice === "number" ? requested.targetPrice : null,
        typeof requested.targetCurrency === "string" ? requested.targetCurrency : enquiry.currency,
      );
      attention.push({
        id: `negotiation-approval-${quote.id}`,
        enquiryId,
        reference: enquiry.publicRef,
        customer: enquiry.customerName || "Unnamed purchase",
        title: "A counteroffer needs your approval.",
        summary: oneLine([
          `I prepared one counteroffer to ${quote.supplier.name} in the existing thread.`,
          targetAmount ? `I asked for ${targetAmount}.` : null,
          "Approve it here, or open the original quotes first.",
        ]),
        next: "Approve the counteroffer. It is a request for a revised quote, not an order.",
        needsOwner: true,
        tone: "approval",
        approvalId: approval?.id,
        amountLine: oneLine([
          buyerAmount ? `Buyer target ${buyerAmount}` : null,
          amount ? `Supplier current ${amount}` : null,
          targetAmount ? `Counteroffer ${targetAmount}` : null,
        ]) || undefined,
        evidence: [
          `Buyer's purchase: ${enquiryItem.description}`,
          buyerAmount ? `Buyer's target price: ${buyerAmount}` : null,
          amount ? `Supplier's current price: ${amount}` : null,
          targetAmount ? `Requested price: ${targetAmount}` : null,
        ].filter((line): line is string => Boolean(line)),
        links: {
          review: `/enquiries/${enquiryId}#procurement-review`,
          quotes: `/quote-tracking?purchase=${encodeURIComponent(enquiry.publicRef)}`,
        },
      });
      continue;
    }
    if (isNegotiation && quote.status === "RESPONDED") {
      seen.add(enquiryId);
      const buyerOffer = quoteBuyerByEnquiryItem.get(quote.enquiryItemId) ?? null;
      const independentOffer = quoteIndependentByItem.get(quote.enquiryItemId) ?? null;
      const buyerAmount = money(buyerOffer?.price, buyerOffer?.currency ?? enquiry.currency);
      const revisedSourceQuote = quote.sourceQuoteId ? quoteById.get(quote.sourceQuoteId) ?? null : null;
      const revisedSourceItem = revisedSourceQuote?.items?.[0] ?? null;
      const revisedSupplierOriginalOffer = revisedSourceItem ? offerByQuoteItem.get(revisedSourceItem.id) ?? null : null;
      const revisedSupplierOriginalAmount = money(
        revisedSupplierOriginalOffer?.unitPrice ?? revisedSourceQuote?.items?.[0]?.unitPrice,
        revisedSupplierOriginalOffer?.currency ?? revisedSourceQuote?.items?.[0]?.currency ?? enquiry.currency,
      );
      const independentAmount = money(independentOffer?.unitPrice, independentOffer?.currency ?? enquiry.currency);
      const independentIsOtherSupplier = independentOffer && independentOffer.supplierId !== quote.supplierId;
      attention.push({
        id: `negotiation-${quote.id}`,
        enquiryId,
        reference: enquiry.publicRef,
        customer: enquiry.customerName || "Unnamed purchase",
        title: "The supplier revised the quote.",
        summary: oneLine([
          `I asked ${quote.supplier.name} for better terms and they replied${amount ? ` with ${amount}` : ""}.`,
          independentIsOtherSupplier && independentAmount
            ? `Another supplier quoted ${independentAmount} for the same purchase.`
            : "I am checking another qualified supplier for a comparable price.",
          "Compare the same scope and delivery terms before you decide.",
        ]),
        next: "Review the buyer's original price, the revised supplier price, and the independent check.",
        needsOwner: true,
        tone: "approval",
        amountLine: oneLine([
          buyerAmount ? `Buyer target ${buyerAmount}` : null,
          revisedSupplierOriginalAmount ? `Supplier original ${revisedSupplierOriginalAmount}` : null,
          amount ? `Revised supplier ${amount}` : null,
          independentIsOtherSupplier && independentAmount ? `Best independent ${independentAmount}` : null,
        ]) || undefined,
        evidence: [
          `Buyer's purchase: ${enquiryItem.description}`,
          buyerAmount ? `Buyer's target price: ${buyerAmount}` : null,
          revisedSupplierOriginalAmount ? `Supplier's first written offer: ${revisedSupplierOriginalAmount}` : null,
          amount ? `Revised supplier price: ${amount}` : null,
          independentIsOtherSupplier && independentAmount ? `Independent supplier price: ${independentAmount}` : null,
        ].filter((line): line is string => Boolean(line)),
        links: {
          review: `/enquiries/${enquiryId}#procurement-review`,
          quotes: `/quote-tracking?purchase=${encodeURIComponent(enquiry.publicRef)}`,
        },
      });
      continue;
    }
    if (quote.status === "SENT" || quote.status === "REQUESTED" || quote.status === "AWAITING_APPROVAL" || quote.status === "DRAFT") {
      seen.add(enquiryId);
      const sent = quote.status === "SENT";
      const waiting = sent ? quote._count.emailReplies === 0 : true;
      progress.push({
        id: `quote-${quote.id}`,
        enquiryId,
        reference: enquiry.publicRef,
        customer: enquiry.customerName || "Unnamed purchase",
        title: sent ? "Waiting on suppliers." : "Ready to send the request.",
        summary: sent
          ? oneLine([
              `I asked ${quote.supplier.name} for a quote.`,
              waiting ? "I am waiting for their reply." : "A reply has arrived and is being reviewed.",
              quote.expiresAt ? `The request is open until ${quote.expiresAt.toLocaleDateString("en-GB")}.` : null,
            ])
          : `A request for ${quote.supplier.name} is prepared. Company policy requires approval before it is sent.`,
        next: sent ? "No action is needed unless the reply is late." : "Approve the request in the RFQ Sending Agent.",
        needsOwner: !sent,
        tone: sent ? "waiting" : "progress",
        evidence: [`Purchase line: ${enquiryItem.description}`],
        links: {
          review: `/enquiries/${enquiryId}#procurement-review`,
          quotes: `/quote-tracking?purchase=${encodeURIComponent(enquiry.publicRef)}`,
        },
      });
    }
  }

  // Purchases still being prepared, with no quote yet.
  for (const enquiry of enquiries) {
    if (seen.has(enquiry.id)) continue;
    seen.add(enquiry.id);
    const line = enquiry.items[0];
    progress.push({
      id: `enquiry-${enquiry.id}`,
      enquiryId: enquiry.id,
      reference: enquiry.publicRef,
      customer: enquiry.customerName || "Unnamed purchase",
      title: enquiry.status === "AWAITING_APPROVAL" ? "A request is waiting for approval." : "In progress.",
      summary: line
        ? `I am checking ${line.description}${line.quantity != null ? ` (${line.quantity} ${line.unit ?? ""})` : ""}.`
        : "I am reading the purchase and checking what is needed.",
      next: enquiry.status === "AWAITING_APPROVAL" ? "Review the prepared request." : "No action is needed right now.",
      needsOwner: enquiry.status === "AWAITING_APPROVAL",
      tone: "progress",
      evidence: line ? [`Requested line: ${line.description}`] : [],
      links: {
        review: `/enquiries/${enquiry.id}#procurement-review`,
        quotes: `/quote-tracking?purchase=${encodeURIComponent(enquiry.publicRef)}`,
      },
    });
  }

  for (const email of reviewEmails) {
    attention.push({
      id: `email-${email.id}`,
      enquiryId: email.enquiryId ?? "",
      reference: "Email review",
      customer: email.direction === "OUTBOUND" ? "Buyer email" : "Supplier email",
      title: "An email needs a purchase link.",
      summary: `${email.subject ? `"${email.subject}" ` : ""}could not be matched to one purchase and supplier. ${email.reason ?? "I need help before I continue."}`,
      next: "Confirm the purchase and supplier. I will not start a quote or counteroffer until the link is clear.",
      needsOwner: true,
      tone: "missing",
      evidence: [
        `From: ${email.fromAddress}`,
        `To: ${email.toAddress}`,
        email.reason ?? "The match was ambiguous.",
      ],
      links: {
        review: "/suppliers/replies",
        quotes: "/quote-tracking",
      },
    });
  }

  return { attention: attention.slice(0, 12), progress: progress.slice(0, 12) };
}
