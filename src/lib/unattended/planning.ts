import { rfqLineDescription } from "./rfqSpecs";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";
import { db, rawDb } from "../db";
import { requireTenantId } from "../tenant";
import { refreshSalesOrderStatus } from "../orders/state";
import { writeAudit } from "../audit";
import { parseJson, stringifyJson } from "../json";
import { sourcingNow } from "./clock";
import { deliverThroughTransport, type TransportAttachment } from "./transport";
import { mailboxAddressForRole, mailboxRoleForOutboundKind, mailboxSenderForRole } from "../email/mailboxes";
import {
  outreachPermission,
  followUpPermission,
  negotiationPermission,
  customerQuotingPermission,
  purchasingPermission,
  isOwnerApprovalWorkflow,
  type PermissionDecision,
  type SourcingPolicyRecord,
} from "./policy";
import { readBuffer } from "../storage";
import {
  assertCommercialSendAllowed,
  quotationContentHash,
  purchaseOrderContentHash,
  invoiceContentHash,
} from "../commercial/approvalBinding";
import { buildQuotationPdfBuffer, buildPurchaseOrderPdfBuffer, buildInvoicePdfBuffer, storeDeterministicPdf, bufferHash } from "../pdf/documents";
import { recordPurchasePriceHistory } from "./priceMemory";
import { supervise } from "../supervisor";

export type PlanSupplierEntry = {
  supplierId: string;
  supplierName: string;
  supplierEmail: string;
  vendorType: string;
  sources: string[];
  lines: Array<{ enquiryItemId: string; lineNo: number }>;
};

export type PlanLineEntry = {
  enquiryItemId: string;
  lineNo: number;
  description: string;
  quantity: number;
  unit: string;
  toSource: number;
  fromStock: number;
  supplierIds: string[];
};

export type PlanPayload = {
  version: number;
  policyVersion: number;
  createdAt: string;
  freezeAt: string | null;
  suppliers: PlanSupplierEntry[];
  lines: PlanLineEntry[];
  uncovered: Array<{ enquiryItemId: string | null; lineNo: number | null; description?: string; reason: string }>;
  capBound: boolean;
  unprocessed: Array<{ enquiryItemId: string; lineNo: number; reason: string }>;
  duplicateContactGroups: Array<{ email: string; supplierIds: string[]; winnerId: string }>;
};

function loadPolicy(row: NonNullable<Awaited<ReturnType<typeof db.sourcingPolicy.findFirst>>>): SourcingPolicyRecord {
  return {
    ...row,
    maxOrderValueAed: row.maxOrderValueAed == null ? null : Number(row.maxOrderValueAed),
    maxEnquiryExposureAed: row.maxEnquiryExposureAed == null ? null : Number(row.maxEnquiryExposureAed),
  } as unknown as SourcingPolicyRecord;
}

export async function buildPlanPayload(enquiryId: string): Promise<PlanPayload> {
  const policyRow = await db.sourcingPolicy.findFirst();
  if (!policyRow) throw new Error("Sourcing policy not found.");
  const policy = loadPolicy(policyRow);
  const now = sourcingNow();
  const enquiry = await db.enquiry.findUnique({
    where: { id: enquiryId },
    include: {
      items: { where: { retiredAt: null }, orderBy: [{ lineNo: "asc" }, { id: "asc" }] },
    },
  });
  if (!enquiry) throw new Error("Enquiry not found.");
  const discoveryRows = await db.sourcingDiscoveryLine.findMany({ where: { enquiryId } });
  const discoveryByItem = new Map(discoveryRows.map((row) => [row.enquiryItemId, row]));
  const suppliers = new Map<string, PlanSupplierEntry>();
  const lines: PlanLineEntry[] = [];
  const uncovered: PlanPayload["uncovered"] = [];
  const unprocessed: PlanPayload["unprocessed"] = [];
  const contactEmailToSuppliers = new Map<string, string[]>();

  const activeCount = enquiry.items.length;
  const cap = Math.max(1, Math.min(50, policy.maxItemsPerEnquiry));
  if (activeCount > cap) {
    for (const item of enquiry.items.slice(cap)) {
      unprocessed.push({
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        reason: `Organization hard cap of ${cap} lines per enquiry reached.`,
      });
      uncovered.push({
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        description: item.description,
        reason: `Unprocessed: organization hard cap of ${cap} lines per enquiry reached.`,
      });
    }
  }

  for (const item of enquiry.items.slice(0, cap)) {
    const discovery = discoveryByItem.get(item.id);
    const result = discovery ? parseJson<Record<string, unknown>>(discovery.resultJson, {}) : {};
    const action = String(result.action ?? "");
    if (action === "NONE") {
      lines.push({
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        description: item.description,
        quantity: item.quantity ?? 0,
        unit: item.unit ?? "pcs",
        toSource: 0,
        fromStock: Number(result.stockQty ?? item.quantityFromStock ?? 0),
        supplierIds: [],
      });
      continue;
    }
    if (action !== "DISCOVER") {
      uncovered.push({
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        description: item.description,
        reason: String(result.reason ?? "No qualified supplier evidence."),
      });
      continue;
    }
    const qualified = Array.isArray(result.qualified) ? (result.qualified as Array<Record<string, unknown>>) : [];
    const emailGroups = new Map<string, Array<Record<string, unknown>>>();
    for (const candidate of qualified) {
      const email = String(candidate.supplierEmail ?? "").toLowerCase();
      if (!email) continue;
      const list = emailGroups.get(email) ?? [];
      list.push(candidate);
      emailGroups.set(email, list);
    }
    const chosen: Array<Record<string, unknown>> = [];
    const seenSupplierIds = new Set<string>();
    const duplicateGroups: Array<{ email: string; supplierIds: string[]; winnerId: string }> = [];
    for (const [email, candidates] of emailGroups) {
      candidates.sort(
        (a, b) =>
          Number(b.vendorType === "APPROVED") - Number(a.vendorType === "APPROVED") ||
          Number(b.score ?? 0) - Number(a.score ?? 0) ||
          String(a.supplierId).localeCompare(String(b.supplierId)),
      );
      const winner = candidates[0];
      if (!seenSupplierIds.has(String(winner.supplierId))) {
        seenSupplierIds.add(String(winner.supplierId));
        chosen.push(winner);
      }
      if (candidates.length > 1) {
        duplicateGroups.push({
          email,
          supplierIds: candidates.map((candidate) => String(candidate.supplierId)),
          winnerId: String(winner.supplierId),
        });
      }
      contactEmailToSuppliers.set(email, candidates.map((candidate) => String(candidate.supplierId)));
    }
    if (chosen.length === 0) {
      uncovered.push({
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        description: item.description,
        reason: "No qualified supplier evidence. Discovery does not establish a qualified supplier for this line.",
      });
      continue;
    }
    const toSource = Math.max(0, Number(result.toSource ?? item.quantity ?? 0));
    const fromStock = Math.max(0, Number(result.stockQty ?? item.quantityFromStock ?? 0));
    lines.push({
      enquiryItemId: item.id,
      lineNo: item.lineNo,
      description: rfqLineDescription(item),
      quantity: item.quantity ?? toSource + fromStock,
      unit: item.unit ?? "pcs",
      toSource,
      fromStock,
      supplierIds: chosen.map((candidate) => String(candidate.supplierId)),
    });
    for (const candidate of chosen) {
      const supplierId = String(candidate.supplierId);
      const existing = suppliers.get(supplierId);
      if (existing) {
        existing.lines.push({ enquiryItemId: item.id, lineNo: item.lineNo });
        existing.sources = [...new Set([...existing.sources, ...((candidate.sources as string[]) ?? [])])];
      } else {
        suppliers.set(supplierId, {
          supplierId,
          supplierName: String(candidate.supplierName ?? ""),
          supplierEmail: String(candidate.supplierEmail ?? ""),
          vendorType: String(candidate.vendorType ?? "PROSPECT"),
          sources: ((candidate.sources as string[]) ?? []).map(String),
          lines: [{ enquiryItemId: item.id, lineNo: item.lineNo }],
        });
      }
    }
  }

  // Durable duplicate-contact summary (one group per email). The winner is the
  // supplier that received lines; alias evidence rows remain excluded.
  const duplicateContactGroups: PlanPayload["duplicateContactGroups"] = [];
  for (const [email, supplierIds] of contactEmailToSuppliers) {
    if (supplierIds.length > 1) {
      const winner = [...suppliers.values()].find((supplier) => supplierIds.includes(supplier.supplierId));
      if (winner) duplicateContactGroups.push({ email, supplierIds, winnerId: winner.supplierId });
    }
  }

  const versionRow = await db.sourcingOutreachPlan.findFirst({
    where: { enquiryId },
    orderBy: { version: "desc" },
    select: { version: true },
  });
  const version = (versionRow?.version ?? 0) + 1;
  return {
    version,
    policyVersion: policy.version,
    createdAt: now.toISOString(),
    freezeAt: new Date(now.getTime() + policy.planningDeadlineHours * 60 * 60 * 1000).toISOString(),
    suppliers: [...suppliers.values()].sort((a, b) => a.supplierId.localeCompare(b.supplierId)),
    lines,
    uncovered,
    capBound: unprocessed.length > 0,
    unprocessed,
    duplicateContactGroups,
  };
}

function planHash(payload: PlanPayload): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function threadTokenFor(enquiryId: string, supplierId: string, version: number): string {
  return createHash("sha256").update(`thread:${enquiryId}:${supplierId}:${version}`).digest("hex").slice(0, 24);
}

function correlationTokenFor(enquiryId: string, supplierId: string): string {
  return createHash("sha256").update(`corr:${enquiryId}:${supplierId}`).digest("hex").slice(0, 32);
}

export async function createOrUpdateCollectionPlan(enquiryId: string): Promise<{
  plan: Awaited<ReturnType<typeof db.sourcingOutreachPlan.create>>;
  payload: PlanPayload;
}> {
  const payload = await buildPlanPayload(enquiryId);
  const existing = await db.sourcingOutreachPlan.findFirst({
    where: { enquiryId, status: "COLLECTING" },
    orderBy: { version: "desc" },
  });
  if (existing) {
    // While collecting, keep the row's version and timestamps stable so the
    // hash changes only when the plan itself changes.
    payload.version = existing.version;
    payload.createdAt = existing.createdAt.toISOString();
    payload.freezeAt = existing.freezeAt?.toISOString() ?? payload.freezeAt;
  }
  const hash = planHash(payload);
  if (existing) {
    if (existing.hash === hash) {
      return { plan: existing, payload: parseJson<PlanPayload>(existing.planJson, payload) };
    }
    // Reuse version while collecting only if freezeAt has not passed; otherwise
    // supersede and start a new version.
    const now = sourcingNow();
    if (existing.freezeAt && existing.freezeAt.getTime() > now.getTime()) {
      const updated = await db.sourcingOutreachPlan.update({
        where: { id: existing.id },
        data: {
          hash,
          policyVersion: payload.policyVersion,
          lineCount: payload.lines.filter((line) => line.toSource > 0).length,
          supplierCount: payload.suppliers.length,
          planJson: stringifyJson(payload),
          freezeAt: existing.freezeAt,
        },
      });
      return { plan: updated, payload };
    }
    await db.sourcingOutreachPlan.update({
      where: { id: existing.id },
      data: { status: "SUPERSEDED" },
    });
    payload.version = existing.version + 1;
    payload.createdAt = sourcingNow().toISOString();
  }
  const freezeAt = new Date(sourcingNow().getTime() + (await policyHours()) * 60 * 60 * 1000);
  payload.freezeAt = freezeAt.toISOString();
  const plan = await db.sourcingOutreachPlan.create({
    data: {
      enquiryId,
      version: payload.version,
      status: "COLLECTING",
      policyVersion: payload.policyVersion,
      freezeAt,
      lineCount: payload.lines.filter((line) => line.toSource > 0).length,
      supplierCount: payload.suppliers.length,
      planJson: stringifyJson(payload),
      hash: planHash(payload),
    },
  });
  await db.sourcingEvent.create({
    data: {
      enquiryId,
      type: "plan.collecting",
      payloadJson: stringifyJson({
        planId: plan.id,
        version: plan.version,
        lineCount: plan.lineCount,
        supplierCount: plan.supplierCount,
        freezeAt: freezeAt.toISOString(),
      }),
    },
  });
  return { plan, payload };
}

async function policyHours(): Promise<number> {
  const policy = await db.sourcingPolicy.findFirst({ select: { planningDeadlineHours: true } });
  return policy?.planningDeadlineHours ?? 24;
}

function buildRfqBody(input: {
  supplierName: string;
  enquiryPublicRef: string;
  deliveryLocation: string | null;
  deliveryDate: Date | null;
  lines: Array<{ lineNo: number; description: string; quantity: number; unit: string }>;
  correlationToken: string;
  amendment: boolean;
  removedLineNos?: number[];
  round?: number;
}): { subject: string; body: string } {
  const deliveryDateText = input.deliveryDate ? input.deliveryDate.toISOString().slice(0, 10) : "as stated";
  const dateLabel = input.deliveryDate
    ? input.deliveryDate.toLocaleDateString("en-GB", { weekday: "long", day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" })
    : "the required date";
  const subjectPrefix = input.amendment ? "Amended RFQ" : "RFQ";
  const subject = `${subjectPrefix} ${input.enquiryPublicRef} — ${input.lines.length} line${input.lines.length === 1 ? "" : "s"} — delivery ${deliveryLocationShort(input.deliveryLocation)} — [ARGUS-RFQ:${input.correlationToken}]`;
  const rows = input.lines
    .map((line) => `Line ${line.lineNo} | ${line.description} | Qty ${line.quantity} ${line.unit}`)
    .join("\n");
  const removed = (input.removedLineNos ?? []).length > 0
    ? `\nRemoved lines (no longer required): ${(input.removedLineNos ?? []).join(", ")}\n`
    : "";
  const body = [
    `Dear ${input.supplierName},`,
    "",
    input.amendment
      ? `Please quote the additional/updated line(s) below as an amendment to RFQ ${input.enquiryPublicRef}. Please keep the line numbers exactly as shown.`
      : `Please quote your best delivered price for the lines below (RFQ ${input.enquiryPublicRef}).`,
    "",
    `Delivery location: ${input.deliveryLocation ?? "as stated"} (${input.enquiryPublicRef})`,
    `Required delivery: ${dateLabel} (${deliveryDateText})`,
    `Currency: AED`,
    "",
    rows,
    removed,
    "For each line please state: unit price (AED, delivered), quantity available, standard lead time, express delivery option and cost per shipment, offer validity date, MOQ and pack size, and any specification deviation. If you cannot supply a line, please mark it declined.",
    "",
    `Please reply to this email and keep the reference [ARGUS-RFQ:${input.correlationToken}] in the subject.`,
    "",
    "Regards,",
    "Procurement",
  ].join("\n");
  return { subject, body };
}

function deliveryLocationShort(location: string | null): string {
  if (!location) return "as stated";
  const cleaned = location.replace(/\s+/g, " ").trim();
  return cleaned.length > 40 ? cleaned.slice(0, 37) + "..." : cleaned;
}

export async function enqueueUnattendedMessage(input: {
  enquiryId: string;
  threadId: string | null;
  kind: "RFQ_INITIAL" | "RFQ_AMENDMENT" | "CLARIFICATION" | "REMINDER" | "NEGOTIATION" | "CUSTOMER_QUOTE" | "CUSTOMER_PO" | "CUSTOMER_INVOICE";
  round: number;
  operationKey: string;
  recipient: string;
  subject: string;
  body: string;
  attachments?: TransportAttachment[];
  attachmentStorage?: Array<{ filename: string; contentType: string; storagePath: string; sha256: string; sizeBytes: number }>;
  html?: string | null;
  batchId?: string | null;
  policyVersion: number | null;
  decision: Record<string, unknown>;
  relatedType?: string | null;
  relatedId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<{ message: Awaited<ReturnType<typeof db.sourcingMessage.findUnique>>; created: boolean; outboundId: string | null }> {
  const organizationId = await requireTenantId();
  const existing = await db.sourcingMessage.findUnique({
    where: { organizationId_operationKey: { organizationId, operationKey: input.operationKey } },
  });
  if (existing) {
    return {
      message: existing,
      created: false,
      outboundId: existing.outboundMessageId,
    };
  }

  // Bind this message to its mailbox role before the durable ledger row is
  // written. In split mode a disconnected role still records the intended
  // mailbox so the dispatch blocks with a clear reason and never uses the other.
  const mailboxRole = mailboxRoleForOutboundKind(input.kind);
  const senderAddress = await mailboxSenderForRole(mailboxRole);

  // Durable ledger row first: PENDING. The unique (organizationId, operationKey)
  // constraint prevents duplicate enqueue on retries.
  const outboundId = randomUUID();
  await rawDb.$executeRaw`
    INSERT INTO "OutboundMessage"
      ("id", "organizationId", "operationKey", "kind", "channel", "recipient", "subject", "body",
       "status", "attempts", "maxAttempts", "metadataJson", "relatedType", "relatedId", "createdAt", "updatedAt")
    VALUES
      (${outboundId}, ${organizationId}, ${input.operationKey}, ${outboundKind(input.kind)}, 'EMAIL',
       ${input.recipient}, ${input.subject}, ${input.body}, 'PENDING', 0, 4,
       ${stringifyJson({
         ...(input.metadata ?? {}),
         enquiryId: input.enquiryId,
         threadId: input.threadId,
         batchId: input.batchId ?? null,
         sourcingKind: input.kind,
         mailboxRole,
         senderAddress,
         attachmentStorage: input.attachmentStorage ?? [],
         html: input.html ?? null,
         attachments: (input.attachments ?? []).map((file) => ({
           filename: file.filename,
           contentType: file.contentType,
           size: file.content.length,
         })),
       })},
       ${input.relatedType ?? "Enquiry"}, ${input.relatedId ?? input.enquiryId}, now(), now())
    ON CONFLICT ("organizationId", "operationKey") DO NOTHING
  `;
  const outboundRows = await rawDb.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "OutboundMessage"
     WHERE "organizationId" = ${organizationId} AND "operationKey" = ${input.operationKey}
     LIMIT 1
  `;
  const resolvedOutboundId = outboundRows[0]?.id ?? outboundId;
  let message;
  try {
    message = await db.sourcingMessage.create({
      data: {
        enquiryId: input.enquiryId,
        threadId: input.threadId,
        kind: input.kind,
        round: input.round,
        operationKey: input.operationKey,
        status: "QUEUED",
        recipient: input.recipient,
        subject: input.subject,
        body: input.body,
        attachmentsJson: stringifyJson(
          (input.attachments ?? []).map((file) => ({
            filename: file.filename,
            contentType: file.contentType,
            size: file.content.length,
          })),
        ),
        attachmentStorageJson: stringifyJson(input.attachmentStorage ?? []),
        batchId: input.batchId ?? null,
        outboundMessageId: resolvedOutboundId,
        policyVersion: input.policyVersion,
        mailboxRole,
        senderAddress,
        decisionJson: stringifyJson({ ...input.decision, mailboxRole, ...(input.html ? { html: input.html } : {}) }),
      },
    });
  } catch (error) {
    // Concurrent enqueue with the same operation key: return the winner.
    const raced = await db.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId, operationKey: input.operationKey } },
    });
    if (raced) return { message: raced, created: false, outboundId: raced.outboundMessageId };
    throw error;
  }
  return { message, created: true, outboundId: resolvedOutboundId };
}

function outboundKind(kind: string): string {
  if (kind === "CUSTOMER_QUOTE") return "CUSTOMER_QUOTATION";
  if (kind === "CUSTOMER_PO") return "PURCHASE_ORDER";
  if (kind === "CUSTOMER_INVOICE") return "CUSTOMER_INVOICE";
  if (kind === "NEGOTIATION" || kind === "CLARIFICATION" || kind === "RFQ_AMENDMENT") return "SUPPLIER_RFQ";
  if (kind === "REMINDER") return "SUPPLIER_REMINDER";
  return "SUPPLIER_RFQ";
}

/**
 * Freeze the outreach plan and enqueue the initial RFQ per supplier. One email
 * per participating supplier covers the whole grouped snapshot, never one
 * email per line. Safe to call repeatedly; duplicate operation keys are ignored.
 */
export function awaitingEligibleSuppliers(sourcingLineCount: number, unprocessedCount: number, eligibleSupplierCount: number): boolean {
  return eligibleSupplierCount === 0 && (sourcingLineCount > 0 || unprocessedCount > 0);
}

export async function freezeOutreachPlan(enquiryId: string): Promise<{
  planId: string;
  version: number;
  createdMessages: number;
  supplierThreads: Array<{ threadId: string; supplierId: string; lineCount: number }>;
}> {
  const { plan } = await createOrUpdateCollectionPlan(enquiryId);
  const payload = parseJson<PlanPayload>(plan.planJson, {
    version: plan.version,
    policyVersion: plan.policyVersion,
    createdAt: new Date().toISOString(),
    freezeAt: plan.freezeAt?.toISOString() ?? null,
    suppliers: [],
    lines: [],
    uncovered: [],
    capBound: false,
    unprocessed: [],
    duplicateContactGroups: [],
  });
  const now = sourcingNow();
  if (plan.status === "COLLECTING") {
    await db.sourcingOutreachPlan.update({
      where: { id: plan.id },
      data: { status: "FROZEN", frozenAt: now },
    });
    await db.sourcingEvent.create({
      data: {
        enquiryId,
        type: "plan.frozen",
        payloadJson: stringifyJson({ planId: plan.id, version: plan.version, suppliers: payload.suppliers.length, lines: payload.lines.length }),
      },
    });
  } else if (plan.status !== "FROZEN") {
    throw new Error(`Outreach plan is ${plan.status} and cannot be frozen.`);
  }
  const enquiry = await db.enquiry.findUniqueOrThrow({
    where: { id: enquiryId },
    select: { publicRef: true, deliveryLocation: true, deliveryDate: true },
  });
  const policy = await db.sourcingPolicy.findFirst();

  let createdMessages = 0;
  const supplierThreads: Array<{ threadId: string; supplierId: string; lineCount: number }> = [];
  for (const supplier of payload.suppliers) {
    if (supplier.lines.length === 0) continue;
    const supplierRow = await db.supplier.findUnique({
      where: { id: supplier.supplierId },
      select: { id: true, name: true, email: true, status: true, doNotContact: true, bouncedAt: true },
    });
    if (!supplierRow) continue;
    const lineItems = supplier.lines
      .map((line) => payload.lines.find((entry) => entry.enquiryItemId === line.enquiryItemId))
      .filter((line): line is PlanLineEntry => Boolean(line && line.toSource > 0));
    if (lineItems.length === 0) continue;

    let thread = await db.supplierThread.findUnique({
      where: { organizationId_enquiryId_supplierId: { organizationId: await requireTenantId(), enquiryId, supplierId: supplier.supplierId } },
    });
    if (!thread) {
      thread = await db.supplierThread.create({
        data: {
          enquiryId,
          supplierId: supplier.supplierId,
          supplierEmail: supplier.supplierEmail.toLowerCase(),
          status: "OPEN",
          token: threadTokenFor(enquiryId, supplier.supplierId, payload.version),
          correlationToken: correlationTokenFor(enquiryId, supplier.supplierId),
        },
      });
    }
    supplierThreads.push({ threadId: thread.id, supplierId: supplier.supplierId, lineCount: lineItems.length });

    const activeLines = await db.supplierThreadLine.findMany({ where: { threadId: thread.id } });
    const existingKeys = new Set(activeLines.map((line) => line.enquiryItemId));
    for (const line of lineItems) {
      if (existingKeys.has(line.enquiryItemId)) continue;
      await db.supplierThreadLine.upsert({
        where: { threadId_enquiryItemId: { threadId: thread.id, enquiryItemId: line.enquiryItemId } },
        update: { state: "ACTIVE", requestedQty: line.toSource, lineNo: line.lineNo },
        create: {
          threadId: thread.id,
          enquiryItemId: line.enquiryItemId,
          lineNo: line.lineNo,
          requestedQty: line.toSource,
          unit: line.unit,
          state: "ACTIVE",
        },
      });
    }

    const operationKey = `rfq-initial:${plan.id}:${supplier.supplierId}`;
    const existingMessage = await db.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId: await requireTenantId(), operationKey } },
    });
    if (existingMessage) continue;

    const { subject, body } = buildRfqBody({
      supplierName: supplier.supplierName || supplierRow.name,
      enquiryPublicRef: enquiry.publicRef,
      deliveryLocation: enquiry.deliveryLocation,
      deliveryDate: enquiry.deliveryDate,
      lines: lineItems.map((line) => ({ lineNo: line.lineNo, description: line.description, quantity: line.toSource, unit: line.unit })),
      correlationToken: thread.correlationToken,
      amendment: false,
    });
    const permission = outreachPermission(policy ? loadPolicy(policy) : null);
    const enqueued = await enqueueUnattendedMessage({
      enquiryId,
      threadId: thread.id,
      kind: "RFQ_INITIAL",
      round: 1,
      operationKey,
      recipient: supplier.supplierEmail.toLowerCase(),
      subject,
      body,
      policyVersion: policy?.version ?? null,
      decision: {
        permission: permission.allowed ? "automatic_within_policy" : "blocked",
        reason: permission.allowed ? "Standing outreach permission covers this supplier and basket." : permission.reason,
        policyVersion: policy?.version ?? null,
        planVersion: payload.version,
        planHash: plan.hash,
        simulatedClock: now.toISOString(),
      },
      metadata: { planId: plan.id, supplierId: supplier.supplierId, lineCount: lineItems.length },
    });
    if (enqueued.created) {
      createdMessages += 1;
      await ensureLegacySupplierQuote({
        enquiryId,
        threadId: thread.id,
        supplierId: supplier.supplierId,
        supplierEmail: supplier.supplierEmail,
        correlationToken: thread.correlationToken,
        subject,
        lines: lineItems,
      });
    }
  }
  await db.sourcingOutreachPlan.update({
    where: { id: plan.id },
    data: { lineCount: payload.lines.filter((line) => line.toSource > 0).length, supplierCount: payload.suppliers.length },
  });
  return { planId: plan.id, version: plan.version, createdMessages, supplierThreads };
}

async function ensureLegacySupplierQuote(input: {
  enquiryId: string;
  threadId: string;
  supplierId: string;
  supplierEmail: string;
  correlationToken: string;
  subject: string;
  lines: PlanLineEntry[];
}): Promise<void> {
  const existing = await db.supplierQuote.findUnique({ where: { correlationToken: input.correlationToken } });
  if (existing) {
    // Ensure per-item links are both present and carry lineNo. Legacy one-row quotes
    // created before grouped sourcing remain untouched.
    for (const line of input.lines) {
      const item = await db.supplierQuoteItem.findFirst({
        where: { quoteId: existing.id, enquiryItemId: line.enquiryItemId },
      });
      if (!item) {
        await db.supplierQuoteItem.create({
          data: {
            quoteId: existing.id,
            enquiryItemId: line.enquiryItemId,
            lineNo: line.lineNo,
            description: line.description,
            quantity: line.toSource,
            unit: line.unit,
            validityDate: existing.expiresAt,
          },
        });
      }
    }
    return;
  }
  const token = randomUUID().replace(/-/g, "");
  const policy = await db.sourcingPolicy.findFirst();
  const now = sourcingNow();
  const validityDays = policy?.quoteValidityDays ?? 14;
  const expiresAt = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);
  const quote = await db.supplierQuote.create({
    data: {
      supplierId: input.supplierId,
      enquiryItemId: input.lines[0]?.enquiryItemId ?? null,
      enquiryId: input.enquiryId,
      sourcingThreadId: input.threadId,
      token,
      correlationToken: input.correlationToken,
      status: "REQUESTED",
      roundNumber: 1,
      sentTo: input.supplierEmail,
      subject: input.subject,
      expiresAt,
    },
  });
  for (const line of input.lines) {
    await db.supplierQuoteItem.create({
      data: {
        quoteId: quote.id,
        enquiryItemId: line.enquiryItemId,
        lineNo: line.lineNo,
        description: line.description,
        quantity: line.toSource,
        unit: line.unit,
        validityDate: expiresAt,
      },
    });
  }
}

/**
 * Compare the latest plan against frozen thread lines and enqueue amended RFQs
 * for changed line coverage. Used when a new line is added after freeze, or
 * when a frozen line becomes stock-covered or newly uncovered.
 */
export async function queuePlanAmendments(enquiryId: string): Promise<{
  createdMessages: number;
  addedLines: number;
  removedLines: number;
}> {
  const frozen = await db.sourcingOutreachPlan.findFirst({
    where: { enquiryId, status: "FROZEN" },
    orderBy: { version: "desc" },
  });
  if (!frozen) return { createdMessages: 0, addedLines: 0, removedLines: 0 };
  const payload = await buildPlanPayload(enquiryId);
  const changesBySupplier = new Map<
    string,
    {
      supplier: PlanSupplierEntry | null;
      added: PlanLineEntry[];
      removed: Array<{ enquiryItemId: string; lineNo: number; description: string; quantity: number; unit: string }>;
    }
  >();
  const activeThreads = await db.supplierThread.findMany({
    where: { enquiryId },
    include: { lines: true },
  });
  const threadBySupplier = new Map(activeThreads.map((thread) => [thread.supplierId, thread]));

  for (const thread of activeThreads) {
    const supplier = payload.suppliers.find((entry) => entry.supplierId === thread.supplierId) ?? null;
    const wanted = new Map(
      (supplier?.lines ?? [])
        .map((lineRef) => payload.lines.find((line) => line.enquiryItemId === lineRef.enquiryItemId))
        .filter((line): line is PlanLineEntry => Boolean(line && line.toSource > 0))
        .map((line) => [line.enquiryItemId, line]),
    );
    const active = thread.lines.filter((line) => line.state === "ACTIVE");
    const added = [...wanted.values()].filter((line) => !active.some((existing) => existing.enquiryItemId === line.enquiryItemId));
    const removed = active
      .filter((line) => !wanted.has(line.enquiryItemId))
      .map((line) => ({
        enquiryItemId: line.enquiryItemId,
        lineNo: line.lineNo,
        description: payload.lines.find((entry) => entry.enquiryItemId === line.enquiryItemId)?.description ?? "Line removed",
        quantity: line.requestedQty,
        unit: line.unit,
      }));
    if (added.length > 0 || removed.length > 0) {
      changesBySupplier.set(thread.supplierId, { supplier, added, removed });
    }
  }
  for (const supplier of payload.suppliers) {
    if (threadBySupplier.has(supplier.supplierId)) continue;
    const lines = supplier.lines
      .map((lineRef) => payload.lines.find((line) => line.enquiryItemId === lineRef.enquiryItemId))
      .filter((line): line is PlanLineEntry => Boolean(line && line.toSource > 0));
    if (lines.length > 0) changesBySupplier.set(supplier.supplierId, { supplier, added: lines, removed: [] });
  }

  const enquiry = await db.enquiry.findUniqueOrThrow({
    where: { id: enquiryId },
    select: { publicRef: true, deliveryLocation: true, deliveryDate: true },
  });
  const policy = await db.sourcingPolicy.findFirst();
  const now = sourcingNow();
  let createdMessages = 0;
  let addedLines = 0;
  let removedLines = 0;

  for (const [supplierId, change] of changesBySupplier) {
    const supplier = change.supplier;
    if (!supplier) continue;
    let thread = threadBySupplier.get(supplierId);
    if (!thread) {
      thread = await db.supplierThread.create({
        data: {
          enquiryId,
          supplierId,
          supplierEmail: supplier.supplierEmail.toLowerCase(),
          status: "OPEN",
          token: threadTokenFor(enquiryId, supplierId, payload.version),
          correlationToken: correlationTokenFor(enquiryId, supplierId),
        },
        include: { lines: true },
      });
    }
    const priorRfq = thread.firstSentAt ?? await db.sourcingMessage.findFirst({
      where: { threadId: thread.id, kind: { in: ["RFQ_INITIAL", "RFQ_AMENDMENT"] } },
      select: { id: true },
    });
    const amendment = Boolean(priorRfq && (thread.firstSentAt || thread.lines.length > 0));
    const round = amendment ? Math.max(1, thread.round) + 1 : 1;
    // Apply thread-line state changes inside one transaction with the message
    // enqueue: if enqueue fails nothing is marked as communicated.
    const operationKey = amendment
      ? 'rfq-amendment:' + [enquiryId, supplierId, payload.version, round].join(":")
      : 'rfq-initial:' + [frozen.id, supplierId].join(":");
    const existingMessage = await db.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId: await requireTenantId(), operationKey } },
    });
    if (existingMessage && amendment) continue;
    const { subject, body } = buildRfqBody({
      supplierName: supplier.supplierName,
      enquiryPublicRef: enquiry.publicRef,
      deliveryLocation: enquiry.deliveryLocation,
      deliveryDate: enquiry.deliveryDate,
      lines: change.added.map((line) => ({ lineNo: line.lineNo, description: line.description, quantity: line.toSource, unit: line.unit })),
      removedLineNos: change.removed.map((line) => line.lineNo),
      correlationToken: thread.correlationToken,
      amendment,
      round,
    });
    if (change.added.length === 0 && change.removed.length === 0) continue;
    const permission = outreachPermission(policy ? loadPolicy(policy) : null);
    const enqueued = existingMessage ? { created: false } : await enqueueUnattendedMessage({
      enquiryId,
      threadId: thread.id,
      kind: amendment ? "RFQ_AMENDMENT" : "RFQ_INITIAL",
      round,
      operationKey,
      recipient: supplier.supplierEmail.toLowerCase(),
      subject,
      body,
      policyVersion: policy?.version ?? null,
      decision: {
        permission: permission.allowed ? "automatic_within_policy" : "blocked",
        reason: permission.allowed ? "Standing outreach permission covers this supplier and basket." : permission.reason,
        planId: frozen.id,
        addedLineNos: change.added.map((line) => line.lineNo),
        removedLineNos: change.removed.map((line) => line.lineNo),
        planVersion: payload.version,
        simulatedClock: now.toISOString(),
      },
      metadata: { supplierId, added: change.added.length, removed: change.removed.length },
    });
    if (!enqueued.created && (amendment || !existingMessage)) continue;
    if (!amendment) {
      await ensureLegacySupplierQuote({
        enquiryId, threadId: thread.id, supplierId, supplierEmail: supplier.supplierEmail,
        correlationToken: thread.correlationToken, subject, lines: change.added,
      });
    }
    if (enqueued.created) createdMessages += 1;
    addedLines += change.added.length;
    removedLines += change.removed.length;
    for (const line of change.added) {
      await db.supplierThreadLine.upsert({
        where: { threadId_enquiryItemId: { threadId: thread.id, enquiryItemId: line.enquiryItemId } },
        update: { state: "ACTIVE", requestedQty: line.toSource, lineNo: line.lineNo, unit: line.unit },
        create: {
          threadId: thread.id,
          enquiryItemId: line.enquiryItemId,
          lineNo: line.lineNo,
          requestedQty: line.toSource,
          unit: line.unit,
          state: "ACTIVE",
        },
      });
      await db.supplierQuoteItem.findFirst({ where: { quoteId: (await db.supplierQuote.findUnique({ where: { correlationToken: thread.correlationToken }, select: { id: true } }))?.id ?? "", enquiryItemId: line.enquiryItemId } });
      const amendmentQuote = await db.supplierQuote.findUnique({ where: { correlationToken: thread.correlationToken }, select: { id: true, expiresAt: true } });
      if (amendmentQuote) {
        const existingLine = await db.supplierQuoteItem.findFirst({
          where: { quoteId: amendmentQuote.id, enquiryItemId: line.enquiryItemId },
        });
        if (!existingLine) {
          await db.supplierQuoteItem.create({
            data: {
              quoteId: amendmentQuote.id,
              enquiryItemId: line.enquiryItemId,
              lineNo: line.lineNo,
              description: line.description,
              quantity: line.toSource,
              unit: line.unit,
              validityDate: amendmentQuote.expiresAt,
            },
          });
        }
      }
    }
    for (const line of change.removed) {
      await db.supplierThreadLine.updateMany({
        where: { threadId: thread.id, enquiryItemId: line.enquiryItemId },
        data: { state: "REMOVED" },
      });
    }
    for (const line of change.added) {
      await db.sourcingOfferVersion.updateMany({
        where: { enquiryId, enquiryItemId: line.enquiryItemId, threadId: thread.id, status: "SUPERSEDED" },
        data: { status: "VALID" },
      });
    }
    await db.supplierThread.update({
      where: { id: thread.id },
      data: { round },
    });
  }
  return { createdMessages, addedLines, removedLines };
}

type PreparedCommercialDispatch = {
  ok: true;
  approval?: { id: string | null; type: string; entityId: string; hash: string };
  requireBoundApproval?: boolean;
  attachments: TransportAttachment[];
  threadId: string | null;
  inReplyTo: string | null;
  references: string | null;
  html: string | null;
  attachmentHashes: Array<{ filename: string; sha256: string; size: number }>;
};

async function prepareCommercialDispatch(
  message: NonNullable<Awaited<ReturnType<typeof db.sourcingMessage.findFirst>>>,
  policy: SourcingPolicyRecord | null,
): Promise<PreparedCommercialDispatch | { ok: false; reason: string }> {
  const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
  const html = typeof decision.html === "string" ? decision.html : null;
  const relatedId = typeof decision.relatedId === "string" ? decision.relatedId : null;
  const mailboxRole = mailboxRoleForOutboundKind(message.kind);
  const sender = (await mailboxAddressForRole(mailboxRole)) ??
    (await db.organization.findUnique({ where: { id: message.organizationId }, select: { email: true } }))?.email?.trim() ?? "";
  if ((message.mailboxRole && message.mailboxRole !== mailboxRole) ||
      (message.senderAddress && message.senderAddress.trim().toLowerCase() !== sender.trim().toLowerCase())) {
    return { ok: false, reason: "Queued mailbox changed. Review the document and approve again." };
  }
  if (message.kind === "CUSTOMER_QUOTE") {
    if (!relatedId) return { ok: false, reason: "Quotation identifier is missing from the queued message." };
    const quotation = await db.customerQuotation.findUnique({
      where: { id: relatedId },
      include: { items: true, enquiry: { select: { publicRef: true } } },
    });
    if (!quotation) return { ok: false, reason: "Quotation not found at dispatch." };
    let attachmentBuffer: Buffer | null = null;
    if (quotation.pdfPath) {
      attachmentBuffer = await readBuffer(quotation.pdfPath).catch(() => null);
    }
    if (!attachmentBuffer) {
      const built = await buildQuotationPdfBuffer(quotation.id);
      if (!built.ok) return { ok: false, reason: built.error };
      attachmentBuffer = built.buffer;
      const stored = await storeDeterministicPdf({
        kind: "quotation",
        number: quotation.quoteNumber,
        version: quotation.version,
        organizationId: quotation.organizationId,
        buffer: attachmentBuffer,
      });
      await db.customerQuotation.update({ where: { id: quotation.id }, data: { pdfPath: stored.storagePath, pdfGeneratedAt: sourcingNow() } });
    }
    const attachmentHash = bufferHash(attachmentBuffer);
    const contentHash = quotationContentHash({
      quotation: {
        id: quotation.id,
        organizationId: quotation.organizationId,
        enquiryId: quotation.enquiryId,
        quoteNumber: quotation.quoteNumber,
        version: quotation.version,
        customerName: quotation.customerName,
        customerEmail: quotation.customerEmail,
        customerPhone: quotation.customerPhone,
        currency: quotation.currency,
        subtotal: quotation.subtotal,
        taxAmount: quotation.taxAmount,
        total: quotation.total,
        internalCostTotal: quotation.internalCostTotal,
        paymentTerms: quotation.paymentTerms,
        deliveryTerms: quotation.deliveryTerms,
        deliveryAddress: quotation.deliveryAddress,
        validityDate: quotation.validityDate,
        notes: quotation.notes,
        status: quotation.status,
        items: quotation.items.map((item) => ({
          description: item.description,
          specs: item.specs,
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: item.unitPrice,
          lineTotal: item.lineTotal,
          leadTimeDays: item.leadTimeDays,
          certification: item.certification,
          countryOfOrigin: item.countryOfOrigin,
        })),
      },
      recipient: message.recipient,
      sender,
      mailboxRole,
      attachmentHash,
    });
    const allowed = await assertCommercialSendAllowed({
      organizationId: message.organizationId,
      type: "CUSTOMER_QUOTATION",
      entityId: quotation.id,
      currentHash: contentHash,
      currentRecipient: message.recipient,
      currentSender: sender,
      currentMailboxRole: mailboxRole,
    });
    if (!allowed.ok) return { ok: false, reason: allowed.reason ?? "Quotation approval is not valid at dispatch." };
    return {
      ok: true,
      approval: { id: allowed.approvalId ?? null, type: "CUSTOMER_QUOTATION", entityId: quotation.id, hash: contentHash },
      attachments: [{ filename: `${quotation.quoteNumber}.pdf`, content: attachmentBuffer, contentType: "application/pdf" }],
      threadId: quotation.providerThreadId ?? null,
      inReplyTo: null,
      references: null,
      html,
      attachmentHashes: [{ filename: `${quotation.quoteNumber}.pdf`, sha256: attachmentHash, size: attachmentBuffer.length }],
    };
  }
  if (message.kind === "CUSTOMER_PO") {
    if (!relatedId) return { ok: false, reason: "Purchase order identifier is missing from the queued message." };
    const po = await db.purchaseOrder.findUnique({
      where: { id: relatedId },
      include: { lines: { orderBy: { lineNo: "asc" } }, supplier: true, salesOrder: true },
    });
    if (!po) return { ok: false, reason: "Purchase order not found at dispatch." };
    let attachmentBuffer: Buffer | null = null;
    if (po.pdfPath) attachmentBuffer = await readBuffer(po.pdfPath).catch(() => null);
    if (!attachmentBuffer) {
      const built = await buildPurchaseOrderPdfBuffer(po.id);
      if (!built.ok) return { ok: false, reason: built.error };
      attachmentBuffer = built.buffer;
      const stored = await storeDeterministicPdf({
        kind: "purchase-order",
        number: po.poNumber,
        version: po.version,
        organizationId: po.organizationId,
        buffer: attachmentBuffer,
      });
      await db.purchaseOrder.update({ where: { id: po.id }, data: { pdfPath: stored.storagePath } });
    }
    const attachmentHash = bufferHash(attachmentBuffer);
    const contentHash = purchaseOrderContentHash({
      po: {
        id: po.id,
        organizationId: po.organizationId,
        poNumber: po.poNumber,
        version: po.version,
        supplierId: po.supplierId,
        currency: po.currency,
        subtotal: po.subtotal,
        taxAmount: po.taxAmount,
        total: po.total,
        paymentTerms: po.paymentTerms,
        deliveryTerms: po.deliveryTerms,
        deliveryLocation: po.deliveryLocation,
        expectedDeliveryDate: po.expectedDeliveryDate,
        supplierNotes: po.supplierNotes,
        lines: po.lines.map((line) => ({
          lineNo: line.lineNo,
          description: line.description,
          specs: line.specs,
          quantity: line.quantity,
          unit: line.unit,
          unitPrice: line.unitPrice,
          taxRatePct: line.taxRatePct,
          lineTotal: line.lineTotal,
        })),
      },
      recipient: message.recipient,
      sender,
      mailboxRole,
      attachmentHash,
    });
    const allowed = await assertCommercialSendAllowed({
      organizationId: message.organizationId,
      type: "SUPPLIER_PO",
      entityId: po.id,
      currentHash: contentHash,
      currentRecipient: message.recipient,
      currentSender: sender,
      currentMailboxRole: mailboxRole,
    });
    if (!allowed.ok) return { ok: false, reason: allowed.reason ?? "Purchase order approval is not valid at dispatch." };
    return {
      ok: true,
      approval: { id: allowed.approvalId ?? null, type: "SUPPLIER_PO", entityId: po.id, hash: contentHash },
      attachments: [{ filename: `${po.poNumber}.pdf`, content: attachmentBuffer, contentType: "application/pdf" }],
      threadId: po.providerThreadId ?? null,
      inReplyTo: null,
      references: null,
      html,
      attachmentHashes: [{ filename: `${po.poNumber}.pdf`, sha256: attachmentHash, size: attachmentBuffer.length }],
    };
  }
  if (message.kind === "CUSTOMER_INVOICE") {
    if (!relatedId) return { ok: false, reason: "Invoice identifier is missing from the queued message." };
    const invoice = await db.customerInvoice.findUnique({
      where: { id: relatedId },
      include: { lines: true, salesOrder: true, customer: true },
    });
    if (!invoice || invoice.status === "VOID") return { ok: false, reason: "Invoice was not found or was voided before dispatch." };
    let attachmentBuffer: Buffer | null = null;
    if (invoice.pdfPath) attachmentBuffer = await readBuffer(invoice.pdfPath).catch(() => null);
    if (!attachmentBuffer) {
      const built = await buildInvoicePdfBuffer(invoice.id);
      if (!built.ok) return { ok: false, reason: built.error };
      attachmentBuffer = built.buffer;
      const stored = await storeDeterministicPdf({
        kind: "invoice",
        number: invoice.invoiceNumber,
        version: 1,
        organizationId: invoice.organizationId,
        buffer: attachmentBuffer,
      });
      await db.customerInvoice.update({ where: { id: invoice.id }, data: { pdfPath: stored.storagePath } });
    }
    const attachmentHash = bufferHash(attachmentBuffer);
    const contentHash = invoiceContentHash({
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        currency: invoice.currency,
        subtotal: invoice.subtotal,
        discountTotal: invoice.discountTotal,
        taxAmount: invoice.taxAmount,
        total: invoice.total,
        invoiceDate: invoice.invoiceDate,
        dueDate: invoice.dueDate,
        notes: invoice.notes,
        lines: invoice.lines.map((line) => ({
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
        })),
      },
      recipient: message.recipient,
      sender,
      mailboxRole,
      attachmentHash,
    });
    const allowed = await assertCommercialSendAllowed({
      organizationId: message.organizationId,
      type: "CUSTOMER_INVOICE",
      entityId: invoice.id,
      currentHash: contentHash,
      currentRecipient: message.recipient,
      currentSender: sender,
      currentMailboxRole: mailboxRole,
    });
    if (!allowed.ok) return { ok: false, reason: allowed.reason ?? "Invoice approval is not valid at dispatch." };
    return {
      ok: true,
      approval: { id: allowed.approvalId ?? null, type: "CUSTOMER_INVOICE", entityId: invoice.id, hash: contentHash },
      requireBoundApproval: invoice.status === "AWAITING_APPROVAL",
      attachments: [{ filename: `${invoice.invoiceNumber}.pdf`, content: attachmentBuffer, contentType: "application/pdf" }],
      threadId: null,
      inReplyTo: null,
      references: null,
      html,
      attachmentHashes: [{ filename: `${invoice.invoiceNumber}.pdf`, sha256: attachmentHash, size: attachmentBuffer.length }],
    };
  }
  // Supplier messages: real binary attachments + correct thread headers.
  const attachments: TransportAttachment[] = [];
  const attachmentHashes: Array<{ filename: string; sha256: string; size: number }> = [];
  const storedAttachments = parseJson<Array<{ filename: string; contentType: string; storagePath?: string }>>(message.attachmentStorageJson ?? "[]", []);
  for (const entry of storedAttachments) {
    if (!entry.storagePath) continue;
    const content = await readBuffer(entry.storagePath).catch(() => null);
    if (!content) continue;
    attachments.push({ filename: entry.filename, content, contentType: entry.contentType });
    attachmentHashes.push({ filename: entry.filename, sha256: bufferHash(content), size: content.length });
  }
  let threadId: string | null = null;
  let inReplyTo: string | null = null;
  let references: string | null = null;
  if (message.kind === "NEGOTIATION" && message.batchId) {
    const { verifyBatchNegotiationDispatch } = await import("./batchNegotiation");
    const batchVerification = await verifyBatchNegotiationDispatch(message, policy);
    if (!batchVerification.ok) return batchVerification;
    threadId = batchVerification.threadId;
    inReplyTo = batchVerification.inReplyTo;
    references = batchVerification.references;
  } else if (message.threadId) {
    const thread = await db.supplierThread.findUnique({
      where: { id: message.threadId },
      select: { providerThreadId: true, providerMessageId: true },
    });
    threadId = thread?.providerThreadId ?? null;
    inReplyTo = thread?.providerMessageId ?? null;
    references = inReplyTo;
  }
  return { ok: true, attachments, threadId, inReplyTo, references, html, attachmentHashes };
}

export async function dispatchPendingForEnquiry(
  enquiryId: string,
  options: { batchId?: string } = {},
): Promise<{
  attempted: number;
  sent: number;
  failedSafe: number;
  uncertain: number;
  blocked: number;
  skipped: number;
}> {
  const policyRow = await db.sourcingPolicy.findFirst();
  const policy = policyRow ? loadPolicy(policyRow) : null;
  const messages = await db.sourcingMessage.findMany({
    where: {
      enquiryId,
      status: { in: ["QUEUED", "FAILED_SAFE", "SENDING"] },
      ...(options.batchId ? { batchId: options.batchId } : {}),
    },
    orderBy: { createdAt: "asc" },
  });
  let attempted = 0;
  let sent = 0;
  let failedSafe = 0;
  let uncertain = 0;
  let blocked = 0;
  let skipped = 0;

  // Recover expired SENDING leases as uncertain — never retry an in-flight send.
  for (const message of messages.filter((entry) => entry.status === "SENDING")) {
    const outbound = message.outboundMessageId
      ? await rawDb.$queryRaw<Array<{ status: string; leaseExpiresAt: Date | null }>>`
          SELECT status, "leaseExpiresAt" FROM "OutboundMessage" WHERE id = ${message.outboundMessageId} LIMIT 1
        `
      : [];
    const lease = outbound[0]?.leaseExpiresAt;
    if (outbound[0]?.status === "SENDING" && lease && lease.getTime() <= Date.now()) {
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'UNKNOWN', "lastError" = 'Worker lease expired while sending; outcome requires reconciliation.',
               "updatedAt" = now()
         WHERE id = ${message.outboundMessageId} AND status = 'SENDING'
      `;
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: { status: "UNCERTAIN", error: "Worker lease expired while sending; outcome requires reconciliation." },
      });
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.uncertain",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, reason: "lease_expired" }),
        },
      });
      uncertain += 1;
    } else {
      skipped += 1;
    }
  }

  for (const message of messages) {
    if (!["QUEUED", "FAILED_SAFE"].includes(message.status)) continue;
    if (!policy || policy.pausedAt) {
      blocked += 1;
      continue;
    }
    const ownerWorkflow = isOwnerApprovalWorkflow(policy);
    const isCommercialKind = ["CUSTOMER_QUOTE", "CUSTOMER_PO", "CUSTOMER_INVOICE"].includes(message.kind);
    const messagePermission: PermissionDecision =
      isCommercialKind && ownerWorkflow
        ? policy && !policy.pausedAt
          ? { allowed: true }
          : { allowed: false, reason: "Sourcing automation is paused." }
        : message.kind === "NEGOTIATION"
          ? negotiationPermission(policy)
          : message.kind === "REMINDER"
            ? followUpPermission(policy)
            : message.kind === "CUSTOMER_QUOTE"
              ? customerQuotingPermission(policy)
              : message.kind === "CUSTOMER_PO"
                ? purchasingPermission(policy)
                : message.kind === "CUSTOMER_INVOICE"
                  ? customerQuotingPermission(policy)
                  : outreachPermission(policy);
    if (!messagePermission.allowed) {
      blocked += 1;
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.blocked_permission",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, reason: messagePermission.reason }),
        },
      }).catch(() => undefined);
      continue;
    }
    // Customer and purchase-order messages do not belong to a supplier
    // sourcing thread and have their own authority checks inside the kind
    // permission above.
    // Re-check supplier eligibility and suppression at send time. This catches
    // a supplier paused, bounced or marked do-not-contact after the draft.
    if (message.threadId) {
      const thread = await db.supplierThread.findUnique({
        where: { id: message.threadId },
        select: { supplierId: true, supplierEmail: true },
      });
      if (thread) {
        const supplier = await db.supplier.findUnique({
          where: { id: thread.supplierId },
          select: { status: true, doNotContact: true, bouncedAt: true, email: true, contacts: { select: { email: true } } },
        });
        const excluded = await db.excludedContact.findMany({ select: { identifier: true } });
        const emails = [supplier?.email, ...(supplier?.contacts ?? []).map((contact) => contact.email)]
          .filter((email): email is string => Boolean(email))
          .map((email) => email.toLowerCase());
        const excludedSet = new Set(excluded.map((row) => row.identifier.toLowerCase()));
        if (
          !supplier ||
          supplier.status === "BLOCKED" ||
          supplier.doNotContact ||
          supplier.bouncedAt ||
          emails.length === 0 ||
          emails.some((email) => excludedSet.has(email)) ||
          (supplier.email ?? "").toLowerCase() !== thread.supplierEmail.toLowerCase()
        ) {
          await db.sourcingMessage.update({
            where: { id: message.id },
            data: {
              status: "CANCELLED",
              error: "Supplier is no longer eligible at send time (blocked, bounced, do-not-contact, excluded or contact changed).",
              decisionJson: stringifyJson({
                ...parseJson<Record<string, unknown>>(message.decisionJson, {}),
                cancelledAtSend: "supplier_ineligible",
              }),
            },
          });
          if (message.outboundMessageId) {
            await rawDb.$executeRaw`
              UPDATE "OutboundMessage"
                 SET status = 'CANCELLED', "lastError" = 'Supplier ineligible at send time', "updatedAt" = now()
               WHERE id = ${message.outboundMessageId} AND status IN ('PENDING', 'FAILED_SAFE')
            `;
          }
          await db.sourcingEvent.create({
            data: {
              enquiryId,
              type: "message.cancelled_ineligible",
              payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey }),
            },
          });
          skipped += 1;
          continue;
        }
      }
    }

    const prepared = await prepareCommercialDispatch(message, policy);
    if (!prepared.ok) {
      blocked += 1;
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: { status: "CANCELLED", error: prepared.reason.slice(0, 500) },
      });
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.blocked_approval",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, reason: prepared.reason }),
        },
      }).catch(() => undefined);
      await supervise({
        organizationId: message.organizationId,
        subjectType: "SourcingMessage",
        subjectId: message.id,
        checkType: "approval.blocked_dispatch",
        status: "FAIL",
        inputs: { kind: message.kind, operationKey: message.operationKey },
        output: { blocked: true, reason: prepared.reason },
        decision: "BLOCK_SEND",
      });
      continue;
    }
    const claim = isCommercialKind
      ? await claimCommercialDispatch(message, prepared, ownerWorkflow)
      : { ok: await claimOutboundMessage(message) };
    if (!claim.ok) {
      if ("reason" in claim && claim.reason) blocked += 1;
      else skipped += 1;
      continue;
    }
    attempted += 1;
    if (!isCommercialKind) {
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: { status: "SENDING", error: null },
      });
    }
    let outcome;
    try {
      const mailboxRole = (message.mailboxRole as "SALES" | "PROCUREMENT" | null) ?? mailboxRoleForOutboundKind(message.kind);
      const senderAddress = message.senderAddress ?? (await mailboxSenderForRole(mailboxRole));
      outcome = await deliverThroughTransport({
        to: message.recipient,
        subject: message.subject ?? "",
        text: message.body,
        attachments: prepared.attachments,
        threadId: prepared.threadId,
        inReplyTo: prepared.inReplyTo,
        references: prepared.references,
        html: prepared.html,
        kind: message.kind,
        mailboxRole,
        from: senderAddress,
      });
    } catch (error) {
      // A thrown transport error before recording is ambiguous. We cannot prove
      // the provider did not accept it, so it is treated as UNCERTAIN.
      outcome = {
        outcome: "UNKNOWN" as const,
        error: error instanceof Error ? error.message : "Transport threw an unknown error.",
      };
    }
    if (outcome.outcome === "SENT") {
      const sentAt = sourcingNow();
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'SENT', "providerMessageId" = ${outcome.providerMessageId ?? null},
               "providerThreadId" = ${outcome.providerThreadId ?? null}, "sentAt" = ${sentAt},
               "lastError" = NULL, "claimToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId}
      `;
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: {
          status: "SENT",
          sentAt,
          providerMessageId: outcome.providerMessageId ?? null,
          providerThreadId: outcome.providerThreadId ?? null,
          error: null,
          decisionJson: stringifyJson({
            ...parseJson<Record<string, unknown>>(message.decisionJson, {}),
            providerDetail: outcome.detail ?? null,
            providerSimulated: outcome.simulated === true,
            sentAt: sentAt.toISOString(),
            attachmentHashes: prepared.attachmentHashes,
            threadIdUsed: prepared.threadId,
            inReplyToUsed: prepared.inReplyTo,
          }),
        },
      });
      if (message.batchId) {
        await db.sourcingBatch.updateMany({
          where: { id: message.batchId, status: { in: ["DRAFT", "QUEUED"] } },
          data: { status: "SENT", sentAt },
        });
      }
      if (message.threadId) {
        const existingThread = await db.supplierThread.findUnique({
          where: { id: message.threadId },
          select: { firstSentAt: true, status: true },
        });
        // Sending a negotiation keeps the thread in NEGOTIATING until the
        // supplier replies; sending a clarification or reminder must not erase
        // an already RESPONDED status. Only fresh outreach waits for a reply.
        const nextStatus =
          message.kind === "NEGOTIATION"
            ? "NEGOTIATING"
            : ["RFQ_INITIAL", "RFQ_AMENDMENT", "REMINDER"].includes(message.kind)
              ? "AWAITING"
              : existingThread?.status ?? "AWAITING";
        const thread = await db.supplierThread.update({
          where: { id: message.threadId },
          data: {
            firstSentAt: existingThread?.firstSentAt ?? sentAt,
            subject: message.subject,
            providerThreadId: outcome.providerThreadId ?? undefined,
            providerMessageId: outcome.providerMessageId ?? null,
            status: nextStatus,
          },
        });
        await db.supplierQuote.updateMany({
          where: { sourcingThreadId: thread.id, status: { in: ["REQUESTED", "DRAFT"] } },
          data: {
            status: "SENT",
            sentAt,
            providerThreadId: outcome.providerThreadId ?? null,
            providerMessageId: outcome.providerMessageId ?? null,
          },
        });
      }
      const decision = parseJson<Record<string, unknown>>(message.decisionJson, {});
      const relatedId = typeof decision.relatedId === "string" ? decision.relatedId : null;
      if (message.kind === "CUSTOMER_QUOTE" && relatedId) {
        await db.customerQuotation.updateMany({
          where: { id: relatedId, status: { in: ["APPROVED", "SENT"] } },
          data: {
            status: "SENT",
            sentAt,
            sentChannel: outcome.simulated ? "DEMO" : "EMAIL",
            sentTo: message.recipient,
            providerMessageId: outcome.providerMessageId ?? null,
            providerThreadId: outcome.providerThreadId ?? null,
            sendError: null,
          },
        });
        const quote = await db.customerQuotation.findUnique({ where: { id: relatedId }, select: { enquiryId: true } });
        if (quote) await db.enquiry.update({ where: { id: quote.enquiryId }, data: { status: "QUOTED" } });
      }
      if (message.kind === "CUSTOMER_PO" && relatedId) {
        await db.purchaseOrder.updateMany({
          where: { id: relatedId, status: { in: ["APPROVED", "SENT"] } },
          data: {
            status: "SENT",
            sentAt,
            sentChannel: outcome.simulated ? "DEMO" : "EMAIL",
            sentTo: message.recipient,
            sentSubject: message.subject,
            providerMessageId: outcome.providerMessageId ?? null,
            providerThreadId: outcome.providerThreadId ?? null,
            lastError: null,
          },
        });
        await recordPurchasePriceHistory({ organizationId: message.organizationId, purchaseOrderId: relatedId }).catch(() => undefined);
      }
      if (message.kind === "CUSTOMER_INVOICE" && relatedId) {
        await db.$transaction(async (tx) => {
          const delivery = {
            sentAt,
            sentTo: message.recipient,
            providerMessageId: outcome.providerMessageId ?? null,
          };
          const issued = await tx.customerInvoice.updateMany({
            where: { id: relatedId, status: "AWAITING_APPROVAL" },
            data: { ...delivery, status: "ISSUED", issuedAt: sentAt },
          });
          if (!issued.count) {
            await tx.customerInvoice.updateMany({ where: { id: relatedId }, data: delivery });
          } else {
            const invoice = await tx.customerInvoice.findUnique({ where: { id: relatedId }, select: { salesOrderId: true } });
            if (invoice) await refreshSalesOrderStatus(tx, invoice.salesOrderId, {});
          }
        });
      }
      sent += 1;
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.sent",
          payloadJson: stringifyJson({
            messageId: message.id,
            operationKey: message.operationKey,
            kind: message.kind,
            threadId: message.threadId,
            providerMessageId: outcome.providerMessageId ?? null,
          }),
        },
      });
    } else if (outcome.outcome === "FAILED_SAFE") {
      const nextAttemptAt = new Date(nowWithClock().getTime());
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'FAILED_SAFE', "lastError" = ${outcome.error}, "nextAttemptAt" = ${nextAttemptAt},
               "claimToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId}
      `;
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: { status: "FAILED_SAFE", error: outcome.error },
      });
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.failed_safe",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, error: outcome.error }),
        },
      });
      failedSafe += 1;
    } else {
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'UNKNOWN', "lastError" = ${outcome.error}, "claimToken" = NULL,
               "leaseExpiresAt" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId}
      `;
      await db.sourcingMessage.update({
        where: { id: message.id },
        data: { status: "UNCERTAIN", error: outcome.error },
      });
      await db.sourcingEvent.create({
        data: {
          enquiryId,
          type: "message.uncertain",
          payloadJson: stringifyJson({ messageId: message.id, operationKey: message.operationKey, error: outcome.error }),
        },
      });
      uncertain += 1;
    }
  }
  return { attempted, sent, failedSafe, uncertain, blocked, skipped };
}

function nowWithClock(): Date {
  return sourcingNow();
}

async function claimCommercialDispatch(
  message: NonNullable<Awaited<ReturnType<typeof db.sourcingMessage.findFirst>>>,
  prepared: PreparedCommercialDispatch,
  ownerWorkflow: boolean,
): Promise<{ ok: boolean; reason?: string }> {
  return db.$transaction(async (tx) => {
    // PDF generation and the provider call stay outside the transaction.
    await lockCommercialEnquiry(tx, message.enquiryId);
    const current = await tx.sourcingMessage.findUnique({
      where: { id: message.id },
      select: { status: true, decisionJson: true },
    });
    if (!current || !["QUEUED", "FAILED_SAFE"].includes(current.status)) return { ok: false };
    if (current.decisionJson !== message.decisionJson) return { ok: false };

    let reason: string | undefined;
    const decision = parseJson<{ planId?: string }>(current.decisionJson, {});
    if (typeof decision.planId === "string" && message.kind !== "CUSTOMER_INVOICE") {
      const plan = await tx.sourcingAllocationPlan.findFirst({
        where: { enquiryId: message.enquiryId },
        orderBy: { version: "desc" },
        select: { id: true, status: true },
      });
      if (!plan || plan.id !== decision.planId || plan.status !== "RELEASED") {
        reason = "The sourcing plan changed before sending. Review the current draft and approve again.";
      }
    }
    if (!reason && (ownerWorkflow || prepared.requireBoundApproval)) {
      const preparedApproval = prepared.approval;
      const currentApproval = preparedApproval?.id
        ? await tx.approval.findFirst({
            where: { type: preparedApproval.type, entityId: preparedApproval.entityId },
            orderBy: { createdAt: "desc" },
          })
        : null;
      if (!preparedApproval || !currentApproval ||
          currentApproval.id !== preparedApproval.id || currentApproval.contentHash !== preparedApproval.hash ||
          currentApproval.status !== "APPROVED" || currentApproval.invalidatedAt ||
          (currentApproval.expiresAt && currentApproval.expiresAt.getTime() < sourcingNow().getTime())) {
        reason = "The commercial approval changed before sending. Review the current draft and approve again.";
      }
    }
    if (reason) {
      await tx.sourcingMessage.update({ where: { id: message.id }, data: { status: "CANCELLED", error: reason } });
      if (message.outboundMessageId) {
        await tx.outboundMessage.updateMany({
          where: { id: message.outboundMessageId, status: { in: ["PENDING", "FAILED_SAFE"] } },
          data: { status: "CANCELLED", lastError: reason },
        });
      }
      return { ok: false, reason };
    }
    if (!(await claimOutboundMessage(message, tx))) return { ok: false };
    await tx.sourcingMessage.update({ where: { id: message.id }, data: { status: "SENDING", error: null } });
    return { ok: true };
  });
}

async function claimOutboundMessage(message: {
  organizationId: string;
  outboundMessageId: string | null;
}, client: Pick<Prisma.TransactionClient, "$queryRaw"> = rawDb): Promise<boolean> {
  if (!message.outboundMessageId) return false;
  const claimToken = randomUUID();
  const lease = new Date(Date.now() + 90_000);
  const rows = await client.$queryRaw<Array<{ id: string }>>`
    UPDATE "OutboundMessage"
       SET status = 'SENDING', attempts = attempts + 1, "claimToken" = ${claimToken},
           "claimedAt" = now(), "leaseExpiresAt" = ${lease}, "updatedAt" = now()
     WHERE id = ${message.outboundMessageId} AND "organizationId" = ${message.organizationId}
       AND (status = 'PENDING'
            OR (status = 'FAILED_SAFE' AND attempts < "maxAttempts"
                AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= now())))
     RETURNING id
  `;
  return rows.length === 1;
}

/**
 * Manual reconciliation for an UNCERTAIN outbound message. This is the only
 * path that can resolve an uncertain provider outcome, and it records the
 * operator decision in the audit log.
 */
export async function reconcileUncertainSourcingMessage(input: {
  messageId: string;
  resolution: "CONFIRMED_SENT" | "CONFIRMED_NOT_SENT";
  actorLabel: string;
  actorId?: string | null;
  note?: string;
}): Promise<{ status: string }> {
  const message = await db.sourcingMessage.findUnique({ where: { id: input.messageId } });
  if (!message) throw new Error("Sourcing message not found.");
  if (message.status !== "UNCERTAIN") throw new Error("Only UNCERTAIN messages can be reconciled.");
  const now = sourcingNow();
  if (input.resolution === "CONFIRMED_SENT") {
    if (message.outboundMessageId) {
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'SENT', "reconciledAt" = now(), "lastError" = NULL, "updatedAt" = now()
         WHERE id = ${message.outboundMessageId} AND status = 'UNKNOWN'
      `;
    }
    await db.sourcingMessage.update({
      where: { id: message.id },
      data: { status: "SENT", sentAt: now, error: null },
    });
  } else {
    // Confirmed not sent: quarantine it as CANCELLED rather than automatically
    // retrying. An owner can create a fresh draft if still desired.
    if (message.outboundMessageId) {
      await rawDb.$executeRaw`
        UPDATE "OutboundMessage"
           SET status = 'CANCELLED', "reconciledAt" = now(), "updatedAt" = now()
         WHERE id = ${message.outboundMessageId} AND status = 'UNKNOWN'
      `;
    }
    await db.sourcingMessage.update({
      where: { id: message.id },
      data: { status: "CANCELLED", error: "Operator confirmed the provider did not send this message." },
    });
  }
  await writeAudit({
    action: "sourcing_message.reconciled",
    entityType: "SourcingMessage",
    entityId: message.id,
    actorId: input.actorId ?? null,
    actorLabel: input.actorLabel,
    meta: { resolution: input.resolution, note: input.note ?? null, operationKey: message.operationKey },
  });
  await db.sourcingEvent.create({
    data: {
      enquiryId: message.enquiryId,
      type: "message.reconciled",
      payloadJson: stringifyJson({ messageId: message.id, resolution: input.resolution, actor: input.actorLabel }),
    },
  });
  return { status: input.resolution === "CONFIRMED_SENT" ? "SENT" : "CANCELLED" };
}

export async function retryFailedSafeMessage(input: {
  messageId: string;
  actorLabel: string;
  actorId?: string | null;
}): Promise<{ requeued: boolean; reason?: string }> {
  const message = await db.sourcingMessage.findUnique({ where: { id: input.messageId } });
  if (!message) throw new Error("Sourcing message not found.");
  if (message.status !== "FAILED_SAFE") return { requeued: false, reason: "Only FAILED_SAFE messages can be requeued." };
  if (!message.outboundMessageId) return { requeued: false, reason: "No outbound ledger row." };
  const rows = await rawDb.$queryRaw<Array<{ id: string }>>`
    UPDATE "OutboundMessage"
       SET status = 'PENDING', "nextAttemptAt" = now(), "lastError" = NULL, "updatedAt" = now()
     WHERE id = ${message.outboundMessageId} AND status = 'FAILED_SAFE' AND attempts < "maxAttempts"
     RETURNING id
  `;
  if (rows.length === 0) return { requeued: false, reason: "Retry limit reached or message is not FAILED_SAFE." };
  await db.sourcingMessage.update({
    where: { id: message.id },
    data: { status: "QUEUED", error: null },
  });
  await writeAudit({
    action: "sourcing_message.requeued",
    entityType: "SourcingMessage",
    entityId: message.id,
    actorId: input.actorId ?? null,
    actorLabel: input.actorLabel,
    meta: { operationKey: message.operationKey },
  });
  return { requeued: true };
}

export function firstPlanSummary(payload: PlanPayload): Record<string, unknown> {
  return {
    lines: payload.lines.length,
    suppliers: payload.suppliers.map((supplier) => ({
      supplierId: supplier.supplierId,
      supplierName: supplier.supplierName,
      lines: supplier.lines.length,
    })),
    uncovered: payload.uncovered.length,
    capBound: payload.capBound,
  };
}
