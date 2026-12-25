import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../auth";
import { canSeeSupplierCosts } from "../auth";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";

export type DrawerScopeInput = {
  path?: string | null;
  recordId?: string | null;
  tab?: string | null;
  filter?: string | null;
  status?: string | null;
};

export type DrawerEvidence = { label: string; href: string };

export type DrawerScope = {
  pageType: string;
  pageLabel: string;
  recordId: string | null;
  recordLabel: string | null;
  tab: string | null;
  filter: string | null;
  status: string | null;
  contextLabel: string;
  href: string;
  canViewCosts: boolean;
  organizationId: string;
};

export type DrawerAnswer =
  | {
      ok: true;
      status: 200;
      conversationId: string;
      messageId: string;
      answer: string;
      evidence: DrawerEvidence[];
      scope: DrawerScope;
      readOnly: true;
    }
  | { ok: false; status: number; error: string };

const PAGE_TYPES: Record<string, { label: string; tabs: string[]; filters: string[] }> = {
  overview: { label: "Overview", tabs: [], filters: [] },
  enquiries: {
    label: "Enquiries",
    tabs: ["overview", "compare", "activity", "quotes", "suppliers", "documents", "emails"],
    filters: [
      "all", "sourcing", "negotiating", "quoted", "confirmed", "attention", "completed", "clarify",
      "new", "extracting", "needs_review", "ready", "awaiting_approval", "approved", "closed", "ignored", "rejected",
    ],
  },
  orders: {
    label: "Orders",
    tabs: ["overview", "lines", "deliveries", "invoices", "purchase-orders", "activity"],
    filters: ["all", "confirmed", "in_progress", "delivered", "invoiced", "settled", "cancelled"],
  },
  inventory: {
    label: "Inventory",
    tabs: ["overview", "stock", "movements", "low-stock"],
    filters: ["all", "low", "out", "unknown"],
  },
  suppliers: {
    label: "Suppliers",
    tabs: ["overview", "contacts", "offers", "quotes", "purchase-orders", "activity"],
    filters: ["all", "active", "paused", "blocked", "unverified"],
  },
  customers: {
    label: "Customers",
    tabs: ["overview", "quotations", "orders", "enquiries", "activity"],
    filters: ["all", "active", "prospect"],
  },
  reports: {
    label: "Reports",
    tabs: ["overview", "sales", "procurement", "inventory"],
    filters: ["24h", "7d", "30d"],
  },
  approvals: {
    label: "Approvals",
    tabs: ["pending", "all", "decided"],
    filters: ["pending", "approved", "rejected", "changes_requested", "all"],
  },
};

function pageTypeFromPath(path: string): string | null {
  const clean = path.split("?")[0].split("#")[0];
  if (clean === "/" || clean === "" || clean === "/dashboard") return "overview";
  const first = clean.split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
  return first in PAGE_TYPES ? first : null;
}

function recordIdFromPath(path: string): string | null {
  const parts = path.split("?")[0].split("#")[0].split("/").filter(Boolean);
  if (parts.length >= 2 && ["enquiries", "orders", "suppliers", "customers", "approvals"].includes(parts[0])) {
    return decodeURIComponent(parts[1]);
  }
  return null;
}

function money(value: unknown, currency: string | null | undefined): string {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount)) return "—";
  return `${currency || "AED"} ${amount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function dateLabel(value: Date | string | null | undefined): string {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

function looksLikeWriteInstruction(instruction: string): boolean {
  const text = instruction.trim().toLowerCase();
  const verbs =
    "approve|reject|send|delete|remove|create|update|edit|change|set|mark|release|pay|record|confirm|execute|run|process|quote|email|sync|adjust|add|move|assign|select|choose|apply|purchase|order|schedule|cancel|close|reopen";
  if (new RegExp(`^(please\\s+)?(${verbs})\\b`, "i").test(text)) return true;
  if (new RegExp(`\\b(please|can you|could you|go ahead and|i want you to|i need you to)\\s+(${verbs})\\b`, "i").test(text)) return true;
  if (/\b(delete|remove|approve|reject|send|release|confirm|execute|update|change|set|mark|create|add|adjust|apply|select|choose)\b.*\b(enquiry|order|quotation|quote|approval|supplier|customer|product|stock|offer|email|message|invoice|purchase)\b/i.test(text)) {
    return true;
  }
  return false;
}

async function resolveScope(
  user: SessionUser,
  input: DrawerScopeInput,
): Promise<{ ok: true; scope: DrawerScope; record: unknown } | { ok: false; status: number; error: string }> {
  const path = String(input.path ?? "/").trim() || "/";
  const pageType = pageTypeFromPath(path);
  if (!pageType) {
    return { ok: false, status: 400, error: "This page is not supported by Ask Argus." };
  }
  const config = PAGE_TYPES[pageType];
  const tab = input.tab ? String(input.tab).trim().toLowerCase() : null;
  if (tab && !config.tabs.includes(tab)) {
    return { ok: false, status: 400, error: `The tab "${tab}" is not supported on ${config.label}.` };
  }
  const filter = input.filter ? String(input.filter).trim().toLowerCase() : null;
  if (filter && !config.filters.includes(filter)) {
    return { ok: false, status: 400, error: `The filter "${filter}" is not supported on ${config.label}.` };
  }
  const status = pageType === "enquiries" ? String(input.status ?? "").trim().toUpperCase() : "";
  const enquiryStatus = status && status !== "ALL" ? status : null;
  const requestedRecord = input.recordId ? String(input.recordId).trim() : recordIdFromPath(path);
  const canViewCosts = canSeeSupplierCosts(user);
  let recordId: string | null = null;
  let recordLabel: string | null = null;
  let record: unknown = null;
  let href = path.split("?")[0].split("#")[0] || "/";

  if (pageType === "overview" || pageType === "reports") {
    if (requestedRecord) {
      return { ok: false, status: 404, error: "That record was not found in this workspace." };
    }
  } else if (pageType === "inventory") {
    if (requestedRecord) {
      const product = await db.product.findFirst({
        where: { id: requestedRecord, organizationId: user.organizationId },
        include: { stocks: { include: { location: true } } },
      });
      if (!product) return { ok: false, status: 404, error: "That record was not found in this workspace." };
      recordId = product.id;
      recordLabel = `${product.sku} - ${product.name}`;
      record = product;
      href = `/inventory?product=${product.id}`;
    }
  } else if (pageType === "enquiries") {
    if (requestedRecord) {
      const enquiry = await db.enquiry.findFirst({
        where: { id: requestedRecord, organizationId: user.organizationId },
        include: {
          items: { orderBy: { lineNo: "asc" } },
          quotations: { orderBy: { version: "desc" }, take: 3 },
        },
      });
      if (!enquiry) return { ok: false, status: 404, error: "That record was not found in this workspace." };
      recordId = enquiry.id;
      recordLabel = `${enquiry.publicRef}${enquiry.customerName ? ` - ${enquiry.customerName}` : ""}`;
      record = enquiry;
      href = `/enquiries/${enquiry.id}`;
    }
  } else if (pageType === "orders") {
    if (requestedRecord) {
      const order = await db.salesOrder.findFirst({
        where: { id: requestedRecord, organizationId: user.organizationId },
        include: {
          lines: true,
          invoices: { orderBy: { createdAt: "desc" }, take: 5 },
          purchaseOrders: { orderBy: { createdAt: "desc" }, take: 5 },
        },
      });
      if (!order) return { ok: false, status: 404, error: "That record was not found in this workspace." };
      recordId = order.id;
      recordLabel = `${order.orderNumber} - ${order.customerName}`;
      record = order;
      href = `/orders/${order.id}`;
    }
  } else if (pageType === "suppliers") {
    if (requestedRecord) {
      const supplier = await db.supplier.findFirst({
        where: { id: requestedRecord, organizationId: user.organizationId },
        include: {
          contacts: { take: 5 },
          offers: { orderBy: { createdAt: "desc" }, take: 5 },
          quotes: { orderBy: { createdAt: "desc" }, take: 5 },
        },
      });
      if (!supplier) return { ok: false, status: 404, error: "That record was not found in this workspace." };
      recordId = supplier.id;
      recordLabel = supplier.name;
      record = supplier;
      href = `/suppliers/${supplier.id}`;
    }
  } else if (pageType === "customers") {
    if (requestedRecord) {
      const customer = await db.customer.findFirst({
        where: { id: requestedRecord, organizationId: user.organizationId },
        include: {
          quotations: { orderBy: { createdAt: "desc" }, take: 5 },
          salesOrders: { orderBy: { createdAt: "desc" }, take: 5 },
          enquiries: { orderBy: { createdAt: "desc" }, take: 5 },
        },
      });
      if (!customer) return { ok: false, status: 404, error: "That record was not found in this workspace." };
      recordId = customer.id;
      recordLabel = customer.name;
      record = customer;
      href = `/customers/${customer.id}`;
    }
  } else if (pageType === "approvals") {
    if (requestedRecord) {
      const approval = await db.approval.findFirst({ where: { id: requestedRecord, organizationId: user.organizationId } });
      if (!approval) return { ok: false, status: 404, error: "That record was not found in this workspace." };
      recordId = approval.id;
      recordLabel = `${approval.type.replaceAll("_", " ")} - ${approval.status}`;
      record = approval;
      href = `/approvals/${approval.id}`;
    }
  }

  const contextParts = [config.label];
  if (recordLabel) contextParts.push(recordLabel);
  if (tab) contextParts.push(`${tab.replaceAll("_", " ")} tab`);
  if (filter) contextParts.push(`filter ${filter.replaceAll("_", " ")}`);
  if (enquiryStatus) contextParts.push("status " + enquiryStatus.toLowerCase().replaceAll("_", " "));
  const enquiryParams = new URLSearchParams();
  if (pageType === "enquiries" && !recordId) {
    if (filter && filter !== "all") enquiryParams.set("filter", filter);
    if (enquiryStatus) enquiryParams.set("status", enquiryStatus);
  }
  return {
    ok: true,
    scope: {
      pageType,
      pageLabel: config.label,
      recordId,
      recordLabel,
      tab,
      filter,
      contextLabel: contextParts.join(" - "),
      status: enquiryStatus,
      href: enquiryParams.size
        ? `/enquiries?${enquiryParams.toString()}`
        : href,
      canViewCosts,
      organizationId: user.organizationId,
    },
    record,
  };
}

type EnquiryRecord = {
  id: string;
  publicRef: string;
  customerName: string | null;
  status: string;
  currency: string | null;
  deliveryDate: Date | null;
  items: Array<{ id: string; lineNo: number; description: string; quantity: number; unit: string }>;
  quotations: Array<{ id: string; quoteNumber: string; version: number; status: string; total: number; currency: string }>;
};

function quotationStatus(enquiry: EnquiryRecord) {
  const quote = enquiry.quotations[0];
  return {
    answer: quote
      ? `Enquiry ${enquiry.publicRef} - Latest quotation ${quote.quoteNumber} v${quote.version} is ${quote.status.toLowerCase()}.`
      : `Enquiry ${enquiry.publicRef} - No customer quotation yet.`,
    evidence: [{ label: "Customer quotations", href: `/enquiries/${enquiry.id}?tab=quotes` }],
  };
}

async function answerEnquiry(scope: DrawerScope, enquiry: EnquiryRecord) {
  const lines = [];
  lines.push(`Enquiry ${enquiry.publicRef} for ${enquiry.customerName ?? "unknown customer"} is ${enquiry.status}.`);
  lines.push(`It has ${enquiry.items.length} line(s): ${enquiry.items.slice(0, 6).map((item)=>`${item.lineNo}. ${item.description} (${item.quantity} ${item.unit})`).join("; ")}.`);
  if (enquiry.deliveryDate) lines.push(`Requested delivery date: ${dateLabel(enquiry.deliveryDate)}.`);
  const evidence = [
    {
      label: `Enquiry ${enquiry.publicRef}`,
      href: `/enquiries/${enquiry.id}`
    },
    {
      label: "Compare suppliers",
      href: `/enquiries/${enquiry.id}?tab=compare`
    }
  ];
  const latestQuote = enquiry.quotations[0];
  if (latestQuote) {
    lines.push(`Latest customer quotation: ${latestQuote.quoteNumber} v${latestQuote.version} (${latestQuote.status.toLowerCase()}) for ${money(latestQuote.total, latestQuote.currency)}.`);
    evidence.push({
      label: `Quotation ${latestQuote.quoteNumber}`,
      href: `/enquiries/${enquiry.id}?tab=quotes`
    });
  }
  const [plan, offers, pendingApprovals] = await Promise.all([
    db.sourcingAllocationPlan.findFirst({
      where: {
        enquiryId: enquiry.id,
        organizationId: scope.organizationId
      },
      orderBy: {
        version: "desc"
      }
    }),
    db.sourcingOfferVersion.findMany({
      where: {
        enquiryId: enquiry.id,
        organizationId: scope.organizationId
      },
      orderBy: [
        {
          version: "desc"
        },
        {
          receivedAt: "desc"
        }
      ],
      take: 80
    }),
    db.approval.count({
      where: {
        enquiryId: enquiry.id,
        status: "PENDING",
        organizationId: scope.organizationId
      }
    })
  ]);
  if (scope.canViewCosts) {
    if (plan) {
      const currency = plan.currency || enquiry.currency || "AED";
      lines.push(`Allocation plan v${plan.version} (${plan.status.toLowerCase()}): recommended delivered total ${money(plan.standardTotal, currency)}${plan.fasterTotal != null ? `; fastest compliant delivered total ${money(plan.fasterTotal, currency)}` : ""}.`);
      if (plan.requiredDate) lines.push(`Recommended delivery deadline: ${dateLabel(plan.requiredDate)}.`);
      if (plan.fasterDeadline) lines.push(`Fastest delivery deadline: ${dateLabel(plan.fasterDeadline)}.`);
      const overrides = parseJson<Record<string, string>>(plan.overridesJson ?? "{}", {});
      const overrideEntries = Object.entries(overrides);
      if (overrideEntries.length > 0) {
        const chosen = overrideEntries.map(([itemId, offerId])=>{
          const offer = offers.find((entry)=>entry.id === offerId);
          const item = enquiry.items.find((entry)=>entry.id === itemId);
          return offer ? `${offer.supplierName} on line ${item?.lineNo ?? "?"} (offer ${offer.id.slice(0, 8)})` : null;
        }).filter(Boolean);
        if (chosen.length > 0) lines.push(`Owner-selected offer overrides: ${chosen.join("; ")}.`);
      }
      const planLines = parseJson<Array<{ lineNo?: number; supplierName?: string; status?: string; lineTotal?: number }>>(plan.linesJson ?? "[]", []);
      if (planLines.length > 0) {
        lines.push(`Current draft assignments: ${planLines.slice(0, 8).map((line)=>`line ${line.lineNo ?? "?"} ${line.supplierName ?? line.status ?? "—"}${line.lineTotal != null ? ` (${money(line.lineTotal, currency)})` : ""}`).join("; ")}.`);
      }
    } else {
      lines.push("No allocation plan has been calculated yet.");
    }
    const latestByThreadItem = new Map();
    for (const offer of offers){
      const key = `${offer.threadId}:${offer.enquiryItemId}`;
      if (!latestByThreadItem.has(key)) latestByThreadItem.set(key, offer);
    }
    const currentOffers = [
      ...latestByThreadItem.values()
    ].filter((offer)=>offer.responseStatus === "QUOTED" && offer.unitPrice != null);
    if (currentOffers.length > 0) {
      lines.push(`Supplier offers: ${currentOffers.slice(0, 10).map((offer)=>{
        const item = enquiry.items.find((entry)=>entry.id === offer.enquiryItemId);
        const state = !offer.eligible || offer.status !== "VALID" ? `, ${offer.exclusionReason ?? offer.status.toLowerCase()}` : "";
        return `${offer.supplierName} line ${item?.lineNo ?? "?"}: ${money(offer.unitPrice, offer.currency ?? enquiry.currency)} v${offer.version}${offer.leadTimeDays != null ? `, ${offer.leadTimeDays} day(s)` : ""}${state}`;
      }).join("; ")}.`);
    }
  } else {
    lines.push("Supplier cost details are restricted for your role.");
  }
  lines.push(`Pending approvals on this enquiry: ${pendingApprovals}.`);
  return {
    answer: lines.join("\n"),
    evidence
  };
}
async function answerRecord(scope: DrawerScope, record: unknown) {
  const evidence = [
    {
      label: scope.recordLabel ?? scope.pageLabel,
      href: scope.href
    }
  ];
  if (scope.pageType === "enquiries") {
    return answerEnquiry(scope, record as EnquiryRecord);
  }
  if (scope.pageType === "orders") {
    const order = record as Prisma.SalesOrderGetPayload<{include:{lines:true; invoices:true; purchaseOrders:true}}>;
    const lines = [
      `Sales order ${order.orderNumber} for ${order.customerName} is ${order.status}.`,
      `Total: ${money(order.total, order.currency)}. Agreed delivery: ${dateLabel(order.agreedDeliveryDate)}.`,
      `Lines: ${order.lines.slice(0, 8).map((line)=>`${line.description} (${Number(line.quantity)} ${line.unit} at ${money(line.unitPrice, order.currency)})`).join("; ")}.`,
      `Invoices: ${order.invoices.length}; purchase orders: ${order.purchaseOrders.length}.`
    ];
    return {
      answer: lines.join("\n"),
      evidence
    };
  }
  if (scope.pageType === "inventory") {
    const product = record as Prisma.ProductGetPayload<{include:{stocks:{include:{location:true}}}}>;
    const total = product.stocks.reduce((sum, stock)=>sum + Number(stock.quantityOnHand ?? 0), 0);
    const lines = [
      `Product ${product.sku} — ${product.name}.`,
      `Total stock on hand: ${total} ${product.unit}.`,
      product.stocks.length > 0 ? `By location: ${product.stocks.map((stock)=>`${stock.location.name}: ${stock.quantityOnHand}`).join("; ")}.` : "No stock records exist for this product."
    ];
    return {
      answer: lines.join("\n"),
      evidence
    };
  }
  if (scope.pageType === "suppliers") {
    const supplier = record as Prisma.SupplierGetPayload<{include:{contacts:true; offers:true; quotes:true}}>;
    const lines = [
      `Supplier ${supplier.name}${supplier.country ? ` (${supplier.country})` : ""} is ${supplier.status}.`,
      `Contacts: ${supplier.contacts.length ? supplier.contacts.map((contact)=>`${contact.name}${contact.email ? ` <${contact.email}>` : ""}`).join("; ") : "none recorded"}.`,
      `Recent quotes: ${supplier.quotes.length}.`
    ];
    if (scope.canViewCosts && supplier.offers.length > 0) {
      lines.push(`Recent offers: ${supplier.offers.map((offer)=>`${offer.productTitle} ${money(offer.unitPrice, offer.currency)} (${offer.status.toLowerCase()})`).join("; ")}.`);
    }
    return {
      answer: lines.join("\n"),
      evidence
    };
  }
  if (scope.pageType === "customers") {
    const customer = record as Prisma.CustomerGetPayload<{include:{enquiries:true; salesOrders:true; quotations:true}}>;
    const lines = [
      `Customer ${customer.name}${customer.email ? ` (${customer.email})` : ""}${customer.phone ? `, ${customer.phone}` : ""}.`,
      `Enquiries: ${customer.enquiries.length}; quotations: ${customer.quotations.length}; sales orders: ${customer.salesOrders.length}.`
    ];
    if (customer.salesOrders[0]) {
      lines.push(`Latest order: ${customer.salesOrders[0].orderNumber} (${customer.salesOrders[0].status.toLowerCase()}) for ${money(customer.salesOrders[0].total, customer.salesOrders[0].currency)}.`);
    }
    if (customer.quotations[0]) {
      lines.push(`Latest quotation: ${customer.quotations[0].quoteNumber} (${customer.quotations[0].status.toLowerCase()}) for ${money(customer.quotations[0].total, customer.quotations[0].currency)}.`);
    }
    return {
      answer: lines.join("\n"),
      evidence
    };
  }
  if (scope.pageType === "approvals") {
    const approval = record as Prisma.ApprovalGetPayload<Record<string, never>>;
    const lines = [
      `Approval ${approval.type.replaceAll("_", " ")} is ${approval.status}.`,
      `Subject: ${approval.entityType} ${approval.entityId}.`,
      `Created: ${dateLabel(approval.createdAt)}.`
    ];
    if (approval.reason) lines.push(`Reason: ${approval.reason}`);
    if (approval.invalidatedReason) lines.push(`Invalidated: ${approval.invalidatedReason}`);
    return {
      answer: lines.join("\n"),
      evidence
    };
  }
  return {
    answer: `${scope.pageLabel} record ${scope.recordLabel ?? ""}.`,
    evidence
  };
}
// Mirror the enquiry list's business-stage filters. Do not treat a chip such as
// "Confirmed" as a raw enquiry status: it is defined by related sales orders.
function enquiryFilterWhere(filter: string | null): Prisma.EnquiryWhereInput {
  const needsClarification: Prisma.EnquiryWhereInput = {
    items: {
      some: {
        retiredAt: null,
        OR: [
          { reviewStatus: "NEEDS_CLARIFICATION" },
          { quantity: null },
          { unit: null },
          { missingFields: { not: "[]" } },
        ],
      },
    },
  };
  switch (filter) {
    case "sourcing":
      return { status: { in: ["NEW", "EXTRACTING", "READY", "SOURCING", "AWAITING_APPROVAL", "APPROVED"] } };
    case "negotiating":
      return { items: { some: { supplierQuotes: { some: { OR: [{ status: "RESPONDED" }, { sourceQuoteId: { not: null } }] } } } } };
    case "quoted":
      return { OR: [{ status: "QUOTED" }, { quotations: { some: { status: { in: ["APPROVED", "SENT"] } } } }] };
    case "confirmed":
      return { salesOrders: { some: { status: { notIn: ["CANCELLED"] } } } };
    case "attention":
      return { OR: [{ status: "NEEDS_REVIEW" }, needsClarification] };
    case "completed":
      return { status: { in: ["CLOSED", "IGNORED", "REJECTED"] } };
    case "clarify":
      return needsClarification;
    case null:
    case "all":
      return {};
    default:
      return { status: filter.toUpperCase() };
  }
}

async function answerPage(scope: DrawerScope) {
  const evidence = [
    {
      label: scope.pageLabel,
      href: scope.href
    }
  ];
  if (scope.pageType === "overview") {
    const [enquiries, pendingApprovals, orders, lowStock] = await Promise.all([
      db.enquiry.count({
        where: {
          archivedAt: null,
          organizationId: scope.organizationId
        }
      }),
      db.approval.count({
        where: {
          status: "PENDING",
          organizationId: scope.organizationId
        }
      }),
      db.salesOrder.count({
        where: {
          organizationId: scope.organizationId
        }
      }),
      db.inventoryStock.count({
        where: {
          quantityOnHand: {
            lte: 10
          },
          organizationId: scope.organizationId
        }
      })
    ]);
    return {
      answer: `Overview: ${enquiries} active enquiry(ies), ${pendingApprovals} pending approval(s), ${orders} sales order(s), and ${lowStock} low-stock record(s).`,
      evidence: [
        ...evidence,
        {
          label: "Enquiries",
          href: "/enquiries"
        },
        {
          label: "Approvals",
          href: "/approvals"
        },
        {
          label: "Orders",
          href: "/orders"
        }
      ]
    };
  }
  if (scope.pageType === "reports") {
    const since = new Date(Date.now() - 30 * 864e5);
    const [orders, enquiries, quotations, purchaseOrders] = await Promise.all([
      db.salesOrder.aggregate({
        where: {
          createdAt: {
            gte: since
          },
          status: {
            not: "CANCELLED"
          }
        },
        _sum: {
          total: true
        },
        _count: {
          _all: true
        }
      }),
      db.enquiry.count({
        where: {
          createdAt: {
            gte: since
          }
        }
      }),
      db.customerQuotation.count({
        where: {
          createdAt: {
            gte: since
          }
        }
      }),
      db.purchaseOrder.count({
        where: {
          createdAt: {
            gte: since
          }
        }
      })
    ]);
    return {
      answer: `Reports (last 30 days): ${orders._count._all} sales order(s) worth ${money(orders._sum.total, "AED")}, ${enquiries} enquiry(ies), ${quotations} quotation(s), and ${purchaseOrders} purchase order(s).`,
      evidence: [
        ...evidence,
        {
          label: "Sales report",
          href: "/reports"
        }
      ]
    };
  }
  if (scope.pageType === "enquiries") {
    const rows = await db.enquiry.findMany({
      where: {
        archivedAt: null,
        organizationId: scope.organizationId,
        ...(scope.status ? { status: scope.status } : {}),
        ...enquiryFilterWhere(scope.filter),
      },
      orderBy: {
        createdAt: "desc"
      },
      take: 8,
      select: {
        id: true,
        publicRef: true,
        customerName: true,
        status: true
      }
    });
    return {
      answer: `Enquiries: ${rows.length} recent record(s): ${rows.map((row)=>`${row.publicRef} ${row.customerName ?? ""} (${row.status.toLowerCase()})`).join("; ") || "none"}.`,
      evidence: [
        ...evidence,
        ...rows.slice(0, 3).map((row)=>({
            label: row.publicRef,
            href: `/enquiries/${row.id}`
          }))
      ]
    };
  }
  if (scope.pageType === "orders") {
    const rows = await db.salesOrder.findMany({
      where: {
        organizationId: scope.organizationId
      },
      orderBy: {
        createdAt: "desc"
      },
      take: 8,
      select: {
        id: true,
        orderNumber: true,
        customerName: true,
        status: true,
        total: true,
        currency: true
      }
    });
    return {
      answer: `Orders: ${rows.length} recent record(s): ${rows.map((row)=>`${row.orderNumber} ${row.customerName} (${row.status.toLowerCase()}, ${money(row.total, row.currency)})`).join("; ") || "none"}.`,
      evidence: [
        ...evidence,
        ...rows.slice(0, 3).map((row)=>({
            label: row.orderNumber,
            href: `/orders/${row.id}`
          }))
      ]
    };
  }
  if (scope.pageType === "inventory") {
    const products = await db.product.findMany({
      where: {
        organizationId: scope.organizationId
      },
      orderBy: {
        name: "asc"
      },
      take: 8,
      include: {
        stocks: true
      }
    });
    return {
      answer: `Inventory: ${products.length} product(s) listed: ${products.map((product)=>`${product.sku} ${product.name} (${product.stocks.reduce((sum, stock)=>sum + Number(stock.quantityOnHand ?? 0), 0)} ${product.unit})`).join("; ") || "none"}.`,
      evidence
    };
  }
  if (scope.pageType === "suppliers") {
    const rows = await db.supplier.findMany({
      where: {
        organizationId: scope.organizationId
      },
      orderBy: {
        name: "asc"
      },
      take: 8,
      select: {
        id: true,
        name: true,
        status: true,
        country: true
      }
    });
    return {
      answer: `Suppliers: ${rows.length} recent record(s): ${rows.map((row)=>`${row.name}${row.country ? ` (${row.country})` : ""} ${row.status.toLowerCase()}`).join("; ") || "none"}.`,
      evidence: [
        ...evidence,
        ...rows.slice(0, 3).map((row)=>({
            label: row.name,
            href: `/suppliers/${row.id}`
          }))
      ]
    };
  }
  if (scope.pageType === "customers") {
    const rows = await db.customer.findMany({
      where: {
        organizationId: scope.organizationId
      },
      orderBy: {
        name: "asc"
      },
      take: 8,
      select: {
        id: true,
        name: true,
        email: true
      }
    });
    return {
      answer: `Customers: ${rows.length} recent record(s): ${rows.map((row)=>`${row.name}${row.email ? ` <${row.email}>` : ""}`).join("; ") || "none"}.`,
      evidence: [
        ...evidence,
        ...rows.slice(0, 3).map((row)=>({
            label: row.name,
            href: `/customers/${row.id}`
          }))
      ]
    };
  }
  if (scope.pageType === "approvals") {
    const rows = await db.approval.findMany({
      where: {
        organizationId: scope.organizationId
      },
      orderBy: {
        createdAt: "desc"
      },
      take: 8,
      select: {
        id: true,
        type: true,
        status: true,
        entityType: true
      }
    });
    return {
      answer: `Approvals: ${rows.length} recent record(s): ${rows.map((row)=>`${row.type.replaceAll("_", " ")} ${row.status.toLowerCase()}`).join("; ") || "none"}.`,
      evidence: [
        ...evidence,
        ...rows.slice(0, 3).map((row)=>({
            label: `${row.type} ${row.status}`,
            href: `/approvals/${row.id}`
          }))
      ]
    };
  }
  return {
    answer: `${scope.pageLabel}.`,
    evidence
  };
}
export async function answerDrawerQuestion(input: { user: SessionUser; scope?: DrawerScopeInput | null; instruction: string; conversationId?: string | null }): Promise<DrawerAnswer> {
  if (input.user.role !== "OWNER") {
    return {
      ok: false,
      status: 403,
      error: "Ask Argus is available to the workspace owner only."
    };
  }
  const instruction = String(input.instruction ?? "").trim();
  if (!instruction) return {
    ok: false,
    status: 400,
    error: "Type a question first."
  };
  if (instruction.length > 4000) return {
    ok: false,
    status: 400,
    error: "Keep the question under 4,000 characters."
  };
  if (looksLikeWriteInstruction(instruction)) {
    return {
      ok: false,
      status: 403,
      error: "Ask Argus in the drawer is read-only. It cannot approve, send, delete, or change records. Open the full assistant to prepare a write."
    };
  }
  const resolved = await resolveScope(input.user, input.scope ?? {});
  if (!resolved.ok) return resolved;
  const { scope, record } = resolved;
  let conversationId = input.conversationId ? String(input.conversationId).trim() : "";
  if (conversationId) {
    const existing = await db.assistantConversation.findFirst({
      where: {
        id: conversationId,
        userId: input.user.id
      },
      select: {
        id: true
      }
    });
    if (!existing) return {
      ok: false,
      status: 404,
      error: "That conversation was not found."
    };
  } else {
    const created = await db.assistantConversation.create({
      data: {
        userId: input.user.id,
        title: instruction.slice(0, 80)
      }
    });
    conversationId = created.id;
  }
  const result = record && scope.pageType === "enquiries" && /latest (?:customer )?(?:quote|quotation) status/i.test(instruction)
    ? quotationStatus(record as EnquiryRecord)
    : record ? await answerRecord(scope, record) : await answerPage(scope);
  await db.assistantMessage.create({
    data: {
      conversationId,
      role: "OWNER",
      content: instruction,
      stepsJson: stringifyJson({
        readOnly: true,
        scope
      })
    }
  });
  const assistantMessage = await db.assistantMessage.create({
    data: {
      conversationId,
      role: "ASSISTANT",
      content: result.answer,
      stepsJson: stringifyJson({
        readOnly: true,
        scope,
        evidence: result.evidence
      })
    }
  });
  await db.assistantConversation.update({
    where: {
      id: conversationId
    },
    data: {
      lastMessageAt: new Date()
    }
  });
  return {
    ok: true,
    status: 200,
    conversationId,
    messageId: assistantMessage.id,
    answer: result.answer,
    evidence: result.evidence,
    scope,
    readOnly: true
  };
}
