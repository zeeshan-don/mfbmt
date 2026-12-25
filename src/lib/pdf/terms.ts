type OrgLike = {
  name?: string | null;
  quotationValidityDays?: number | null;
  defaultCurrency?: string | null;
  taxEnabled?: boolean | null;
  taxLabel?: string | null;
  timezone?: string | null;
} | null;

/**
 * Customer-facing validity sentence. When the quotation carries a concrete
 * validity instant (which may be earlier than the organization's default day
 * count because of the configured customer-quote validity hours or an earlier
 * supplier/stock validity), state that exact instant in the business time zone
 * so the printed terms can never promise longer than validityDate enforces.
 */
export function quoteValiditySentence(org: OrgLike, validityDate?: Date | null): string {
  const validity = org?.quotationValidityDays ?? 14;
  if (!validityDate || Number.isNaN(validityDate.getTime())) return `Quotation valid for ${validity} days from the date of issue.`;
  const timeZone = org?.timezone || "Asia/Dubai";
  let stamp: string;
  try {
    stamp = validityDate.toLocaleString("en-GB", { timeZone, day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) + " " + timeZone;
  } catch {
    stamp = validityDate.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  return `Quotation valid until ${stamp}.`;
}

export function buildQuoteTerms(org: OrgLike, validityDate?: Date | null): string {
  const taxLine = org?.taxEnabled
    ? `${org?.taxLabel ?? "VAT"} is shown separately where applicable.`
    : "Prices exclude taxes unless stated. VAT will be applied as required by UAE law.";
  return [
    quoteValiditySentence(org, validityDate),
    "Prices are based on supplier availability at the time of quotation and may change if stock or supplier pricing changes.",
    "Delivery is subject to stock confirmation and transport availability.",
    `Payment terms as agreed with ${org?.name ?? "the company"} accounts.`,
    taxLine,
    "This quotation is not an invoice and does not reserve stock.",
  ].join("\n");
}
