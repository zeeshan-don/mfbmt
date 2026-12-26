import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

/**
 * Owner-initiated permanent deletion of one enquiry.
 *
 * Runs inside one transaction and removes or neutralises every dependent record
 * that could later make a worker, the unattended sourcing tick, a company round
 * dispatch sweep, an approval, or a mailbox replay act on the deleted enquiry:
 *  - queued/failed BackgroundJobs whose payload or idempotency key names the enquiry
 *    or one of its items, quotations, supplier quotes, approvals or messages;
 *  - unsent SourcingMessages (including shared company-round batches that carry
 *    this enquiry's lines) and their OutboundMessage ledger rows are CANCELLED,
 *    so the unique operation keys also stop the same operation being re-created;
 *  - non-FK enquiry rows (plans, threads, discovery, demands, allocations, events);
 *  - per-enquiry AppSetting case keys and pending-sales replay markers;
 *  - source Message rows are kept as IGNORED tombstones (skipReason
 *    ENQUIRY_DELETED) so mailbox dedupe by externalMessageId still recognises
 *    the email and never re-ingests it into a new enquiry.
 * Enquiries with any SalesOrder (directly or through one of their quotations) or
 * PurchaseOrder are refused: SalesOrder.quotationId is ON DELETE RESTRICT and
 * live or historical commercial commitments must not be wiped.
 */

export const ENQUIRY_DELETED_SKIP_REASON = "ENQUIRY_DELETED";

export type PermanentDeleteResult =
  | { ok: true; publicRef: string; cancelledOutbound: number; cancelledSourcingMessages: number; removedJobs: number }
  | { ok: false; code: "NOT_FOUND" | "HAS_ORDERS" | "IN_FLIGHT" | "FAILED"; message: string };

type Tx = Prisma.TransactionClient;

const UNSENT_SOURCING_STATUSES = ["QUEUED", "FAILED_SAFE", "UNCERTAIN", "DRAFT"];
const UNSENT_OUTBOUND_STATUSES = ["PENDING", "FAILED_SAFE", "UNKNOWN"];

class DeleteRefused extends Error {
  constructor(readonly code: "NOT_FOUND" | "HAS_ORDERS" | "IN_FLIGHT", message: string) {
    super(message);
  }
}

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

export async function permanentlyDeleteEnquiry(input: {
  organizationId: string;
  enquiryId: string;
}): Promise<PermanentDeleteResult> {
  const { organizationId, enquiryId } = input;
  try {
    return await db.$transaction(
      async (tx) => deleteInTransaction(tx, organizationId, enquiryId),
      { timeout: 60_000, maxWait: 15_000 },
    );
  } catch (error) {
    if (error instanceof DeleteRefused) return { ok: false, code: error.code, message: error.message };
    const detail = error instanceof Error ? error.message.split("\n").filter(Boolean).pop() ?? "" : "";
    return {
      ok: false,
      code: "FAILED",
      message: `The enquiry could not be deleted and nothing was changed. ${detail}`.trim().slice(0, 400),
    };
  }
}

async function deleteInTransaction(tx: Tx, organizationId: string, enquiryId: string): Promise<PermanentDeleteResult> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Enquiry" WHERE "id" = ${enquiryId} AND "organizationId" = ${organizationId} FOR UPDATE`;
  if (locked.length !== 1) throw new DeleteRefused("NOT_FOUND", "Enquiry not found");
  const enquiry = await tx.enquiry.findFirst({
    where: { id: enquiryId, organizationId },
    select: { id: true, publicRef: true },
  });
  if (!enquiry) throw new DeleteRefused("NOT_FOUND", "Enquiry not found");

  const items = await tx.enquiryItem.findMany({ where: { organizationId, enquiryId }, select: { id: true } });
  const itemIds = ids(items);
  const quotations = await tx.customerQuotation.findMany({ where: { organizationId, enquiryId }, select: { id: true } });
  const quotationIds = ids(quotations);

  // Commercial safeguard: any sales order or purchase order blocks deletion.
  const salesOrders = await tx.salesOrder.findMany({
    where: {
      organizationId,
      OR: [{ enquiryId }, ...(quotationIds.length ? [{ quotationId: { in: quotationIds } }] : [])],
    },
    select: { id: true, orderNumber: true, status: true },
  });
  const purchaseOrders = salesOrders.length
    ? await tx.purchaseOrder.findMany({
        where: { organizationId, salesOrderId: { in: ids(salesOrders) } },
        select: { poNumber: true, status: true },
      })
    : [];
  if (salesOrders.length || purchaseOrders.length) {
    const refs = [
      ...salesOrders.map((order) => `sales order ${order.orderNumber} (${order.status})`),
      ...purchaseOrders.map((order) => `purchase order ${order.poNumber} (${order.status})`),
    ];
    throw new DeleteRefused(
      "HAS_ORDERS",
      `${enquiry.publicRef} cannot be permanently deleted because it has ${refs.join(", ")}. Orders and their commercial history must be kept.`,
    );
  }

  const supplierQuotes = await tx.supplierQuote.findMany({
    where: {
      organizationId,
      OR: [{ enquiryId }, ...(itemIds.length ? [{ enquiryItemId: { in: itemIds } }] : [])],
    },
    select: { id: true },
  });
  const supplierQuoteIds = ids(supplierQuotes);
  const approvals = await tx.approval.findMany({
    where: {
      organizationId,
      OR: [
        { enquiryId },
        { entityId: { in: [enquiryId, ...itemIds, ...quotationIds, ...supplierQuoteIds] } },
      ],
    },
    select: { id: true },
  });
  const approvalIds = ids(approvals);

  // Source messages: linked directly, or only through their attachments.
  const linkedMessages = await tx.message.findMany({ where: { organizationId, enquiryId }, select: { id: true } });
  const attachmentMessages = await tx.attachment.findMany({
    where: { organizationId, enquiryId, messageId: { not: null } },
    select: { messageId: true },
  });
  const messageIds = [...new Set([...ids(linkedMessages), ...attachmentMessages.map((row) => row.messageId!)])];

  const threads = await tx.supplierThread.findMany({ where: { organizationId, enquiryId }, select: { id: true } });
  const threadIds = ids(threads);

  // Company-round batches that carry this enquiry's demand, possibly shared with other enquiries.
  const allocations = await tx.sourcingBatchLineAllocation.findMany({
    where: { organizationId, enquiryId },
    select: { batchLine: { select: { batchId: true } } },
  });
  const batchIds = [...new Set(allocations.map((row) => row.batchLine.batchId))];

  const sourcingMessages = await tx.sourcingMessage.findMany({
    where: {
      organizationId,
      OR: [
        { enquiryId },
        ...(threadIds.length ? [{ threadId: { in: threadIds } }] : []),
        ...(batchIds.length ? [{ batchId: { in: batchIds } }] : []),
      ],
    },
    select: { id: true, status: true, outboundMessageId: true, batchId: true },
  });
  const sourcingMessageIds = ids(sourcingMessages);

  const relatedIds = [
    enquiryId,
    ...itemIds,
    ...quotationIds,
    ...supplierQuoteIds,
    ...approvalIds,
    ...messageIds,
    ...threadIds,
    ...sourcingMessageIds,
    ...batchIds,
  ];

  const outbound = await tx.outboundMessage.findMany({
    where: {
      organizationId,
      OR: [
        { relatedId: { in: relatedIds } },
        ...(sourcingMessages.some((row) => row.outboundMessageId)
          ? [{ id: { in: sourcingMessages.map((row) => row.outboundMessageId!).filter(Boolean) } }]
          : []),
      ],
    },
    select: { id: true, status: true },
  });

  // In-flight sends: refuse rather than race a provider call.
  const sendingSourcing = sourcingMessages.filter((row) => row.status === "SENDING");
  const sendingOutbound = outbound.filter((row) => row.status === "SENDING");
  const jobs = await tx.backgroundJob.findMany({
    where: {
      organizationId,
      OR: relatedIds.flatMap((id) => [{ payloadJson: { contains: id } }, { idempotencyKey: { contains: id } }]),
    },
    select: { id: true, status: true },
  });
  const processingJobs = jobs.filter((job) => job.status === "PROCESSING");
  if (sendingSourcing.length || sendingOutbound.length || processingJobs.length) {
    throw new DeleteRefused(
      "IN_FLIGHT",
      `${enquiry.publicRef} has work in progress right now (${processingJobs.length} running job(s), ${sendingSourcing.length + sendingOutbound.length} message(s) being sent). Try deleting it again in a minute.`,
    );
  }

  const removedJobs = jobs.length
    ? (await tx.backgroundJob.deleteMany({ where: { organizationId, id: { in: ids(jobs) } } })).count
    : 0;
  if (jobs.length) {
    await tx.assistantJobWatch.updateMany({
      where: { organizationId, jobId: { in: ids(jobs) }, status: "WATCHING" },
      data: { status: "CANCELLED" },
    });
    await tx.jobProgressEvent.deleteMany({ where: { organizationId, jobId: { in: ids(jobs) } } });
  }
  await tx.jobProgressEvent.deleteMany({ where: { organizationId, enquiryId } });

  const cancelOutboundIds = outbound.filter((row) => UNSENT_OUTBOUND_STATUSES.includes(row.status)).map((row) => row.id);
  const cancelledOutbound = cancelOutboundIds.length
    ? (await tx.outboundMessage.updateMany({
        where: { organizationId, id: { in: cancelOutboundIds }, status: { in: UNSENT_OUTBOUND_STATUSES } },
        data: {
          status: "CANCELLED",
          lastError: "Enquiry permanently deleted by the owner.",
          claimToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: null,
        },
      })).count
    : 0;

  const cancelSourcingIds = sourcingMessages
    .filter((row) => UNSENT_SOURCING_STATUSES.includes(row.status))
    .map((row) => row.id);
  const cancelledSourcingMessages = cancelSourcingIds.length
    ? (await tx.sourcingMessage.updateMany({
        where: { organizationId, id: { in: cancelSourcingIds }, status: { in: UNSENT_SOURCING_STATUSES } },
        data: { status: "CANCELLED", error: "Enquiry permanently deleted by the owner." },
      })).count
    : 0;
  // Sent/received sourcing messages stay as reply-correlation history; cancelled rows keep
  // their unique operation keys so the same operation cannot be queued again.

  // Shared batches: drop this enquiry's allocations; cancel a batch that has nothing left to serve.
  if (batchIds.length) {
    await tx.sourcingBatchLineAllocation.deleteMany({ where: { organizationId, enquiryId } });
    for (const batchId of batchIds) {
      const remaining = await tx.sourcingBatchLineAllocation.count({
        where: { organizationId, batchLine: { batchId } },
      });
      if (remaining === 0) {
        await tx.sourcingBatch.updateMany({
          where: { organizationId, id: batchId, status: { in: ["DRAFT", "QUEUED"] } },
          data: { status: "CANCELLED" },
        });
      }
    }
  }
  await tx.sourcingDemand.deleteMany({ where: { organizationId, enquiryId } });

  await tx.sourcingOutreachPlan.deleteMany({ where: { organizationId, enquiryId } });
  await tx.sourcingDiscoveryLine.deleteMany({ where: { organizationId, enquiryId } });
  await tx.sourcingCandidateEvidence.deleteMany({ where: { organizationId, enquiryId } });
  await tx.sourcingOfferVersion.deleteMany({ where: { organizationId, enquiryId } });
  await tx.sourcingAllocationPlan.deleteMany({ where: { organizationId, enquiryId } });
  await tx.sourcingBaseline.deleteMany({ where: { organizationId, enquiryId } });
  await tx.sourcingEvent.deleteMany({
    where: { organizationId, OR: [{ enquiryId }, ...(threadIds.length ? [{ threadId: { in: threadIds } }] : [])] },
  });
  if (threadIds.length) {
    await tx.supplierThreadLine.deleteMany({ where: { organizationId, threadId: { in: threadIds } } });
  }
  await tx.supplierThread.deleteMany({ where: { organizationId, enquiryId } });
  if (supplierQuoteIds.length) {
    await tx.supplierQuote.deleteMany({ where: { organizationId, id: { in: supplierQuoteIds } } });
  }
  if (approvalIds.length) {
    await tx.approval.deleteMany({ where: { organizationId, id: { in: approvalIds } } });
  }
  await tx.learningEvent.deleteMany({
    where: { organizationId, OR: [{ enquiryId }, ...(itemIds.length ? [{ enquiryItemId: { in: itemIds } }] : [])] },
  });

  // Inventory: release holds owned by this enquiry's lines or quotations.
  await tx.stockReservation.updateMany({
    where: {
      organizationId,
      status: { in: ["ACTIVE", "COMMITTED"] },
      OR: [
        ...(itemIds.length ? [{ enquiryItemId: { in: itemIds } }] : []),
        ...(quotationIds.length ? [{ quotationId: { in: quotationIds } }] : []),
      ].length
        ? [
            ...(itemIds.length ? [{ enquiryItemId: { in: itemIds } }] : []),
            ...(quotationIds.length ? [{ quotationId: { in: quotationIds } }] : []),
          ]
        : [{ id: "__none__" }],
    },
    data: { status: "RELEASED", releasedAt: new Date(), releaseReason: "ENQUIRY_DELETED" },
  });

  // Per-enquiry / per-record AppSetting keys, including hashed outreach grants whose value names the enquiry.
  const settingIds = [enquiryId, ...itemIds, ...quotationIds, ...messageIds, ...sourcingMessageIds, ...approvalIds];
  await tx.appSetting.deleteMany({
    where: {
      organizationId,
      OR: settingIds.flatMap((id) => [{ key: { endsWith: ":" + id } }, { key: { contains: ":" + id + ":" } }]),
    },
  });
  await tx.appSetting.deleteMany({
    where: {
      organizationId,
      key: { startsWith: "procurement." },
      OR: [enquiryId, ...messageIds].map((id) => ({ value: { contains: id } })),
    },
  });
  await tx.assistantPendingAction.updateMany({
    where: { organizationId, status: "PENDING", argsJson: { contains: enquiryId } },
    data: { status: "CANCELLED", error: "Enquiry permanently deleted by the owner." },
  });

  // Keep source messages as dedupe tombstones; never delete them.
  if (messageIds.length) {
    await tx.message.updateMany({
      where: { organizationId, id: { in: messageIds } },
      data: { enquiryId: null, processingStatus: "IGNORED", skipReason: ENQUIRY_DELETED_SKIP_REASON },
    });
  }
  await tx.attachment.updateMany({ where: { organizationId, enquiryId }, data: { enquiryId: null } });

  await tx.enquiry.delete({ where: { id: enquiryId } });

  return { ok: true, publicRef: enquiry.publicRef, cancelledOutbound, cancelledSourcingMessages, removedJobs };
}
