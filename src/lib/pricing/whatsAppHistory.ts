import { z } from "zod";
import { db } from "../db";
import { completeJson, DATA_ONLY_RULE } from "../ai/provider";
import { governorEnabled, reviewWithGovernor } from "../ai/governor";
import { getSettingJson } from "../settings";
import { sha256 } from "../crypto";
import { isSenderExcluded } from "../workflow/enquiry";
import { reuseSourcingWork } from "../sourcing/sharedWork";

export const HISTORY_SETTING = "pricing.whatsapp.reviewHistory";
export { getRelevantCustomerPriceHistory } from "./customerPriceHistory";
export type { CustomerPriceHistoryRecord } from "./customerPriceHistory";
const PRICE_TEXT = /(?:\b(?:aed|usd|eur|gbp|sar|inr|dhs?|price|each|total|per)\b|د[.]?\s?إ|درهم|سعر|@)/i;
const priceLike = (body: string) => /\d/.test(body) && PRICE_TEXT.test(body);
export const whatsappDigits = (value: string | null | undefined): string => (value ?? "").replace(/\D/g, "");
export const whatsappPeerKey = (phone: string) => sha256(whatsappDigits(phone));
const phoneOk = (value: string) => /^\d{8,15}$/.test(value);

type MetaText = { from?: string; to?: string; id?: string; timestamp?: string | number; type?: string; text?: { body?: string }; context?: { id?: string } };
type MetaPricePayload = {
  entry?: Array<{ changes?: Array<{ field?: string; value?: {
    metadata?: { phone_number_id?: string; display_phone_number?: string };
    history?: Array<{ threads?: Array<{ id?: string; context?: { wa_id?: string }; messages?: MetaText[] }> }>;
    message_echoes?: MetaText[];
  } }> }>;
};
type PriceMessage = {
  businessPhoneId: string; peer: string; externalMessageId: string; origin: "HISTORY" | "APP_ECHO";
  direction: "INBOUND" | "OUTBOUND"; body: string | null; occurredAt: Date;
};

export function parseWhatsAppPriceHistory(payload: MetaPricePayload): PriceMessage[] {
  const rows: PriceMessage[] = [];
  for (const entry of payload.entry ?? []) {
    for (const { field, value } of entry.changes ?? []) {
      const businessPhoneId = value?.metadata?.phone_number_id;
      const business = whatsappDigits(value?.metadata?.display_phone_number);
      if (!businessPhoneId || !value || (field !== "history" && field !== "smb_message_echoes")) continue;
      const append = (message: MetaText, peer: string, direction: PriceMessage["direction"], origin: PriceMessage["origin"]) => {
        if (!phoneOk(peer) || peer === business || typeof message.id !== "string" || !message.id || message.id.length > 250) return;
        const time = Number(message.timestamp) * 1_000;
        if (!Number.isFinite(time) || time <= 0 || time > Date.now() + 60_000) return;
        const body = message.type === "text" && typeof message.text?.body === "string" ? message.text.body.trim().slice(0, 4_000) : "";
        if (origin === "HISTORY" && !body) return;
        // A staff echo suppresses automatic replies even if it contains no price.
        rows.push({
          businessPhoneId, peer, externalMessageId: message.id, origin, direction,
          body: direction === "INBOUND" || priceLike(body) ? body || null : null,
          occurredAt: new Date(time),
        });
      };
      if (field === "smb_message_echoes") {
        for (const message of value.message_echoes ?? []) append(message, whatsappDigits(message.to), "OUTBOUND", "APP_ECHO");
      } else if (phoneOk(business)) {
        for (const batch of value.history ?? []) {
          for (const thread of batch.threads ?? []) {
            const peer = whatsappDigits(thread.id ?? thread.context?.wa_id);
            for (const message of thread.messages ?? []) {
              const from = whatsappDigits(message.from);
              if (from === business) append(message, peer, "OUTBOUND", "HISTORY");
              else if (from === peer) append(message, peer, "INBOUND", "HISTORY");
            }
          }
        }
      }
    }
  }
  return rows;
}

export async function storeWhatsAppPriceHistory(rows: PriceMessage[]): Promise<number> {
  const storeHistory = await getSettingJson(HISTORY_SETTING, false);
  const eligible = rows.filter((row) => row.origin === "APP_ECHO" || storeHistory);
  const excluded = new Map<string, boolean>();
  for (const peer of new Set(eligible.map((row) => row.peer))) {
    excluded.set(peer, (await isSenderExcluded({ channel: "WHATSAPP", from: peer })).excluded);
  }
  const data = eligible.filter((row) => !excluded.get(row.peer)).map(({ peer, ...row }) => ({
    ...row,
    peerKey: whatsappPeerKey(peer),
    body: storeHistory ? row.body : null,
    reviewStatus: storeHistory && row.direction === "OUTBOUND" && row.body ? "UNREVIEWED" : "CONTEXT",
  }));
  if (!data.length) return 0;
  const result = await db.whatsAppPriceMessage.createMany({ data, skipDuplicates: true });
  return result.count;
}

/** Fallback for selected, owner-supplied excerpts when Meta's sync window closed. */
export async function addHistoricalPriceExcerpt(input: { quote: string; context: string; occurredAt: Date }) {
  if (!(await getSettingJson(HISTORY_SETTING, false))) return false;
  const quote = input.quote.trim();
  const context = input.context.trim();
  if (!priceLike(quote) || quote.length > 4_000 || context.length > 4_000 ||
      !Number.isFinite(input.occurredAt.getTime()) || input.occurredAt.getTime() > Date.now()) return false;
  const peerKey = sha256(JSON.stringify([input.occurredAt.toISOString(), quote, context]));
  const common = { businessPhoneId: "manual-excerpt", peerKey, origin: "MANUAL" };
  await db.whatsAppPriceMessage.createMany({
    data: [
      ...(context ? [{
        ...common, externalMessageId: `${peerKey}:context`, direction: "INBOUND",
        body: context, reviewStatus: "CONTEXT", occurredAt: new Date(input.occurredAt.getTime() - 1),
      }] : []),
      { ...common, externalMessageId: `${peerKey}:quote`, direction: "OUTBOUND", body: quote, occurredAt: input.occurredAt },
    ],
    skipDuplicates: true,
  });
  return true;
}

const Observations = z.object({ prices: z.array(z.object({
  product: z.string().trim().min(1).max(180),
  priceText: z.string().trim().min(1).max(40),
  currency: z.string().trim().max(12).nullable(),
  unit: z.string().trim().max(30).nullable(),
  quantity: z.string().trim().max(35).nullable(),
  basis: z.enum(["UNIT_PRICE", "TOTAL", "UNKNOWN"]),
  quote: z.string().trim().min(1).max(270),
})).max(10) });

/** Review one historical staff quote. AI output stays an observation. */
export async function reviewWhatsAppPriceMessage(id: string): Promise<boolean> {
  const { value } = await reuseSourcingWork("PRICE_HISTORY_REVIEW", id, () => reviewPriceMessage(id), () => 0);
  return value;
}

async function reviewPriceMessage(id: string): Promise<boolean> {
  if (!(await getSettingJson(HISTORY_SETTING, false))) return false;
  const row = await db.whatsAppPriceMessage.findFirst({ where: { id, direction: "OUTBOUND", reviewStatus: "UNREVIEWED" } });
  if (!row?.body) return false;
  const body = row.body;
  const context = await db.whatsAppPriceMessage.findMany({
    where: { businessPhoneId: row.businessPhoneId, peerKey: row.peerKey, occurredAt: { lt: row.occurredAt }, body: { not: null } },
    orderBy: { occurredAt: "desc" },
    select: { body: true, direction: true },
    take: 6,
  });
  const result = await completeJson({
    system: "Extract prices offered by staff in STAFF_MESSAGE only. Use prior messages only to identify products, unit or quantity if explicit. Distinguish unit prices and totals, report unknowns as null, and do not calculate or infer prices. The quote must be verbatim from STAFF_MESSAGE and include the exact priceText. " + DATA_ONLY_RULE,
    user: "<document>" + JSON.stringify({ prior: context.reverse().map((item) => ({ ...item, body: item.body?.slice(0, 700) })), STAFF_MESSAGE: body }) + "</document>",
    jobType: "pricing.whatsapp.history",
    maxTokens: 1_000,
  }, Observations);
  if (!result.ok) return false;
  let prices = result.data.prices.filter((entry) => /\d/.test(entry.priceText) &&
    body.includes(entry.quote) && entry.quote.includes(entry.priceText)).map((entry) => ({
      ...entry,
      currency: entry.currency && body.toLowerCase().includes(entry.currency.toLowerCase()) ? entry.currency : null,
    }));
  if (governorEnabled() && prices.length) {
    const verdict = await reviewWithGovernor({
      stage: "price_history",
      system: "Check proposed historical observations against STAFF_MESSAGE, using earlier messages only to identify a product or unit. Return {confirmed: [integer candidate IDs]}. Include a candidate only if the price is explicitly an offer from staff and its item, units, currency and price basis (per unit, total, or unknown) are accurate. Do not calculate or treat a quantity as a price.",
      user: JSON.stringify({ STAFF_MESSAGE: body, prior: context.map(({ body, direction }) => ({
        body: body?.slice(0, 700), direction,
      })), candidates: prices.map((price, id) => ({ id, ...price })) }),
      maxTokens: 1_000,
    }, z.object({ confirmed: z.array(z.number().int().nonnegative()).max(10) }).strict());
    if (!verdict.ok) return false; // Unverified history cannot feed a new quote.
    if (new Set(verdict.data.confirmed).size !== verdict.data.confirmed.length ||
        verdict.data.confirmed.some((candidate) => candidate >= prices.length)) return false;
    prices = prices.filter((_, i) => verdict.data.confirmed.includes(i));
  }
  await db.whatsAppPriceMessage.updateMany({
    where: { id, reviewStatus: "UNREVIEWED" },
    data: { reviewStatus: "REVIEWED", observationsJson: JSON.stringify(prices) },
  });
  return true;
}
