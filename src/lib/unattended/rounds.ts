import { readBodyCatalogueIdentity } from "../sourcing/bodyCatalogueIdentity";
import { currentPublicRfqCity, readCurrentRfqRequirements, rfqCustomerTermSourceSelect } from "./rfqCustomerTerms";
import { queuedRfqRequirementsMatch, rfqRequirementLines, type RfqRequirement } from "./rfqRequirements";
import { gasketRfqPayloadMatches, type GasketRfqSnapshot } from "./gasketRfqPresentation";
import { currentGasketRfqSnapshots } from "./gasketRfqGuard";
import { requisitionGasketDiscoveryHeld } from "../intake/requisitionGasketHold";
import { createHash, randomUUID } from "node:crypto";
import { mailboxSenderForRole } from "../email/mailboxes";
import { currentInventoryCoverage } from "../inventory/currentCoverage";
import { inventoryCoverage } from "../inventory/coverage";
import { companyAmendmentBody, currentCompanyAmendmentLines, applyAcceptedCompanyAmendment } from "./company-amendment-snapshot";
import { loadExcelJs } from "../exceljs";
import JSZip from "jszip";
import { db } from "../db";
import { requireTenantId } from "../tenant";
import { parseJson, stringifyJson } from "../json";
import { saveBuffer } from "../storage";
import { sourcingNow } from "./clock";
import {
  getSourcingPolicy,
  outreachPermission,
  isCompanyRoundMode,
  type SourcingPolicyRecord,
} from "./policy";
import { discoverEnquiryLines, ensureDiscoveryRecords } from "./discovery";
import { enqueueUnattendedMessage, dispatchPendingForEnquiry } from "./planning";
import { sweepCompanyRfqDispatch, type CompanyDispatchSweep } from "./companyDispatchRecovery";
import { deliverThroughTransport } from "./transport";
import { canonicalKeyForItem, mergeCompatibleDemandGroups } from "../sourcing/consolidation";
import { supervise, checkSupplierConfidentiality } from "../supervisor";
import { compareOutreachCandidates, shortlistOutreach } from "./outreachShortlist";
import { loadRoundContacts, roundSourceIdentity, type RoundContact } from "./roundShortlist";
import { claimExpiredRoundProofRefreshes, MAX_ROUND_STALE_PROOF_REFRESHES } from "./roundProofRefresh";
import type { QualifiedCandidate } from "./discovery";

const DAY_MS = 24 * 60 * 60 * 1000;
const ROUND_LEASE_MS = 5 * 60 * 1000;
const RECOVERY_LOOKBACK_DAYS = 14;
const URGENT_HORIZON_HOURS = 12;

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number };

export function zonedParts(date: Date, timeZone: string): LocalParts {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(date);
  const pick = (type: string) => Number(parts.find((entry) => entry.type === type)?.value ?? 0);
  return { year: pick("year"), month: pick("month"), day: pick("day"), hour: pick("hour"), minute: pick("minute") };
}

function localDateString(parts: LocalParts): string {
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function isoWeekday(dateString: string): number {
  const [year, month, day] = dateString.split("-").map(Number);
  const jsDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return jsDay === 0 ? 7 : jsDay;
}

/** Convert a business-timezone local date and HH:mm to the exact UTC instant. */
export function zonedTimeToUtc(dateString: string, timeString: string, timeZone: string): Date {
  const [year, month, day] = dateString.split("-").map(Number);
  const [hour, minute] = timeString.split(":").map(Number);
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Two-pass offset convergence handles DST transitions in any timezone.
  let result = guess;
  for (let pass = 0; pass < 2; pass += 1) {
    const parts = zonedParts(new Date(result), timeZone);
    const observed = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
    result += guess - observed;
  }
  return new Date(result);
}

function addDaysToDateString(dateString: string, days: number): string {
  const [year, month, day] = dateString.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return next.toISOString().slice(0, 10);
}

export type RoundSlot = { roundKey: string; scheduledFor: Date; localDate: string; time: string };

export function roundSlotsBetween(
  policy: SourcingPolicyRecord,
  from: Date,
  to: Date,
): RoundSlot[] {
  const timeZone = policy.businessTimezone || "Asia/Dubai";
  const times = parseJson<string[]>(policy.roundTimesJson, ["10:00", "13:00", "16:00", "18:00"])
    .filter((entry) => /^([01]\d|2[0-3]):[0-5]\d$/.test(entry))
    .sort();
  const businessDays = new Set(parseJson<number[]>(policy.businessDaysJson, [1, 2, 3, 4, 5]).map(Number));
  const holidays = new Set(parseJson<string[]>(policy.holidaysJson, []));
  const startParts = zonedParts(from, timeZone);
  const endParts = zonedParts(to, timeZone);
  const startDate = localDateString(startParts);
  const endDate = localDateString(endParts);
  const slots: RoundSlot[] = [];
  let current = startDate;
  let guard = 0;
  while (current <= endDate && guard < 400) {
    guard += 1;
    const weekday = isoWeekday(current);
    if (businessDays.has(weekday) && !holidays.has(current)) {
      for (const time of times) {
        const scheduledFor = zonedTimeToUtc(current, time, timeZone);
        if (scheduledFor.getTime() >= from.getTime() && scheduledFor.getTime() <= to.getTime()) {
          slots.push({ roundKey: `${current}T${time}`, scheduledFor, localDate: current, time });
        }
      }
    }
    current = addDaysToDateString(current, 1);
  }
  return slots;
}

export function roundKeyForDate(dateString: string, timeString: string, prefix = ""): string {
  return `${prefix}${dateString}T${timeString}`;
}

function loadPolicy(row: NonNullable<Awaited<ReturnType<typeof db.sourcingPolicy.findFirst>>>): SourcingPolicyRecord {
  return {
    ...row,
    maxOrderValueAed: row.maxOrderValueAed == null ? null : Number(row.maxOrderValueAed),
    maxEnquiryExposureAed: row.maxEnquiryExposureAed == null ? null : Number(row.maxEnquiryExposureAed),
  } as unknown as SourcingPolicyRecord;
}

export async function ensureDueRounds(policy: SourcingPolicyRecord, now = sourcingNow()): Promise<{
  created: number;
  recovered: number;
  rounds: Array<{ id: string; roundKey: string; status: string; recovered: boolean; scheduledFor: Date }>;
}> {
  const organizationId = await requireTenantId();
  const timeZone = policy.businessTimezone || "Asia/Dubai";
  const localNow = zonedParts(now, timeZone);
  const today = localDateString(localNow);
  // Find the last scheduled round so downtime recovery resumes exactly after it.
  const latest = await db.sourcingRound.findFirst({
    where: { organizationId },
    orderBy: { scheduledFor: "desc" },
    select: { scheduledFor: true },
  });
  const horizonDays = Math.max(2, Math.min(RECOVERY_LOOKBACK_DAYS, Math.ceil(policy.maxWaitHours / 24) + 1));
  // Candidate range: from latest round (exclusive) or bounded lookback.
  const from = latest
    ? new Date(latest.scheduledFor.getTime() + 1000)
    : new Date(now.getTime() - horizonDays * DAY_MS);
  const dueSlots = roundSlotsBetween(policy, from, now);
  let created = 0;
  let recovered = 0;
  for (const slot of dueSlots) {
    const isRecovered = now.getTime() - slot.scheduledFor.getTime() > 5 * 60 * 1000;
    try {
      const round = await db.sourcingRound.create({
        data: {
          organizationId,
          roundKey: slot.roundKey,
          scheduledFor: slot.scheduledFor,
          cutoffAt: slot.scheduledFor,
          timezone: timeZone,
          status: "OPEN",
          recovered: isRecovered,
        },
      });
      created += 1;
      if (isRecovered) recovered += 1;
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
    }
  }
  const openRounds = await db.sourcingRound.findMany({
    where: { organizationId, status: { in: ["OPEN", "PROCESSING"] }, scheduledFor: { lte: now } },
    orderBy: { scheduledFor: "asc" },
  });
  return {
    created,
    recovered,
    rounds: openRounds.map((round) => ({
      id: round.id,
      roundKey: round.roundKey,
      status: round.status,
      recovered: round.recovered,
      scheduledFor: round.scheduledFor,
    })),
  };
}

async function claimRound(roundId: string): Promise<boolean> {
  const now = sourcingNow();
  const leaseToken = randomUUID();
  const result = await db.sourcingRound.updateMany({
    where: {
      id: roundId,
      OR: [
        { status: "OPEN" },
        { status: "PROCESSING", leaseExpiresAt: { lt: now } },
      ],
    },
    data: {
      status: "PROCESSING",
      leaseToken,
      leaseExpiresAt: new Date(now.getTime() + ROUND_LEASE_MS),
      startedAt: now,
    },
  });
  return result.count === 1;
}

async function completeRound(roundId: string, status: string, stats: Record<string, unknown>): Promise<void> {
  await db.sourcingRound.update({
    where: { id: roundId },
    data: {
      status,
      completedAt: sourcingNow(),
      leaseToken: null,
      leaseExpiresAt: null,
      statsJson: stringifyJson(stats),
    },
  });
}

async function discoverActiveEnquiries(policy: SourcingPolicyRecord, limit = 200): Promise<{ enquiries: number; lines: number }> {
  const organizationId = await requireTenantId();
  const enquiries = await db.enquiry.findMany({
    where: {
      organizationId,
      archivedAt: null,
      status: { notIn: ["CLOSED", "REJECTED", "IGNORED"] },
      NOT: { items: { some: { sourceKey: { startsWith: "responses:" } } } },
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  let lines = 0;
  let staleRefreshBudget = MAX_ROUND_STALE_PROOF_REFRESHES;
  const allowExpiredProofRefresh = outreachPermission(policy).allowed &&
    parseJson<{ allowFreshSearch?: boolean } | null>(policy.escalationJson, null)?.allowFreshSearch !== false &&
    (await import("../sourcing/adapters/web")).webSearchAdapter.available();
  for (const enquiry of enquiries) {
    await ensureDiscoveryRecords(enquiry.id);
    const pending = await db.sourcingDiscoveryLine.count({
      where: { enquiryId: enquiry.id, status: { in: ["PENDING", "FAILED"] } },
    });
    const items = await db.enquiryItem.findMany({
      where: { enquiryId: enquiry.id, retiredAt: null },
      select: { id: true, updatedAt: true },
    });
    if (items.length === 0) continue;
    const discovered = await db.sourcingDiscoveryLine.findMany({
      where: { enquiryId: enquiry.id },
      select: { enquiryItemId: true, completedAt: true, status: true },
    });
    const doneAt = new Map(discovered.map((row) => [row.enquiryItemId, row]));
    const needsDiscovery =
      pending > 0 ||
      items.some((item) => {
        const row = doneAt.get(item.id);
        if (!row || !row.completedAt || row.status === "SKIPPED" || row.status === "FAILED") return Boolean(row) ? false : true;
        return item.updatedAt.getTime() > row.completedAt.getTime() + 1000;
      });
    if (needsDiscovery) {
      const result = await discoverEnquiryLines(enquiry.id, { maxItemsOverride: Math.max(50, policy.maxLinesPerRound) });
      lines += result.lines.length;
      continue;
    }
    if (!allowExpiredProofRefresh || staleRefreshBudget === 0) continue;
    const ids = await claimExpiredRoundProofRefreshes({ organizationId, enquiryId: enquiry.id,
      unchangedIds: items.filter((item) => doneAt.get(item.id)?.status === "DONE").map((item) => item.id),
      now: sourcingNow(), limit: staleRefreshBudget });
    if (!ids.length) continue;
    staleRefreshBudget -= ids.length;
    const result = await discoverEnquiryLines(enquiry.id, {
      maxItemsOverride: Math.max(50, policy.maxLinesPerRound), lineIds: ids,
    });
    lines += result.lines.length;
  }
  return { enquiries: enquiries.length, lines };
}

export type RoundDemandInput = {
  demandId: string;
  enquiryId: string;
  enquiryItemId: string;
  description: string;
  quantity: number;
  unit: string;
  toSource: number;
  canonicalKey: string;
  spec: ReturnType<typeof canonicalKeyForItem>["spec"];
  qualified: QualifiedCandidate[];
};

async function upsertDemandsForRound(round: {
  id: string;
  organizationId: string;
  cutoffAt: Date;
}): Promise<{ created: number; updated: number; ready: number; confirmed: number; reserved: number }> {
  const organizationId = round.organizationId;
  const enquiries = await db.enquiry.findMany({
    where: {
      organizationId,
      archivedAt: null,
      status: { notIn: ["CLOSED", "REJECTED", "IGNORED"] },
      NOT: { items: { some: { sourceKey: { startsWith: "responses:" } } } },
      createdAt: { lte: round.cutoffAt },
    },
    include: {
      items: { where: { retiredAt: null }, orderBy: [{ lineNo: "asc" }, { id: "asc" }] },
    },
    orderBy: { createdAt: "asc" },
  });
  let created = 0;
  let updated = 0;
  let ready = 0;
  let confirmed = 0;
  let reserved = 0;
  for (const enquiry of enquiries) {
    if (enquiry.items.length === 0) continue;
    const discoveryRows = await db.sourcingDiscoveryLine.findMany({ where: { enquiryId: enquiry.id } });
    const discoveryByItem = new Map(discoveryRows.map((row) => [row.enquiryItemId, row]));
    const salesLines = await db.salesOrderLine.findMany({
      where: { enquiryItemId: { in: enquiry.items.map((item) => item.id) } },
      select: { enquiryItemId: true, salesOrder: { select: { status: true } } },
    });
    const confirmedItems = new Set(
      salesLines
        .filter((line) => line.enquiryItemId && !["CANCELLED", "CLOSED"].includes(line.salesOrder.status))
        .map((line) => line.enquiryItemId as string),
    );
    const reservationRows = await db.stockReservation
      .findMany({
        where: {
          enquiryItemId: { in: enquiry.items.map((item) => item.id) },
          status: "ACTIVE",
          expiresAt: { gt: sourcingNow() },
        },
        select: { enquiryItemId: true, quantity: true },
      })
      .catch(() => [] as Array<{ enquiryItemId: string | null; quantity: number }>);
    const reservedByItem = new Map<string, number>();
    for (const row of reservationRows) {
      if (!row.enquiryItemId) continue;
      reservedByItem.set(row.enquiryItemId, (reservedByItem.get(row.enquiryItemId) ?? 0) + Number(row.quantity));
    }
    for (const item of enquiry.items) {
      const discovery = discoveryByItem.get(item.id);
      const result = discovery ? parseJson<Record<string, unknown>>(discovery.resultJson, {}) : {};
      const exactGasket=requisitionGasketDiscoveryHeld(item);
      const action = exactGasket?"CLARIFY":String(result.action ?? "");
      const quantity = Number(item.quantity ?? 0);
      if (!(quantity > 0)) continue;
      const { key, spec } = canonicalKeyForItem(
        {
          description: item.description,
          category: item.category,
          brand: item.brand,
          size: item.size,
          material: item.material,
          grade: item.grade,
          pressureRating: item.pressureRating,
          schedule: item.schedule,
          standard: item.standard,
          unit: item.unit,
          industrialSpecJson: item.industrialSpecJson,
          verifiedBodyCatalogueIdentity: readBodyCatalogueIdentity(item, enquiry.extractedJson),
          fastenerSpecJson: item.fastenerSpecJson,
        },
        {
          deliveryLocation: enquiry.deliveryLocation,
          deliveryDeadline: enquiry.deliveryDate,
          commercialContext: `currency:${enquiry.currency ?? "AED"}`,
        },
      );
      const stockQty = exactGasket?0:action === "NONE" ? quantity : Math.max(0, Math.min(quantity, Number(result.stockQty ?? item.quantityFromStock ?? 0)));
      const reservedQty = Math.min(quantity, reservedByItem.get(item.id) ?? 0);
      const toSource = exactGasket?quantity:action === "NONE" ? 0 : Math.max(0, Number(result.toSource ?? quantity - stockQty - reservedQty));
      const isConfirmed = confirmedItems.has(item.id);
      const isReserved = (reservedByItem.get(item.id) ?? 0) > 0;
      const deadlineCandidates = [enquiry.responseDeadline, enquiry.deliveryDate].filter(Boolean) as Date[];
      const deadlineAt = deadlineCandidates.length > 0 ? new Date(Math.min(...deadlineCandidates.map((date) => date.getTime()))) : null;
      const hoursToDeadline = deadlineAt ? (deadlineAt.getTime() - sourcingNow().getTime()) / 3_600_000 : null;
      const urgency = hoursToDeadline != null && hoursToDeadline <= URGENT_HORIZON_HOURS ? "URGENT" : "NORMAL";
      const existing = await db.sourcingDemand.findUnique({
        where: { organizationId_enquiryItemId: { organizationId, enquiryItemId: item.id } },
      });
      if (existing && ["BATCHED", "QUOTED", "ORDERED"].includes(existing.status)) {
        // Late amendment: keep the original demand traceable and record a
        // changed quantity on the enquiry for a future amendment round.
        const [liveItem] = await currentInventoryCoverage([item]);
        const live = inventoryCoverage(liveItem);
        // A stale check is not evidence that the stock used on the prior RFQ disappeared.
        if (live.status === "CLARIFY" || (live.status === "UNCHECKED" && (existing.stockQty > 0 || item.quantityFromStock > 0))) continue;
        if (live.toSource != null && (existing.quantity !== quantity || existing.toSource !== live.toSource || existing.canonicalKey !== key)) {
          await db.sourcingDemand.update({ where: { id: existing.id }, data: {
            quantity, toSource: live.toSource, stockQty: live.fromStock, reservedQty, unit: spec.unit,
            canonicalKey: key, description: item.description, normalizedSpecJson: stringifyJson(spec), deadlineAt, urgency,
          } });
        }
        continue;
      }
      const baseStatus =
        toSource <= 0
          ? "CLOSED"
          : isConfirmed
            ? "CONFIRMED"
            : isReserved
              ? "RESERVED"
              : action === "DISCOVER"
                ? "ESTIMATED"
                : "UNRESOLVED";
      const data = {
        organizationId,
        enquiryId: enquiry.id,
        enquiryItemId: item.id,
        canonicalKey: key,
        normalizedSpecJson: stringifyJson(spec),
        description: item.description,
        quantity,
        unit: spec.unit,
        deliveryLocation: enquiry.deliveryLocation,
        deadlineAt,
        urgency,
        stockQty,
        reservedQty,
        toSource,
        status: baseStatus,
        roundId: round.id,
      };
      if (existing) {
        await db.sourcingDemand.update({ where: { id: existing.id }, data });
        updated += 1;
      } else {
        await db.sourcingDemand.create({ data });
        created += 1;
      }
      if (toSource > 0) {
        ready += 1;
        if (baseStatus === "CONFIRMED") confirmed += 1;
        if (baseStatus === "RESERVED") reserved += 1;
      }
    }
  }
  return { created, updated, ready, confirmed, reserved };
}

function buildSpecSummary(spec: ReturnType<typeof canonicalKeyForItem>["spec"]): string {
  const parts: string[] = [];
  if (spec.material) parts.push(`Material ${spec.material}`);
  if (spec.grade) parts.push(`Grade ${spec.grade}`);
  if (spec.size) parts.push(`Size ${spec.size}`);
  if (spec.dimensions) parts.push(`Dimensions ${spec.dimensions}`);
  if (spec.pressureRating) parts.push(`Pressure ${spec.pressureRating}`);
  if (spec.schedule) parts.push(`Schedule ${spec.schedule}`);
  if (spec.standard) parts.push(`Standard ${spec.standard}`);
  if (spec.brand) parts.push(`Brand ${spec.brand}`);
  if (spec.manufacturer) parts.push(`Manufacturer ${spec.manufacturer}`);
  if (spec.partNumber) parts.push(`Part ${spec.partNumber}`);
  if (spec.certifications.length > 0) parts.push(`Certifications ${spec.certifications.join(", ")}`);
  if (spec.packSize) parts.push(`Pack ${spec.packSize}`);
  return parts.join("; ");
}

function buildQuantityTiers(totalQuantity: number, units: string, demandCount: number): number[] {
  const tiers = new Set<number>();
  tiers.add(totalQuantity);
  if (demandCount > 1 && totalQuantity > 1) {
    tiers.add(Math.max(1, Math.round(totalQuantity / 2)));
  }
  return [...tiers].sort((a, b) => b - a);
}

function rfqToken(roundKey: string, organizationId: string, supplierId: string): string {
  return createHash("sha256").update(`company-batch:${organizationId}:${roundKey}:${supplierId}`).digest("hex").slice(0, 32);
}

function lineRefFor(canonicalKey: string, supplierId: string): string {
  return `ARG-L-${createHash("sha256").update(`${supplierId}:${canonicalKey}`).digest("hex").slice(0, 10).toUpperCase()}`;
}

type BatchLineDraft = {
  lineNo: number;
  lineRef: string;
  canonicalKey: string;
  description: string;
  specs: string;
  specsJson: Record<string, unknown>;
  gasketRfq?: GasketRfqSnapshot;
  quantity: number;
  unit: string;
  tiers: number[];
  allocations: Array<{ demandId: string; enquiryId: string; enquiryItemId: string; quantity: number; unit: string }>;
};

const supplierLineSpecification = (line: BatchLineDraft) => line.gasketRfq?.specification ?? line.specs;

export function buildRfqEmail(input: {
  roundKey: string;
  supplierName: string;
  correlationToken: string;
  lines: BatchLineDraft[];
  hasXlsx: boolean; publicDeliveryCity?: string|null;
  buyerRequirements?: readonly RfqRequirement[];
}): { subject: string; body: string; html: string } {
  const subject = `RFQ ${input.roundKey} — ${input.lines.length} line${input.lines.length === 1 ? "" : "s"} — [ARGUS-RFQ:${input.correlationToken}]`;
  const header = "Line | Reference | Product & specification | Qty | Unit | Quantity tiers requested";
  const requirementLines = rfqRequirementLines(input.buyerRequirements);
  const quoteBasis = input.buyerRequirements?.includes("exw") ? null : input.publicDeliveryCity ? `Delivery destination: ${input.publicDeliveryCity}. Please quote the delivered unit price and state express delivery lead time and cost separately.` : "Please quote supply-only and give the collection point. Leave delivery charges open until the destination is confirmed.";
  const offerFields = "For each line, please state the unit price and currency, available quantity, standard lead time, MOQ, pack size, offer validity, brand, any specification deviations, available certificates and warranty. If you cannot supply a line, please mark it declined.";
  const rows = input.lines.map(
    (line) =>
      `${line.lineNo} | ${line.lineRef} | ${line.description}${supplierLineSpecification(line) ? ` (${supplierLineSpecification(line)})` : ""} | ${line.quantity} | ${line.unit} | ${line.tiers.join(" / ")}`,
  );
  const body = [
    `Dear ${input.supplierName},`,
    "",
    `Please quote your best unit prices for the ${input.lines.length} line(s) below (RFQ ${input.roundKey}).`,
    ...(quoteBasis ? [quoteBasis] : []),
    ...requirementLines,
    "Aggregated quantities are indicative and non-binding. Final order quantities may be lower; please state unit prices for each quantity tier requested and your minimum order quantity.",
    "",
    header,
    ...rows,
    "",
    offerFields,
    input.hasXlsx
      ? "A spreadsheet with editable quotation columns is attached. You may reply with the completed spreadsheet or in the email body."
      : "You may reply in the email body or with a spreadsheet.",
    "",
    `Please reply to this email and keep [ARGUS-RFQ:${input.correlationToken}] in the subject and the line numbers/references unchanged.`,
    "",
    "Regards,",
    "Procurement",
  ].join("\n");
  const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<p>Dear ${escape(input.supplierName)},</p>
<p>Please quote your best unit prices for the ${input.lines.length} line(s) below (RFQ ${escape(input.roundKey)}). Aggregated quantities are indicative and non-binding. Final order quantities may be lower; please state unit prices for each quantity tier requested and your minimum order quantity.</p>
${quoteBasis ? `<p>${escape(quoteBasis)}</p>` : ""}
${requirementLines.map(line => `<p>${escape(line)}</p>`).join("\n")}
<table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Line</th><th>Reference</th><th>Product &amp; specification</th><th>Qty</th><th>Unit</th><th>Quantity tiers requested</th></tr></thead><tbody>
${input.lines.map((line) => `<tr><td>${line.lineNo}</td><td>${escape(line.lineRef)}</td><td>${escape(line.description)}${supplierLineSpecification(line) ? ` (${escape(supplierLineSpecification(line))})` : ""}</td><td>${line.quantity}</td><td>${escape(line.unit)}</td><td>${line.tiers.join(" / ")}</td></tr>`).join("\n")}
</tbody></table>
<p>${escape(offerFields)}</p>
<p>${input.hasXlsx ? "A spreadsheet with editable quotation columns is attached. You may reply with the completed spreadsheet or in the email body." : "You may reply in the email body or with a spreadsheet."}</p>
<p>Please reply to this email and keep [ARGUS-RFQ:${escape(input.correlationToken)}] in the subject and the line numbers/references unchanged.</p>
<p>Regards,<br/>Procurement</p>`;
  return { subject, body, html };
}

/** Deterministic XLSX: fixed workbook timestamps and fixed zip entry dates. */
export async function buildDeterministicRfqXlsx(input: {
  roundKey: string;
  lines: BatchLineDraft[];
}): Promise<Buffer> {
  const ExcelJS = await loadExcelJs();
  const workbook = new ExcelJS.Workbook();
  const fixedDate = new Date("2026-01-01T00:00:00.000Z");
  workbook.created = fixedDate;
  workbook.modified = fixedDate;
  workbook.creator = "Argus Procurement";
  workbook.lastModifiedBy = "Argus Procurement";
  const sheet = workbook.addWorksheet("RFQ");
  sheet.columns = [
    { header: "Line", key: "lineNo", width: 7 },
    { header: "Reference", key: "lineRef", width: 16 },
    { header: "Description", key: "description", width: 46 },
    { header: "Specification", key: "specs", width: 46 },
    { header: "Quantity", key: "quantity", width: 12 },
    { header: "Unit", key: "unit", width: 8 },
    { header: "Quantity tiers requested", key: "tiers", width: 20 },
    { header: "Unit Price", key: "unitPrice", width: 14 },
    { header: "Currency", key: "currency", width: 10 },
    { header: "Available Qty", key: "availableQty", width: 13 },
    { header: "MOQ", key: "moq", width: 10 },
    { header: "Pack Size", key: "packSize", width: 10 },
    { header: "Lead Time (days)", key: "leadTimeDays", width: 15 },
    { header: "Express Lead Time (days)", key: "expressLeadTimeDays", width: 18 },
    { header: "Express Cost per Shipment", key: "expressCost", width: 18 },
    { header: "Freight / Delivery Charge", key: "freight", width: 18 },
    { header: "Delivery Date", key: "deliveryDate", width: 14 },
    { header: "Offer Validity Date", key: "validityDate", width: 16 },
    { header: "Brand Offered", key: "brandOffered", width: 16 },
    { header: "Specification Compliance", key: "specCompliance", width: 18 },
    { header: "Certificates", key: "certificates", width: 18 },
    { header: "Warranty", key: "warranty", width: 14 },
    { header: "Declined / Unavailable", key: "declined", width: 16 },
    { header: "Notes", key: "notes", width: 30 },
  ];
  sheet.getRow(1).font = { bold: true };
  for (const line of input.lines) {
    sheet.addRow({
      lineNo: line.lineNo,
      lineRef: line.lineRef,
      description: line.description,
      specs: supplierLineSpecification(line),
      quantity: line.quantity,
      unit: line.unit,
      tiers: line.tiers.join(" / "),
      unitPrice: "",
      currency: "",
      availableQty: "",
      moq: "",
      packSize: "",
      leadTimeDays: "",
      expressLeadTimeDays: "",
      expressCost: "",
      freight: "",
      deliveryDate: "",
      validityDate: "",
      brandOffered: "",
      specCompliance: "",
      certificates: "",
      warranty: "",
      declined: "",
      notes: "",
    });
  }
  const instructions = workbook.addWorksheet("Instructions");
  instructions.getCell("A1").value = "Argus consolidated RFQ";
  instructions.getCell("A2").value = `RFQ reference: ${input.roundKey}`;
  instructions.getCell("A3").value = "Aggregated quantities are indicative and non-binding. Final order quantities may be lower.";
  instructions.getCell("A4").value = "Complete the editable quotation columns on the RFQ sheet. Keep Line and Reference unchanged. Mark Declined / Unavailable for lines you cannot supply. Keep the [ARGUS-RFQ:...] token in your reply subject.";
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  // Rewrite the zip with fixed entry timestamps so identical inputs produce
  // byte-identical attachments.
  const source = await JSZip.loadAsync(buffer);
  const target = new JSZip();
  const names = Object.keys(source.files).sort();
  for (const name of names) {
    const entry = source.files[name];
    if (entry.dir) {
      target.folder(name);
    } else {
      const content = await entry.async("nodebuffer");
      target.file(name, content, { date: fixedDate, binary: true });
    }
  }
  return target.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 }, platform: "UNIX" });
}

type SupplierBatchPlan = {
  supplierId: string;
  supplierName: string;
  supplierEmail: string;
  lines: BatchLineDraft[];
};

async function buildSupplierPlans(round: {
  id: string;
  organizationId: string;
  roundKey: string;
}, policy: SourcingPolicyRecord): Promise<{
  plans: SupplierBatchPlan[];
  groups: number;
  demandsConsidered: number;
  unresolved: number;
  excludedSuppliers: string[];
}> {
  const organizationId = round.organizationId;
  const demands = await db.sourcingDemand.findMany({
    where: {
      organizationId,
      toSource: { gt: 0 },
      status: { in: ["ESTIMATED", "RESERVED", "CONFIRMED", "UNRESOLVED"] },
    },
    orderBy: [{ canonicalKey: "asc" }, { id: "asc" }],
  });
  if (demands.length === 0) {
    return { plans: [], groups: 0, demandsConsidered: 0, unresolved: 0, excludedSuppliers: [] };
  }
  // Skip demands already allocated to an active company batch.
  const existingAllocations = await db.sourcingBatchLineAllocation.findMany({
    where: { organizationId, demandId: { in: demands.map((demand) => demand.id) } },
    include: { batchLine: { include: { batch: { select: { id: true, status: true, operationKey: true } } } } },
  });
  const allocatedDemandIds = new Set(
    existingAllocations
      .filter((row) => !["CANCELLED", "CLOSED"].includes(row.batchLine.batch.status))
      .map((row) => row.demandId),
  );
  const eligibleDemands = demands.filter((demand) => !allocatedDemandIds.has(demand.id));
  if (eligibleDemands.length === 0) {
    return { plans: [], groups: 0, demandsConsidered: 0, unresolved: 0, excludedSuppliers: [] };
  }

  const mergeInputs = eligibleDemands.map((demand) => {
    const spec = parseJson<ReturnType<typeof canonicalKeyForItem>["spec"]>(demand.normalizedSpecJson, {
      description: demand.description,
      category: null,
      brand: null,
      manufacturer: null,
      partNumber: null,
      sku: null,
      material: null,
      grade: null,
      size: null,
      dimensions: null,
      pressureRating: null,
      schedule: null,
      standard: null,
      certifications: [],
      unit: demand.unit,
      packSize: null,
      deliveryLocation: demand.deliveryLocation,
      deliveryDeadline: null,
      commercialContext: "currency:AED",
    });
    return {
      id: demand.id,
      enquiryId: demand.enquiryId,
      enquiryItemId: demand.enquiryItemId,
      description: demand.description,
      quantity: demand.toSource,
      unit: demand.unit,
      spec,
    };
  });
  const { byDemand, readyDemandIds, excludedSuppliers } = await loadRoundContacts(organizationId, mergeInputs, sourcingNow());
  // Only a ready, current DISCOVER row may contribute quantity. A held row does not
  // inherit another customer's proof merely because the descriptions are identical.
  const groups = mergeCompatibleDemandGroups(mergeInputs.filter(d => readyDemandIds.has(d.id)));
  const supplierLines = new Map<string, { supplier: { id: string; name: string; email: string }; lines: BatchLineDraft[] }>();
  const policyLimit = parseJson<{ maxContactsPerLine?: number }>(policy.escalationJson, {})?.maxContactsPerLine;
  let unresolved = 0;
  const hold = async (demandIds: string[], canonicalKey: string, reason: string) => {
    unresolved++;
    await db.sourcingDemand.updateMany({
      where: { organizationId, id: { in: demandIds }, status: { in: ["ESTIMATED", "RESERVED", "CONFIRMED", "UNRESOLVED"] } },
      data: { status: "UNRESOLVED", roundId: round.id },
    });
    await supervise({ organizationId, subjectType: "SourcingRound", subjectId: round.id,
      checkType: "demand.supplier_coverage", status: "WARN", inputs: { canonicalKey, demandIds }, output: { unresolved: true, reason } });
  };
  for (const group of mergeCompatibleDemandGroups(mergeInputs.filter(d => !readyDemandIds.has(d.id)))) {
    await hold(group.demands.map(d => d.id), group.canonicalKey, "Current demand is not ready for outreach or has no completed sourcing discovery.");
  }

  const selectedGroups: { group: typeof groups[number]; choices: RoundContact[] }[] = [];
  const bestByEmail = new Map<string, RoundContact>();
  for (const group of groups) {
    // Consolidation normalises punctuation, but mailbox evidence must not be borrowed
    // across different part numbers/specs. Hold ambiguous groups rather than relabelling.
    const identity = roundSourceIdentity(group.spec);
    const eligible = group.demands.every(d => roundSourceIdentity(d.spec) === identity)
      ? group.demands.flatMap(d => byDemand.get(d.id) ?? []) : [];
    const choices = shortlistOutreach(eligible, [], policyLimit);
    if (!choices.length) {
      await hold(group.demands.map(d => d.id), group.canonicalKey, "No current, evidence-backed supplier mailbox for the exact consolidated specification.");
      continue;
    }
    selectedGroups.push({ group, choices });
    for (const candidate of choices) {
      const previous = bestByEmail.get(candidate.email);
      if (!previous || compareOutreachCandidates(candidate, previous) < 0) bestByEmail.set(candidate.email, candidate);
    }
  }
  for (const { group, choices } of selectedGroups) {
    for (const candidate of choices) {
      // A single current address identifies a recipient; never merge on just domain or name.
      const canonical = bestByEmail.get(candidate.email)!;
      const entry = supplierLines.get(canonical.supplierId) ?? {
        supplier: { id: canonical.supplierId, name: canonical.name, email: candidate.email }, lines: [],
      };
      const specSummary = buildSpecSummary(group.spec);
      entry.lines.push({
        lineNo: entry.lines.length + 1, // renumbered deterministically below
        lineRef: lineRefFor(group.canonicalKey, canonical.supplierId),
        canonicalKey: group.canonicalKey,
        description: group.description.replace(/\s+/g, " ").trim(),
        specs: specSummary,
        specsJson: { ...group.spec, outreachProof: { supplierId: candidate.supplierId, email: candidate.email,
          enquiryItemId: candidate.proofItemId, evidenceIds: candidate.evidenceIds } },
        quantity: group.quantity,
        unit: group.unit,
        tiers: buildQuantityTiers(group.quantity, group.unit, group.demands.length),
        allocations: group.demands.map((demand) => ({
          demandId: demand.id,
          enquiryId: demand.enquiryId,
          enquiryItemId: demand.enquiryItemId,
          quantity: demand.quantity,
          unit: demand.unit,
        })),
      });
      supplierLines.set(canonical.supplierId, entry);
    }
  }

  const plans: SupplierBatchPlan[] = [];
  for (const supplierId of [...supplierLines.keys()].sort()) {
    const entry = supplierLines.get(supplierId)!;
    const sortedLines = entry.lines
      .sort((a, b) => a.canonicalKey.localeCompare(b.canonicalKey))
      .map((line, index) => ({ ...line, lineNo: index + 1 }));
    // Defensive: never exceed configured round limit by silently reducing
    // line content; the limit is reported by the caller when exceeded.
    plans.push({
      supplierId,
      supplierName: entry.supplier.name,
      supplierEmail: entry.supplier.email,
      lines: sortedLines,
    });
  }
  return { plans, groups: groups.length, demandsConsidered: eligibleDemands.length, unresolved, excludedSuppliers: [...excludedSuppliers] };
}

async function dispatchBatchMessages(batchId: string): Promise<void> {
  await sweepCompanyRfqDispatch({batchId,allowOutbound:true});
}

async function createBatchesForRound(
  round: { id: string; organizationId: string; roundKey: string; cutoffAt: Date },
  policy: SourcingPolicyRecord,
): Promise<{ batchesCreated: number; batchesDispatched: number; lines: number; messagesQueued: number; unresolved: number; excludedSuppliers: string[] }> {
  const organizationId = round.organizationId;
  const { plans, unresolved, excludedSuppliers } = await buildSupplierPlans(round, policy);
  let termsHeld = 0;
  let batchesCreated = 0;
  let messagesQueued = 0;
  let linesTotal = 0;
  const permission = outreachPermission(policy);
  if (!permission.allowed) {
    return { batchesCreated: 0, batchesDispatched: 0, lines: 0, messagesQueued: 0, unresolved, excludedSuppliers };
  }
  const forbiddenTokens = await collectCustomerTokens(organizationId);
  for (const plan of plans) {
    const operationKey = `company-rfq:${round.roundKey}:${plan.supplierId}`;
    const existingBatch = await db.sourcingBatch.findUnique({
      where:{organizationId_operationKey:{organizationId,operationKey}},
    });
    if (existingBatch) {
      // Existing attempts remain governed by their exact old operation. An
      // old DRAFT without a linked message is not evidence to regenerate mail.
      if (["DRAFT","QUEUED"].includes(existingBatch.status)) await dispatchBatchMessages(existingBatch.id);
      continue;
    }
    const batchId = randomUUID();
    const correlationToken = rfqToken(round.roundKey, organizationId, plan.supplierId);
    const primaryEnquiryId = plan.lines[0]?.allocations[0]?.enquiryId;
    if (!primaryEnquiryId) continue;
    const enquiryIds = [...new Set(plan.lines.flatMap(line => line.allocations.map(a => a.enquiryId)))];
    const buyerRequirements = await readCurrentRfqRequirements(db, organizationId, enquiryIds);
    // Don't silently apply one contributor's terms across a mixed basket.
    if (buyerRequirements === null) { termsHeld += plan.lines.length; continue; }
    const sourceGasketLines=plan.lines.map(line=>({lineNo:line.lineNo,enquiryItemIds:line.allocations.map(a=>a.enquiryItemId)}));
    const gasketRfq=await currentGasketRfqSnapshots(db,{organizationId,supplierId:plan.supplierId,
      recipient:plan.supplierEmail,lines:sourceGasketLines,now:sourcingNow()});
    if (gasketRfq===null) { termsHeld += plan.lines.length; continue; }
    const rfqLines=plan.lines.map(line=>({...line,gasketRfq:gasketRfq.find(snapshot=>snapshot.lineNo===line.lineNo)}));

    // Build all attachment bytes before touching demand or queue state. A
    // storage failure may leave an unreferenced object, never a stranded demand.
    let attachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
    let attachmentStorage: Array<{ filename: string; contentType: string; storagePath: string; sha256: string; sizeBytes: number }> = [];
    const useXlsx = plan.lines.length > policy.batchAttachmentThreshold;
    if (useXlsx) {
      const xlsx = await buildDeterministicRfqXlsx({ roundKey: round.roundKey, lines: rfqLines });
      const filename = `RFQ-${round.roundKey}-${plan.lines.length}-lines.xlsx`;
      const key = `organizations/${organizationId}/rfq/${batchId}/${filename}`;
      const stored = await saveBuffer(
        xlsx,
        key,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      attachments = [
        {
          filename,
          content: xlsx,
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
      ];
      attachmentStorage = [
        {
          filename,
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          storagePath: stored.storagePath,
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
        },
      ];
    }
    const oneEnquiry = plan.lines.every(l => l.allocations.every(a => a.enquiryId === primaryEnquiryId));
    const destinationSource = oneEnquiry ? await db.enquiry.findFirst({where:{organizationId,id:primaryEnquiryId}, select:{deliveryLocation:true,...rfqCustomerTermSourceSelect}}) : null;
    const { subject, body, html } = buildRfqEmail({
      publicDeliveryCity: destinationSource ? currentPublicRfqCity(destinationSource) : null,
      buyerRequirements,
      roundKey: round.roundKey,
      supplierName: plan.supplierName,
      correlationToken,
      lines: rfqLines,
      hasXlsx: useXlsx,
    });
    if (!gasketRfqPayloadMatches(body,html,"company",gasketRfq)) { termsHeld += plan.lines.length; continue; }
    // Confidentiality check before anything reaches the outbound ledger.
    const confidentiality = checkSupplierConfidentiality({
      subject,
      body: `${body}\n${html}`,
      forbiddenTokens,
    });
    await supervise({
      organizationId,
      subjectType: "SourcingBatch",
      subjectId: batchId,
      checkType: "outreach.customer_confidentiality",
      status: confidentiality.status,
      inputs: { supplierId: plan.supplierId, lineCount: plan.lines.length },
      output: { findings: confidentiality.findings },
      evidence: { providerIndependent: true },
      decision: confidentiality.status === "PASS" ? "ALLOW" : "BLOCK",
    });
    if (confidentiality.status !== "PASS") continue;
    const senderAddress = await mailboxSenderForRole("PROCUREMENT");
    const activated = await db.$transaction(async (tx) => {
      // The supplier/round operation is unique across overlapping workers.
      // No workbook, provider request or email action happens in this transaction.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"argus-company-rfq:" + organizationId + ":" + operationKey}))::text AS locked`;
      const racedBatch = await tx.sourcingBatch.findUnique({where:{organizationId_operationKey:{organizationId,operationKey}}});
      if (racedBatch) return {batchId:racedBatch.id,created:false};
      if (await tx.outboundMessage.findUnique({where:{organizationId_operationKey:{organizationId,operationKey}},select:{id:true}})) {
        // An older interrupted operation exists without its batch. Do not
        // repurpose or send it with a different document/allocation.
        return null;
      }
      const processing = await tx.sourcingRound.findFirst({where:{id:round.id,organizationId,status:"PROCESSING"},select:{id:true}});
      if (!processing) return null;
      const livePolicyRow = await tx.sourcingPolicy.findFirst();
      const livePolicy = livePolicyRow ? loadPolicy(livePolicyRow) : null;
      if (!livePolicy || livePolicy.version !== policy.version || !isCompanyRoundMode(livePolicy) || !outreachPermission(livePolicy).allowed) {
        return null;
      }
      if (!queuedRfqRequirementsMatch(body, html, await readCurrentRfqRequirements(tx, organizationId, enquiryIds)) ||
          (await currentGasketRfqSnapshots(tx,{organizationId,supplierId:plan.supplierId,recipient:plan.supplierEmail,
            lines:sourceGasketLines,now:sourcingNow(),frozen:gasketRfq}))===null) {
        termsHeld += plan.lines.length;
        return null;
      }
      const allocations = [...new Map(plan.lines.flatMap((line) => line.allocations).map((allocation) =>
        [allocation.demandId,allocation])).values()].sort((left,right)=>left.demandId.localeCompare(right.demandId));
      for (const allocation of allocations) {
        const updated = await tx.sourcingDemand.updateMany({
          where:{organizationId,id:allocation.demandId,enquiryId:allocation.enquiryId,enquiryItemId:allocation.enquiryItemId,
            unit:allocation.unit,toSource:allocation.quantity,OR:[
              {status:{in:["ESTIMATED","CONFIRMED","RESERVED","UNRESOLVED"]}},
              {status:"BATCHED",roundId:round.id},
            ],
          },
          data:{status:"BATCHED",roundId:round.id},
        });
        if (updated.count !== 1) throw new Error("Frozen RFQ demand changed before the batch could be activated.");
      }
      await tx.sourcingBatch.create({data:{
        id:batchId,organizationId,roundId:round.id,supplierId:plan.supplierId,supplierName:plan.supplierName,
        supplierEmail:plan.supplierEmail,correlationToken,status:"QUEUED",operationKey,lineCount:plan.lines.length,
      }});
      for (const line of plan.lines) {
        const batchLine = await tx.sourcingBatchLine.create({data:{
          organizationId,batchId,lineNo:line.lineNo,lineRef:line.lineRef,canonicalKey:line.canonicalKey,
          description:line.description,specsJson:stringifyJson({summary:line.specs,...line.specsJson}),
          quantity:line.quantity,unit:line.unit,requestedTiersJson:stringifyJson(line.tiers),status:"OPEN",
        }});
        await tx.sourcingBatchLineAllocation.createMany({data:line.allocations.map((allocation)=>({
          organizationId,batchLineId:batchLine.id,demandId:allocation.demandId,enquiryId:allocation.enquiryId,
          enquiryItemId:allocation.enquiryItemId,quantity:allocation.quantity,unit:allocation.unit,
        }))});
      }
      const enqueued = await enqueueUnattendedMessage({
        enquiryId: primaryEnquiryId,
        threadId: null,
        kind: "RFQ_INITIAL",
        round: 1,
        operationKey,
        recipient: plan.supplierEmail,
        subject,
        body,
        attachments,
        attachmentStorage,
        html,
        batchId,
        policyVersion: policy.version,
        decision: {
          companyRound: true,
          roundId: round.id,
          roundKey: round.roundKey,
          supplierId: plan.supplierId,
          lineCount: plan.lines.length,
          lines: plan.lines.map((line) => ({
            lineNo: line.lineNo,
            lineRef: line.lineRef,
            demandIds: line.allocations.map((allocation) => allocation.demandId),
          })),
          permission: "automatic_within_policy",
          policyVersion: policy.version,
          simulatedClock: sourcingNow().toISOString(),
          customerSafe: true,
          ...(gasketRfq.length?{gasketRfq,gasketRfqXlsx:attachmentStorage[0]?.sha256??null}:{}),
        },
        metadata: {
          batchId,
          roundId: round.id,
          roundKey: round.roundKey,
          supplierId: plan.supplierId,
          lineCount: plan.lines.length,
          attachmentStorage,
        },
      }, {client:tx,senderAddress});
      if (!enqueued.created || !enqueued.message || !enqueued.outboundId) throw new Error("Company RFQ could not be queued with its original batch.");
      return {batchId,created:true};
    }, {timeout:30_000});
    if (!activated) continue;
    if (activated.created) { batchesCreated += 1; messagesQueued += 1; linesTotal += plan.lines.length; }
    await dispatchBatchMessages(activated.batchId);
    const refreshed = await db.sourcingBatch.findUnique({ where: { id: activated.batchId } });
    await supervise({
      organizationId,
      subjectType: "SourcingBatch",
      subjectId: activated.batchId,
      checkType: "outreach.consolidated_batch",
      status: plan.lines.length > 0 ? "PASS" : "WARN",
      inputs: { supplierId: plan.supplierId, roundId: round.id },
      output: {
        lineCount: plan.lines.length,
        attachments: attachmentStorage.map((file) => ({ filename: file.filename, sha256: file.sha256, size: file.sizeBytes })),
        batchStatus: refreshed?.status ?? "QUEUED",
      },
      evidence: { operationKey, demandMappings: plan.lines.reduce((sum, line) => sum + line.allocations.length, 0) },
    });
  }
  const sentCount = await db.sourcingBatch.count({
    where: { organizationId, roundId: round.id, status: { in: ["SENT", "RESPONDING"] } },
  });
  return {
    batchesCreated,
    batchesDispatched: sentCount,
    lines: linesTotal,
    messagesQueued,
    unresolved: unresolved + termsHeld,
    excludedSuppliers,
  };
}

async function collectCustomerTokens(organizationId: string): Promise<string[]> {
  const enquiries = await db.enquiry.findMany({
    where: { organizationId },
    select: { publicRef: true, customerName: true, customerEmail: true, customerPhone: true },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  const tokens = new Set<string>();
  for (const enquiry of enquiries) {
    if (enquiry.publicRef) tokens.add(enquiry.publicRef);
    if (enquiry.customerEmail) tokens.add(enquiry.customerEmail);
    if (enquiry.customerPhone) tokens.add(enquiry.customerPhone);
    if (enquiry.customerName && enquiry.customerName.trim().length >= 4) tokens.add(enquiry.customerName);
  }
  return [...tokens].filter((token) => token.trim().length >= 4);
}

/** Every open batch has at most one outstanding amendment, across all round keys. */
async function queueLateAmendments(round: { id: string; organizationId: string; roundKey: string }, policy: SourcingPolicyRecord): Promise<number> {
  if (!outreachPermission(policy).allowed) return 0;
  const { organizationId } = round;
  const batches = await db.sourcingBatch.findMany({ where: { organizationId, status: { in: ["SENT", "RESPONDING"] } },
    select: { id: true, supplierEmail: true, correlationToken: true }, orderBy: { id: "asc" } });
  const senderAddress = await mailboxSenderForRole("PROCUREMENT");
  let queued = 0;
  for (const batch of batches) {
    const enqueued = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "SourcingBatch" WHERE id=${batch.id} AND "organizationId"=${organizationId} FOR UPDATE`;
      const history = await tx.sourcingMessage.findMany({ where: { organizationId, batchId: batch.id, kind: "RFQ_AMENDMENT" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      // Pending/failed/ambiguous attempts are reconciled by their original operation, never by sending a replacement.
      if (history.some(row => !["SENT", "CANCELLED"].includes(row.status))) return null;
      for (const sent of history.filter(row => row.status === "SENT")) {
        const accepted = parseJson<Record<string, unknown>>(sent.decisionJson, {});
        if (accepted.companyAmendmentApplied !== true && !(await applyAcceptedCompanyAmendment(tx, sent))) return null;
      }
      const lines = await currentCompanyAmendmentLines(organizationId, batch.id, undefined, tx);
      if (!lines.length) return null;
      const previous = history.at(-1);
      // A known-safe cancellation does not justify re-enqueueing identical content every tick.
      if (previous?.status === "CANCELLED" && JSON.stringify(parseJson<Record<string, unknown>>(previous.decisionJson, {}).companyAmendmentV1) === JSON.stringify(lines)) return null;
      const operationKey = `company-amendment:${batch.id}:after:${previous?.id ?? "initial"}`;
      const primary = lines[0].allocations[0].enquiryId;
      const supplier=await tx.sourcingBatch.findFirst({where:{organizationId,id:batch.id},select:{supplierId:true}});
      if(!supplier) return null;
      // The current quantity-only format has no technical payload. Keep
      // gasket amendments held rather than send a lossy reformulation.
      const gasketAmend=await currentGasketRfqSnapshots(tx,{organizationId,supplierId:supplier.supplierId,recipient:batch.supplierEmail,
        lines:lines.map(line=>({lineNo:line.lineNo,enquiryItemIds:line.allocations.map(a=>a.enquiryItemId)})),now:sourcingNow()});
      if(gasketAmend===null||gasketAmend.length) return null;
      const buyerRequirements = await readCurrentRfqRequirements(tx, organizationId, lines.flatMap(line => line.allocations.map(a => a.enquiryId)));
      if (buyerRequirements === null) return null;
      const result = await enqueueUnattendedMessage({
        enquiryId: primary, threadId: null, kind: "RFQ_AMENDMENT", round: 1, operationKey, recipient: batch.supplierEmail,
        subject: `Amended RFQ ${round.roundKey} - quantity update - [ARGUS-RFQ:${batch.correlationToken}]`,
        body: companyAmendmentBody(lines, buyerRequirements), batchId: batch.id, policyVersion: policy.version,
        decision: { companyRound: true, amendment: true, roundKey: round.roundKey, batchId: batch.id,
          companyAmendmentV1: lines, buyerRequirements, amendedAllocationIds: lines.flatMap(line => line.allocations.map(a => a.id)) },
        metadata: { batchId: batch.id, roundId: round.id, roundKey: round.roundKey },
      }, { client: tx, senderAddress });
      return result.created && result.message ? { primary, id: result.message.id } : null;
    }, { timeout: 30000 });
    if (!enqueued) continue;
    queued++;
    await dispatchPendingForEnquiry(enqueued.primary, { batchId: batch.id, exactRfqMessageIds: [enqueued.id], requireCompanyMode:true });
    // Also covers dispatch implementations without a synchronous accepted-effect hook;
    // interrupted workers and later retries reconcile from the durable receipt on the next round.
    await db.$transaction(tx => applyAcceptedCompanyAmendment(tx, { id: enqueued.id, organizationId, batchId: batch.id, kind: "RFQ_AMENDMENT" }));
  }
  return queued;
}

export type CompanyRoundResult = {
  roundId: string;
  roundKey: string;
  status: string;
  recovered: boolean;
  skipped?: boolean;
  demands: { created: number; updated: number; ready: number; confirmed: number; reserved: number };
  batches: { created: number; dispatched: number; lines: number; messagesQueued: number; unresolved: number; excludedSuppliers: string[] };
  amendments: number;
};

export async function processSourcingRound(roundId: string, policyOverride?: SourcingPolicyRecord): Promise<CompanyRoundResult | null> {
  const round = await db.sourcingRound.findUnique({ where: { id: roundId } });
  if (!round) return null;
  if (["DISPATCHED", "CLOSED", "FAILED"].includes(round.status)) {
    return {
      roundId: round.id,
      roundKey: round.roundKey,
      status: round.status,
      recovered: round.recovered,
      skipped: true,
      demands: { created: 0, updated: 0, ready: 0, confirmed: 0, reserved: 0 },
      batches: { created: 0, dispatched: 0, lines: 0, messagesQueued: 0, unresolved: 0, excludedSuppliers: [] },
      amendments: 0,
    };
  }
  const claimed = await claimRound(round.id);
  if (!claimed) {
    await supervise({
      organizationId: round.organizationId,
      subjectType: "SourcingRound",
      subjectId: round.id,
      checkType: "round.concurrent_claim",
      status: "PASS",
      inputs: { roundKey: round.roundKey },
      output: { claimed: false, reason: "Another worker holds the round lease or it is already processed." },
    });
    return null;
  }
  const policy = policyOverride ?? (await getSourcingPolicy());
  if (!policy) {
    await completeRound(round.id, "FAILED", { reason: "No sourcing policy." });
    return null;
  }
  try {
    const demandStats = await upsertDemandsForRound({
      id: round.id,
      organizationId: round.organizationId,
      cutoffAt: round.cutoffAt,
    });
    const batchStats = await createBatchesForRound(
      { id: round.id, organizationId: round.organizationId, roundKey: round.roundKey, cutoffAt: round.cutoffAt },
      policy,
    );
    const amendments = await queueLateAmendments(
      { id: round.id, organizationId: round.organizationId, roundKey: round.roundKey },
      policy,
    );
    const stats = { demands: demandStats, batches: batchStats, amendments };
    await completeRound(round.id, batchStats.batchesDispatched > 0 || batchStats.messagesQueued > 0 ? "DISPATCHED" : "CLOSED", stats);
    await supervise({
      organizationId: round.organizationId,
      subjectType: "SourcingRound",
      subjectId: round.id,
      checkType: "round.completed",
      status: "PASS",
      inputs: { roundKey: round.roundKey, recovered: round.recovered, cutoffAt: round.cutoffAt.toISOString() },
      output: stats,
      decision: batchStats.batchesDispatched > 0 ? "DISPATCHED" : "NO_ELIGIBLE_DEMAND",
    });
    return {
      roundId: round.id,
      roundKey: round.roundKey,
      status: batchStats.batchesDispatched > 0 || batchStats.messagesQueued > 0 ? "DISPATCHED" : "CLOSED",
      recovered: round.recovered,
      demands: demandStats,
      batches: {
        created: batchStats.batchesCreated,
        dispatched: batchStats.batchesDispatched,
        lines: batchStats.lines,
        messagesQueued: batchStats.messagesQueued,
        unresolved: batchStats.unresolved,
        excludedSuppliers: batchStats.excludedSuppliers,
      },
      amendments,
    };
  } catch (error) {
    await completeRound(round.id, "FAILED", {
      error: error instanceof Error ? error.message.slice(0, 400) : "Unknown round error",
    });
    await supervise({
      organizationId: round.organizationId,
      subjectType: "SourcingRound",
      subjectId: round.id,
      checkType: "round.failure",
      status: "FAIL",
      inputs: { roundKey: round.roundKey },
      output: { error: error instanceof Error ? error.message.slice(0, 400) : "Unknown round error" },
      decision: "ESCALATE",
    });
    throw error;
  }
}

export async function createUrgentRoundIfNeeded(policy: SourcingPolicyRecord, now = sourcingNow()): Promise<{ id: string; roundKey: string } | null> {
  const organizationId = await requireTenantId();
  const urgentDemand = await db.sourcingDemand.findFirst({
    where: {
      organizationId,
      urgency: "URGENT",
      toSource: { gt: 0 },
      status: { in: ["ESTIMATED", "RESERVED", "CONFIRMED", "UNRESOLVED"] },
    },
    select: { id: true },
  });
  if (!urgentDemand) return null;
  const timeZone = policy.businessTimezone || "Asia/Dubai";
  const parts = zonedParts(now, timeZone);
  const date = localDateString(parts);
  const hour = String(parts.hour).padStart(2, "0");
  const roundKey = `URGENT:${date}T${hour}:00`;
  const existing = await db.sourcingRound.findUnique({
    where: { organizationId_roundKey: { organizationId, roundKey } },
  });
  if (existing) return null;
  try {
    const round = await db.sourcingRound.create({
      data: {
        organizationId,
        roundKey,
        scheduledFor: now,
        cutoffAt: now,
        timezone: timeZone,
        status: "OPEN",
        recovered: false,
      },
    });
    return { id: round.id, roundKey: round.roundKey };
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") return null;
    throw error;
  }
}

export async function runCompanySourcingTick(options: { discoverLimit?: number } = {}): Promise<{
  mode: "COMPANY_ROUNDS";
  discovery: { enquiries: number; lines: number };
  roundsCreated: number;
  recoveredRounds: number;
  roundsProcessed: number;
  results: CompanyRoundResult[];
  urgentRound: string | null;
  dispatchSweep?: CompanyDispatchSweep;
}> {
  const policyRow = await db.sourcingPolicy.findFirst();
  if (!policyRow) {
    return {
      mode: "COMPANY_ROUNDS",
      discovery: { enquiries: 0, lines: 0 },
      roundsCreated: 0,
      recoveredRounds: 0,
      roundsProcessed: 0,
      results: [],
      urgentRound: null,
    };
  }
  const policy = loadPolicy(policyRow);
  const allowOutbound = isCompanyRoundMode(policy) && outreachPermission(policy).allowed;
  const dispatchSweep = await sweepCompanyRfqDispatch({allowOutbound});
  if (policy.pausedAt || !isCompanyRoundMode(policy)) return {
    mode:"COMPANY_ROUNDS", discovery:{enquiries:0,lines:0}, roundsCreated:0, recoveredRounds:0,
    roundsProcessed:0, results:[], urgentRound:null, dispatchSweep,
  };
  const now = sourcingNow();
  const discovery = await discoverActiveEnquiries(policy, options.discoverLimit ?? 250);
  const due = await ensureDueRounds(policy, now);
  const urgent = await createUrgentRoundIfNeeded(policy, now);
  const rounds = await db.sourcingRound.findMany({
    where: {
      status: { in: ["OPEN", "PROCESSING"] },
      scheduledFor: { lte: now },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }, { status: "OPEN" }],
    },
    orderBy: { scheduledFor: "asc" },
    take: 20,
  });
  const results: CompanyRoundResult[] = [];
  for (const round of rounds) {
    try {
      const result = await processSourcingRound(round.id, policy);
      if (result) results.push(result);
    } catch {
      // Failure is recorded by processSourcingRound; keep processing other rounds.
    }
  }
  return {
    mode: "COMPANY_ROUNDS",
    discovery,
    roundsCreated: due.created + (urgent ? 1 : 0),
    recoveredRounds: due.recovered,
    roundsProcessed: results.length,
    results,
    urgentRound: urgent?.roundKey ?? null,
    dispatchSweep,
  };
}

/**
 * Circuit breaker for per-enquiry orchestration: in COMPANY_ROUNDS mode the
 * enquiry loop may run discovery, but it must never freeze or dispatch a
 * per-enquiry RFQ.
 */
export { isCompanyRoundMode };
