import { db } from "../db";
import { getTenantId } from "../tenant";
import { whatsappDigits, whatsappPeerKey } from "./whatsAppHistory";

export type CustomerPriceHistorySource =
  | "APPROVED_SELLING_PRICE"
  | "WHATSAPP_PRICE_OBSERVATION"
  | "KNOWLEDGE_RECORD";

export type CustomerPriceHistoryRecord = {
  id: string;
  organizationId: string;
  source: CustomerPriceHistorySource;
  customerId: string | null;
  customerKey: string | null;
  peerKey: string | null;
  productId: string | null;
  sku: string | null;
  productName: string | null;
  approved: boolean;
  approvalStatus: "APPROVED" | "UNAPPROVED" | "CONTEXT";
  canBeCurrentPrice: boolean;
  applicable: boolean;
  priceText: string | null;
  amountFils: number | null;
  currency: string | null;
  unit: string | null;
  quantity: number | null;
  quantityLimit: number | null;
  observedAt: Date;
  validUntil: Date | null;
  rank: number;
  matchType: "EXACT" | "FUZZY" | "CONTEXT";
  evidence: string | null;
};

type Query = {
  organizationId?: string | null;
  orgId?: string | null;
  tenantId?: string | null;
  organization?: string | null;
  customerId?: string | null;
  customer?: string | null;
  customerPhone?: string | null;
  phone?: string | null;
  from?: string | null;
  peer?: string | null;
  peerKey?: string | null;
  productId?: string | null;
  product?: string | null;
  productName?: string | null;
  productText?: string | null;
  query?: string | null;
  request?: string | null;
  description?: string | null;
  sku?: string | null;
  SKU?: string | null;
  quantity?: number | null;
  qty?: number | null;
  unit?: string | null;
  limit?: number | null;
  take?: number | null;
  max?: number | null;
};

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return null;
}

function normalizeQuery(input: unknown, rest: unknown[]): Query {
  const query: Query = {};
  if (typeof input === "string") {
    // Common positional forms: (organizationId, customerId/customerPhone, product/sku)
    query.organizationId = input;
    if (typeof rest[0] === "string") {
      const second = rest[0] as string;
      if (/^\d{8,15}$/.test(second.replace(/\D/g, "")) || second.includes("@")) query.customerPhone = second;
      else if (second.length <= 40 && !/\s/.test(second)) query.sku = second;
      else query.product = second;
    }
    if (typeof rest[1] === "string") query.product = rest[1] as string;
    if (typeof rest[1] === "number") query.quantity = rest[1] as number;
    return query;
  }
  if (input && typeof input === "object") Object.assign(query, input as Query);
  return query;
}

function normalizeUnit(value: string | null | undefined): string | null {
  return value ? String(value).trim().toLowerCase() : null;
}

function parsePriceText(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = value.match(/(\d{1,7})(?:\.(\d{1,2}))?/);
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = match[2] ? Number(match[2].padEnd(2, "0")) : 0;
  const fils = whole * 100 + fraction;
  return fils > 0 ? fils : null;
}

function productMatchesText(observationProduct: string, requested: string | null, sku: string | null): "EXACT" | "FUZZY" | "CONTEXT" {
  const left = observationProduct.trim().toLowerCase();
  const requestedText = (requested ?? "").trim().toLowerCase();
  const skuText = (sku ?? "").trim().toLowerCase();
  if (skuText && left === skuText) return "EXACT";
  if (requestedText && left === requestedText) return "EXACT";
  if (skuText && (left.includes(skuText) || skuText.includes(left))) return "FUZZY";
  if (requestedText && (left.includes(requestedText) || requestedText.includes(left))) return "FUZZY";
  return "CONTEXT";
}

export async function getRelevantCustomerPriceHistory(input: unknown = {}, ...rest: unknown[]): Promise<CustomerPriceHistoryRecord[]> {
  const query = normalizeQuery(input, rest);
  const organizationId = query.organizationId ?? query.orgId ?? query.tenantId ?? query.organization ?? getTenantId();
  if (!organizationId) return [];

  const customerId = query.customerId ?? query.customer ?? null;
  let customerPhone = query.customerPhone ?? query.phone ?? query.from ?? query.peer ?? null;
  const peerKeyInput = query.peerKey ?? null;

  // Resolve a customer phone from the customer record when only an id is given.
  if (!customerPhone && customerId) {
    try {
      const customer = await db.customer.findFirst({ where: { id: customerId }, select: { phone: true } });
      customerPhone = customer?.phone ?? null;
    } catch {
      customerPhone = null;
    }
  }
  const customerKey = customerPhone ? whatsappDigits(customerPhone) : null;
  const peerKey = peerKeyInput ?? (customerKey ? whatsappPeerKey(customerKey) : null);

  const sku = query.sku ?? query.SKU ?? null;
  const productText = query.product ?? query.productName ?? query.productText ?? query.query ?? query.request ?? query.description ?? null;
  const quantity = asNumber(query.quantity ?? query.qty);
  const unit = normalizeUnit(query.unit);
  const limit = Math.min(Math.max(Number(query.limit ?? query.take ?? query.max ?? 10) || 10, 1), 50);

  const requestedProduct = sku ?? productText;
  const records: CustomerPriceHistoryRecord[] = [];

  // 1-4. Approved selling prices (authoritative current pricing, general/customer context).
  try {
    const where: Record<string, unknown> = { organizationId, active: true };
    if (sku) where.product = { sku: { equals: sku, mode: "insensitive" } };
    else if (productText) where.product = { OR: [{ sku: { contains: productText, mode: "insensitive" } }, { name: { contains: productText, mode: "insensitive" } }] };
    const approved = await db.approvedSellingPrice.findMany({
      where,
      include: { product: true },
      take: Math.min(limit, 20),
      orderBy: { updatedAt: "desc" },
    });
    for (const price of approved) {
      const product = price.product;
      const now = new Date();
      const valid = price.validUntil.getTime() > now.getTime();
      const unitMatches = !unit || price.unit.toLowerCase() === unit;
      const quantityOk = price.quantityLimit == null || (quantity != null && quantity <= price.quantityLimit);
      const applicable = valid && unitMatches && quantityOk && price.amountFils > 0;
      const exact = Boolean(sku && product.sku.toLowerCase() === sku.toLowerCase()) ||
        Boolean(productText && product.name.toLowerCase() === productText.toLowerCase());
      // Priority: exact customer + exact SKU + approved price = 1, otherwise approved general price = 3.
      const rank = customerKey && exact ? 1 : exact ? 3 : 4;
      records.push({
        id: price.id,
        organizationId: price.organizationId,
        source: "APPROVED_SELLING_PRICE",
        customerId,
        customerKey,
        peerKey,
        productId: product.id,
        sku: product.sku,
        productName: product.name,
        approved: true,
        approvalStatus: "APPROVED",
        canBeCurrentPrice: applicable,
        applicable,
        priceText: (price.amountFils / 100).toFixed(2),
        amountFils: price.amountFils,
        currency: "AED",
        unit: price.unit,
        quantity: quantity ?? null,
        quantityLimit: price.quantityLimit,
        observedAt: price.updatedAt,
        validUntil: price.validUntil,
        rank,
        matchType: exact ? "EXACT" : "FUZZY",
        evidence: `Approved selling price AED ${(price.amountFils / 100).toFixed(2)} / ${price.unit}`,
      });
    }
  } catch {
    // Leave approved-price retrieval best-effort; historical observations still apply.
  }

  // 5. Historical WhatsApp observations (unapproved, internal context only).
  if (peerKey) {
    try {
      const rows = await db.whatsAppPriceMessage.findMany({
        where: {
          organizationId,
          peerKey,
          direction: "OUTBOUND",
          body: { not: null },
        },
        orderBy: { occurredAt: "desc" },
        take: 30,
      });
      for (const row of rows) {
        const observations = safeParseObservations(row.observationsJson);
        for (const observation of observations) {
          const match = productMatchesText(observation.product, requestedProduct ?? productText, sku);
          if (requestedProduct && match === "CONTEXT") continue;
          const exact = match === "EXACT";
          // Unapproved observations are never current prices.
          records.push({
            id: `${row.id}:${observation.product}:${observation.priceText}`,
            organizationId: row.organizationId,
            source: "WHATSAPP_PRICE_OBSERVATION",
            customerId,
            customerKey,
            peerKey,
            productId: null,
            sku: exact ? (sku ?? observation.product) : observation.product,
            productName: observation.product,
            approved: false,
            approvalStatus: row.reviewStatus === "REVIEWED" ? "UNAPPROVED" : "CONTEXT",
            canBeCurrentPrice: false,
            applicable: false,
            priceText: observation.priceText,
            amountFils: parsePriceText(observation.priceText),
            currency: observation.currency,
            unit: observation.unit,
            quantity: observation.quantity ? asNumber(observation.quantity) : null,
            quantityLimit: null,
            observedAt: row.occurredAt,
            validUntil: null,
            rank: exact ? 5 : 6,
            matchType: exact ? "EXACT" : "FUZZY",
            evidence: observation.quote,
          });
        }
      }
    } catch {
      // Historical retrieval must never throw into the live reply path.
    }
  }

  // Optional approved knowledge records for customer-specific terms.
  try {
    const knowledge = await db.knowledgeRecord.findMany({
      where: {
        organizationId,
        scope: "CUSTOMER",
        scopeRef: customerId ?? customerKey ?? undefined,
        status: "APPROVED",
      },
      orderBy: { updatedAt: "desc" },
      take: 10,
    });
    for (const record of knowledge) {
      const value = safeParseJson(record.valueJson);
      const priceText = typeof value.priceText === "string" ? value.priceText : null;
      if (!priceText) continue;
      records.push({
        id: record.id,
        organizationId: record.organizationId,
        source: "KNOWLEDGE_RECORD",
        customerId,
        customerKey,
        peerKey,
        productId: null,
        sku: typeof value.sku === "string" ? value.sku : null,
        productName: typeof value.product === "string" ? value.product : null,
        approved: true,
        approvalStatus: "APPROVED",
        canBeCurrentPrice: false,
        applicable: false,
        priceText,
        amountFils: parsePriceText(priceText),
        currency: typeof value.currency === "string" ? value.currency : null,
        unit: typeof value.unit === "string" ? value.unit : null,
        quantity: asNumber(value.quantity),
        quantityLimit: null,
        observedAt: record.updatedAt,
        validUntil: record.expiresAt ?? null,
        rank: customerKey ? 2 : 4,
        matchType: requestedProduct && typeof value.product === "string" && value.product.toLowerCase() === requestedProduct.toLowerCase() ? "EXACT" : "FUZZY",
        evidence: record.subjectKey,
      });
    }
  } catch {
    // Best-effort only.
  }

  // Sort by priority rank, then exactness, then newest observation.
  records.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.matchType !== b.matchType) {
      const score = (type: string) => (type === "EXACT" ? 0 : type === "FUZZY" ? 1 : 2);
      return score(a.matchType) - score(b.matchType);
    }
    return b.observedAt.getTime() - a.observedAt.getTime();
  });

  return records.slice(0, limit);
}

function safeParseJson(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type Observation = {
  product: string;
  priceText: string;
  currency: string | null;
  unit: string | null;
  quantity: string | null;
  basis: string;
  quote: string;
};

function safeParseObservations(value: string | null | undefined): Observation[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return [];
    const prices = (parsed as { prices?: unknown }).prices;
    if (!Array.isArray(prices)) return [];
    return prices
      .filter((item) => item && typeof item === "object")
      .map((item) => item as Observation)
      .filter((item) => typeof item.product === "string" && typeof item.priceText === "string");
  } catch {
    return [];
  }
}
