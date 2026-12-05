"use server";

import { redirect } from "next/navigation";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/db";
import { normalizeUnit } from "@/lib/catalog/normalize";
import { getSettingJson, setSettingJson } from "@/lib/settings";
import { writeAudit } from "@/lib/audit";
import { requestWhatsAppPriceHistory } from "@/lib/integrations/whatsapp";
import { addHistoricalPriceExcerpt, HISTORY_SETTING, reviewWhatsAppPriceMessage } from "@/lib/pricing/whatsAppHistory";
import {
  parseAedFils, prepareCustomerPriceReply, priceReplyMode, PRICE_REPLY_SETTING, sendCustomerPriceReply, sendCustomerPriceReplyEmail, validReplyQuantity,
} from "@/lib/pricing/customerPriceReply";
import { enqueueJob } from "@/lib/workflow/jobs";
import { JOB_TYPES } from "@/lib/constants";

const page = "/inventory/price-replies";
const result = (ok: boolean, detail: string): never =>
  redirect(`${page}?${ok ? "saved" : "error"}=${encodeURIComponent(detail)}`);
const value = (data: FormData, key: string): string => String(data.get(key) ?? "").trim();

export async function savePriceReplySettings(data: FormData) {
  const owner = await requireOwner();
  const mode = value(data, "mode");
  if (!["OFF", "DRAFT", "AUTO"].includes(mode)) return result(false, "Select a reply mode.");
  if (mode === "AUTO" && data.get("confirmAuto") !== "on" && await priceReplyMode() !== "AUTO") {
    return result(false, "Confirm that approved SKUs may send live replies.");
  }
  await setSettingJson(PRICE_REPLY_SETTING, mode);
  await setSettingJson(HISTORY_SETTING, data.get("history") === "on");
  await writeAudit({
    action: "whatsapp.price_reply_settings", entityType: "AppSetting", entityId: PRICE_REPLY_SETTING,
    actorId: owner.id, actorLabel: owner.name, meta: { mode, history: data.get("history") === "on" },
  });
  return result(true, "WhatsApp price reply settings saved.");
}

export async function saveApprovedSellingPrice(data: FormData) {
  const owner = await requireOwner();
  const sku = value(data, "sku");
  const amountFils = parseAedFils(value(data, "amount"));
  const taxTreatment = value(data, "tax");
  const expiry = value(data, "expiry");
  // The price sheet expresses dates in UAE time, including the selected day.
  const end = new Date(`${expiry}T23:59:59.999+04:00`);
  const quantityText = value(data, "limit");
  const quantityLimit = quantityText && /^\d+$/.test(quantityText) ? Number(quantityText) : null;
  const autoReply = data.get("autoReply") === "on";
  if (!sku || amountFils === null || !["INCLUDED", "EXCLUDED"].includes(taxTreatment) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(expiry) || !Number.isFinite(end.getTime()) || end <= new Date() ||
      new Date(end.getTime() + 4 * 60 * 60 * 1_000).toISOString().slice(0, 10) !== expiry ||
      ((autoReply || quantityText) && (quantityLimit == null || !validReplyQuantity(quantityLimit)))) {
    return result(false, "Enter a positive AED price, VAT treatment and future validity. Auto replies require a whole-number quantity cap.");
  }
  const product = await db.product.findFirst({ where: { sku, isDemo: false }, select: { id: true, unit: true } });
  if (!product) return result(false, "That SKU was not found in this workspace.");
  const fields = { unit: normalizeUnit(product.unit), amountFils, taxTreatment, validUntil: end, quantityLimit, autoReply, active: true, approvedById: owner.id };
  // Unique product ownership is enforced by the catalogue lookup and the tenant guard.
  await db.approvedSellingPrice.upsert({ where: { productId: product.id }, create: { productId: product.id, ...fields }, update: fields });
  await writeAudit({
    action: "inventory.selling_price_approved", entityType: "Product", entityId: product.id,
    actorId: owner.id, actorLabel: owner.name, meta: { ...fields, validUntil: end.toISOString() },
  });
  return result(true, "Selling price approved.");
}

export async function disableApprovedSellingPrice(data: FormData) {
  const owner = await requireOwner();
  const id = value(data, "id");
  if (!id) return result(false, "Choose a price.");
  const disabled = await db.approvedSellingPrice.updateMany({ where: { id }, data: { active: false, autoReply: false } });
  if (!disabled.count) return result(false, "The price was not found.");
  await writeAudit({ action: "inventory.selling_price_disabled", entityType: "ApprovedSellingPrice", entityId: id, actorId: owner.id, actorLabel: owner.name });
  return result(true, "Selling price disabled.");
}

export async function requestPriceHistoryAction() {
  await requireOwner();
  const requested = await requestWhatsAppPriceHistory();
  return result(requested.ok, requested.detail);
}

export async function reviewPriceHistoryAction(data: FormData) {
  await requireOwner();
  const reviewed = await reviewWhatsAppPriceMessage(value(data, "id"));
  return result(reviewed, reviewed ? "Historical price observations are ready for review." : "Review was unavailable. Check history settings and the AI connection.");
}

export async function queuePriceHistoryReview() {
  await requireOwner();
  if (!(await getSettingJson(HISTORY_SETTING, false))) return result(false, "Enable history review first.");
  const rows = await db.whatsAppPriceMessage.findMany({
    where: { direction: "OUTBOUND", body: { not: null }, reviewStatus: "UNREVIEWED" },
    orderBy: { occurredAt: "desc" }, select: { id: true }, take: 10,
  });
  let queued = 0;
  for (const row of rows) {
    const job = await enqueueJob({
      type: JOB_TYPES.REVIEW_WHATSAPP_PRICE_HISTORY, payload: { priceMessageId: row.id },
      idempotencyKey: `whatsapp-price-review:${row.id}`, maxAttempts: 1,
    });
    if (job.created) queued += 1;
  }
  return result(true, queued ? `Queued ${queued} historical messages for AI review.` : "No new historical messages were queued.");
}

export async function addHistoricalPriceExcerptAction(data: FormData) {
  await requireOwner();
  const date = value(data, "date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return result(false, "Enter the date of the original staff reply.");
  const occurredAt = new Date(`${date}T00:00:00+04:00`);
  const added = await addHistoricalPriceExcerpt({ quote: value(data, "quote"), context: value(data, "context"), occurredAt });
  return result(added, added ? "Historical excerpt added for review." : "Enable history review and paste a valid staff price reply.");
}

export async function replyWithApprovedPrice(data: FormData) {
  const owner = await requireOwner();
  const id = value(data, "id");
  const key = value(data, "reviewKey");
  if (!id || !/^[a-f0-9]{64}$/.test(key)) return result(false, "Open and review the draft before sending.");
  const sent = await sendCustomerPriceReply(id, key);
  await writeAudit({
    action: "whatsapp.price_reply_reviewed", entityType: "CustomerPriceReply", entityId: id,
    actorId: owner.id, actorLabel: owner.name, meta: { sent: sent.ok },
  });
  return result(sent.ok, sent.ok ? "Price reply accepted." : sent.detail);
}

export async function replyWithApprovedPriceEmail(data: FormData) {
  const owner = await requireOwner();
  const id = value(data, "id");
  const key = value(data, "reviewKey");
  if (!id || !/^[a-f0-9]{64}$/.test(key)) return result(false, "Open and review the draft before sending.");
  const sent = await sendCustomerPriceReplyEmail(id, key);
  await writeAudit({
    action: "email.price_reply_reviewed", entityType: "CustomerPriceReply", entityId: id,
    actorId: owner.id, actorLabel: owner.name, meta: { sent: sent.ok },
  });
  return result(sent.ok, sent.ok ? "Price reply sent by email." : sent.detail);
}

export async function refreshPriceReplyAction(data: FormData) {
  await requireOwner();
  const draft = await db.customerPriceReply.findFirst({
    where: { id: value(data, "id"), status: "DRAFT" }, select: { message: { select: { enquiryId: true } } },
  });
  const refreshed = draft?.message.enquiryId && await prepareCustomerPriceReply(draft.message.enquiryId, true);
  return result(Boolean(refreshed), refreshed ? "Draft refreshed. Review it before sending." : "There is no eligible price or live enquiry for this draft.");
}
