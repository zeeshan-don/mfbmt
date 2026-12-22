import { db } from "../db";
import { unaccountedStandardCharge } from "./standardChargeEvidence";
import { parseJson, stringifyJson } from "../json";
import { parseInboundBody } from "../email/inboundBody";
import { getMailboxConnection, isSplitMailboxMode } from "../email/mailboxes";
import { matchProduct, type EquivalenceRule } from "../inventory/matching";
import { parseFastenerSpecJson } from "../fasteners/spec";
import { parseIndustrialSpecJson } from "../catalog/industrialSpec";
import { sourcingNow } from "./clock";
import { parseSupplierReply, type SupplierReplyRow } from "./extract";
import { recordOfferPriceHistory } from "./priceMemory";
import { supervise, checkEvidenceCompleteness } from "../supervisor";
import { descriptionMatches } from "./discovery";
import { inboundAmendmentRequirements, proveAmendedPrice, type AmendmentPriceProof } from "./company-amendment-price-proof";
import { canonicalKeyForItem } from "../sourcing/consolidation";

export type BatchReplyInput = {
  provider: "GMAIL" | "MICROSOFT365" | "ZOHO_MAIL";
  externalMessageId: string;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  from: string;
  fromName?: string | null;
  subject?: string | null;
  body: string;
  bodyHtml?: string | null;
  receivedAt?: Date;
  /** Native mailbox receipt time only; never sender date or a poll-time fallback. */
  providerReceivedAt?: Date;
  mailboxRole?: string | null;
  mailboxAddress?: string | null;
  attachments?: Array<{ filename: string; buffer: Buffer }>;
};

export type BatchReplyResult = {
  handled: boolean;
  duplicate?: boolean;
  replyId?: string;
  status?: "MATCHED" | "NEEDS_REVIEW" | "UNMATCHED";
  threadId?: string;
  enquiryId?: string;
  batchId?: string;
  quotedLines?: number;
  declinedLines?: number;
  unresolvedLines?: number;
  ambiguous?: boolean;
  reason?: string;
};

export type BatchAllocationForReply = {
  demandId: string;
  enquiryId: string;
  enquiryItemId: string;
  quantity: number;
  unit: string;
};

export type BatchLineForReply = {
  id: string;
  lineNo: number;
  lineRef: string;
  canonicalKey: string;
  status: string;
  allocations: BatchAllocationForReply[];
};

export type BatchForReply = {
  id: string;
  organizationId: string;
  supplierId: string;
  supplierName: string;
  supplierEmail: string;
  correlationToken: string;
  lines: BatchLineForReply[];
};

function specFromItem(item: {
  description: string;
  category: string | null;
  brand: string | null;
  size: string | null;
  material: string | null;
  grade: string | null;
  pressureRating: string | null;
  schedule: string | null;
  standard: string | null;
  fastenerSpecJson: string | null;
  industrialSpecJson: string | null;
}) {
  return {
    description: item.description,
    category: item.category ?? undefined,
    brand: item.brand ?? undefined,
    size: item.size ?? undefined,
    material: item.material ?? undefined,
    grade: item.grade ?? undefined,
    pressureRating: item.pressureRating ?? undefined,
    schedule: item.schedule ?? undefined,
    standard: item.standard ?? undefined,
    fastenerSpec: parseFastenerSpecJson(item.fastenerSpecJson),
    industrialSpec: parseIndustrialSpecJson(item.industrialSpecJson),
  };
}

function evaluateRow(
  item: Parameters<typeof specFromItem>[0],
  row: SupplierReplyRow,
  equivalences: EquivalenceRule[],
) {
  const candidate = {
    description: row.description ?? item.description,
    category: item.category ?? undefined,
    brand: item.brand ?? undefined,
    size: row.size ?? item.size ?? undefined,
    material: row.material ?? item.material ?? undefined,
    grade: row.grade ?? item.grade ?? undefined,
    pressureRating: item.pressureRating ?? undefined,
    schedule: item.schedule ?? undefined,
    standard: row.standard ?? item.standard ?? undefined,
  };
  const match = matchProduct(specFromItem(item), candidate, { equivalences });
  const eligible = match.status === "EXACT" || match.status === "EQUIVALENT";
  const reason = eligible
    ? null
    : match.mismatches.length > 0
      ? match.mismatches.join("; ")
      : `Specification match is ${match.status}.`;
  return { status: match.status, eligible, reason };
}

function parseValidity(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function rowSignature(row: SupplierReplyRow): string {
  return JSON.stringify({
    declined: row.declined,
    unitPrice: row.unitPrice,
    currency: row.currency,
    availability: row.availability,
    leadTimeDays: row.leadTimeDays,
    validityDate: row.validityDate,
    moq: row.moq,
    material: row.material,
    grade: row.grade,
    size: row.size,
    standard: row.standard,
  });
}

export async function ingestBatchSupplierReply(input: BatchReplyInput & {
  batch: BatchForReply;
  method: string;
  from: string;
}, policy: { version: number }): Promise<BatchReplyResult> {
  const { batch, from, method } = input;
  const now = sourcingNow();
  const receivedAt = input.receivedAt ?? now;
  const organizationId = batch.organizationId;
  if (await isSplitMailboxMode()) {
    const procurement = await getMailboxConnection("PROCUREMENT");
    if (!procurement || procurement.status !== "CONNECTED" || procurement.provider !== input.provider || input.mailboxRole !== "PROCUREMENT" ||
        !input.mailboxAddress?.trim() || input.mailboxAddress.trim().toLowerCase() !== procurement.address.trim().toLowerCase()) {
      await supervise({
        organizationId,
        subjectType: "SourcingBatch",
        subjectId: batch.id,
        checkType: "message.batch_wrong_mailbox",
        status: "WARN",
        inputs: { externalMessageId: input.externalMessageId, mailboxRole: input.mailboxRole ?? null },
        output: { applied: false },
        decision: "ISOLATE_FOR_REVIEW",
      });
      return { handled: true, status: "NEEDS_REVIEW", batchId: batch.id, reason: "The reply did not arrive in the active Procurement inbox and was not applied." };
    }
  }
  const activeBatch = await db.sourcingBatch.findUnique({ where: { id: batch.id }, select: { status: true } });
  if (activeBatch?.status !== "SENT" && activeBatch?.status !== "RESPONDING") {
    return { handled: true, status: "NEEDS_REVIEW", batchId: batch.id, reason: "This consolidated request is not accepting automatic replies." };
  }

  const supplier = await db.supplier.findUnique({
    where: { id: batch.supplierId },
    select: { id: true, name: true, email: true, status: true, doNotContact: true, bouncedAt: true, contacts: { select: { email: true } } },
  });
  if (!supplier) return { handled: true, status: "NEEDS_REVIEW", batchId: batch.id, reason: "Supplier record not found." };
  const allowedEmails = new Set(
    [supplier.email, batch.supplierEmail, ...supplier.contacts.map((contact) => contact.email)]
      .filter((email): email is string => Boolean(email))
      .map((email) => email.trim().toLowerCase()),
  );
  const excluded = await db.excludedContact.findMany({ select: { identifier: true } });
  const excludedSet = new Set(excluded.map((row) => row.identifier.toLowerCase()));
  if (!allowedEmails.has(from) || excludedSet.has(from) || supplier.doNotContact || supplier.status === "BLOCKED" || supplier.bouncedAt) {
    await db.sourcingEvent.create({
      data: {
        enquiryId: batch.lines[0]?.allocations[0]?.enquiryId ?? null,
        type: "reply.sender_mismatch",
        payloadJson: stringifyJson({
          batchId: batch.id,
          from,
          expected: batch.supplierEmail,
          method,
          excluded: excludedSet.has(from),
        }),
      },
    }).catch(() => undefined);
    await supervise({
      organizationId,
      subjectType: "SourcingBatch",
      subjectId: batch.id,
      checkType: "message.sender_identity",
      status: "FAIL",
      inputs: { from, method, externalMessageId: input.externalMessageId },
      output: { allowed: false, expectedEmail: batch.supplierEmail },
      decision: "ISOLATE_FOR_REVIEW",
    });
    return {
      handled: true,
      status: "NEEDS_REVIEW",
      batchId: batch.id,
      reason: "The sender does not match the verified supplier contact for this RFQ. Commercial data was not applied.",
    };
  }

  const inbound = await parseInboundBody({ plain: input.body, html: input.bodyHtml });
  const parsed = await parseSupplierReply({
    body: input.body,
    bodyHtml: input.bodyHtml ?? null,
    attachments: input.attachments,
    now,
  });
  const operationKey = `reply:${input.provider}:${input.externalMessageId}`;
  const existingInbound = await db.sourcingMessage.findUnique({
    where: { organizationId_operationKey: { organizationId, operationKey } },
  });
  if (existingInbound) {
    const existingDecision = parseJson<{ processingStatus?: string }>(existingInbound.decisionJson, {});
    if (!existingDecision.processingStatus || existingDecision.processingStatus === "COMPLETE") {
      return {
        handled: true,
        duplicate: true,
        status: "MATCHED",
        batchId: batch.id,
        enquiryId: batch.lines[0]?.allocations[0]?.enquiryId,
        reason: "Reply was already ingested.",
      };
    }
  }
  const inboundMessage =
    existingInbound ??
    (await db.sourcingMessage.create({
      data: {
        enquiryId: batch.lines[0]?.allocations[0]?.enquiryId ?? "",
        threadId: null,
        batchId: batch.id,
        kind: "REPLY",
        round: 1,
        operationKey,
        status: "RECEIVED",
        recipient: from,
        subject: input.subject ?? null,
        body: inbound.text || input.body,
        attachmentsJson: stringifyJson((input.attachments ?? []).map((file) => ({ filename: file.filename, size: file.buffer.length }))),
        mailboxRole: input.mailboxRole ?? null,
        senderAddress: from,
        receivedAt,
        decisionJson: stringifyJson({
          correlationMethod: method,
          provider: input.provider,
          externalMessageId: input.externalMessageId,
          providerThreadId: input.providerThreadId ?? null,
          internetMessageId: input.internetMessageId ?? null,
          inReplyTo: input.inReplyTo ?? null,
          mailboxRole: input.mailboxRole ?? null,
          mailboxAddress: input.mailboxAddress ?? null,
          parsedRows: parsed.rows.length,
          declaredLineCount: parsed.declaredLineCount,
          replaceAll: parsed.replaceAll,
          currency: parsed.currency,
          batchId: batch.id,
          processingStatus: "PENDING",
          simulatedClock: now.toISOString(),
        }),
      },
    }));

  let legacyReply = await db.supplierEmailReply.findFirst({
    where: { organizationId, provider: input.provider, externalMessageId: input.externalMessageId },
  });
  if (!legacyReply) {
    legacyReply = await db.supplierEmailReply.create({
      data: {
        organizationId,
        supplierId: batch.supplierId,
        externalMessageId: input.externalMessageId,
        provider: input.provider,
        providerThreadId: input.providerThreadId ?? null,
        internetMessageId: input.internetMessageId ?? null,
        inReplyTo: input.inReplyTo ?? null,
        referencesHeader: input.references ?? null,
        fromAddress: from,
        mailboxRole: input.mailboxRole ?? null,
        mailboxAddress: input.mailboxAddress ?? null,
        fromName: input.fromName ?? null,
        subject: input.subject ?? null,
        bodySummary: (inbound.text || input.body).slice(0, 1200),
        bodyTablesJson: inbound.tables.length > 0 ? stringifyJson(inbound.tables) : null,
        attachmentsJson: stringifyJson((input.attachments ?? []).map((file) => ({ filename: file.filename, size: file.buffer.length }))),
        extractedJson: stringifyJson({
          rows: parsed.rows,
          currency: parsed.currency,
          validityDate: parsed.validityDate,
          leadTimeDays: parsed.leadTimeDays,
          expressLeadTimeDays: parsed.expressLeadTimeDays,
          expressSurcharge: parsed.expressSurcharge,
          freightPerShipment: parsed.freightPerShipment,
          replaceAll: parsed.replaceAll,
          declaredLineCount: parsed.declaredLineCount,
        }),
        extractionStatus: "EXTRACTED",
        matchingStatus: "MATCHED",
        reviewStatus: "PENDING",
        correlationJson: stringifyJson({
          method,
          batchId: batch.id,
          correlationToken: batch.correlationToken,
          senderVerified: true,
          providerReceivedAt: input.providerReceivedAt && Number.isFinite(input.providerReceivedAt.getTime()) &&
            input.providerReceivedAt.getTime() === receivedAt.getTime() && input.providerReceivedAt.getTime() > 0 &&
            input.providerReceivedAt.getTime() <= now.getTime() ? input.providerReceivedAt.toISOString() : null,
          allowedEmails: [...allowedEmails],
        }),
        receivedAt,
        processedAt: now,
      },
    });
  }

  const itemIds = [...new Set(batch.lines.flatMap((line) => line.allocations.map((allocation) => allocation.enquiryItemId)))];
  const items = await db.enquiryItem.findMany({ where: { id: { in: itemIds } } });
  const itemById = new Map(items.map((item) => [item.id, item]));
  const demandIds = [...new Set(batch.lines.flatMap((line) => line.allocations.map((allocation) => allocation.demandId)))];
  const demands = await db.sourcingDemand.findMany({ where: { id: { in: demandIds } } });
  const demandById = new Map(demands.map((demand) => [demand.id, demand]));
  const allocations = batch.lines.flatMap((line) =>
    line.allocations.map((allocation) => ({
      line,
      allocation,
      lineRef: line.lineRef,
      demand: demandById.get(allocation.demandId),
    })),
  );
  const equivalenceRows = await db.materialEquivalence.findMany({ where: { isActive: true } });
  const equivalences: EquivalenceRule[] = equivalenceRows.map((rule) => ({
    requestedMaterial: rule.requestedMaterial,
    offeredMaterial: rule.offeredMaterial,
    requestedGrade: rule.requestedGrade ?? "",
    offeredGrade: rule.offeredGrade ?? "",
  }));

  const linesByNo = new Map(batch.lines.map((line) => [line.lineNo, line]));
  const rowsByLine = new Map<number, SupplierReplyRow[]>();
  const ignoredRows: Array<{ lineNo: number | null; sourceRef: string; reason: string }> = [];
  for (const row of parsed.rows) {
    const text = `${row.lineNo ?? ""} ${row.description ?? ""} ${row.notes ?? ""} ${row.sourceRef ?? ""}`;
    let target = row.lineNo != null ? linesByNo.get(row.lineNo) ?? null : null;
    // Missing identifiers: match by opaque line reference or product description.
    if (!target) {
      const lower = text.toLowerCase();
      target =
        batch.lines.find((line) => lower.includes(line.lineRef.toLowerCase())) ??
        batch.lines.find((line) => {
          const item = itemById.get(line.allocations[0]?.enquiryItemId ?? "");
          const wanted = item?.description ?? "";
          const offered = row.description ?? "";
          return offered.trim().length > 0 && descriptionMatches(wanted, offered) >= 0.6;
        }) ??
        null;
    }
    if (!target) {
      // A single unassigned row for a single-line batch is unambiguous only
      // when the batch has one line.
      if (batch.lines.length === 1 && parsed.rows.length === 1) target = batch.lines[0];
    }
    if (!target) {
      ignoredRows.push({
        lineNo: row.lineNo,
        sourceRef: row.sourceRef,
        reason: "Row could not be matched to an active consolidated RFQ line.",
      });
      continue;
    }
    const list = rowsByLine.get(target.lineNo) ?? [];
    list.push(row);
    rowsByLine.set(target.lineNo, list);
  }

  let quotedLines = 0;
  let declinedLines = 0;
  let unresolvedLines = 0;
  const ambiguousReasons: string[] = [];
  const batchLineStatus = new Map<string, string>();
  const stale = await db.sourcingOfferVersion.groupBy({
    by: ["batchLineId"],
    where: { batchId: batch.id, sourceReplyId: { not: legacyReply.id }, receivedAt: { gt: receivedAt } },
  });
  const staleLineIds = new Set(stale.map((entry) => entry.batchLineId));
  const staleLineNumbers: number[] = [];
  const revision = await inboundAmendmentRequirements(batch.id);
  const replyBinding = parseJson<Record<string,unknown>>(legacyReply.correlationJson, {});
  const storedNative = legacyReply.matchingStatus === "MATCHED" && legacyReply.supplierId === supplier.id &&
    replyBinding.senderVerified === true && replyBinding.batchId === batch.id && replyBinding.correlationToken === batch.correlationToken
    ? replyBinding.providerReceivedAt : null;
  const unprovenAmendmentLines: number[] = [];

  for (const line of batch.lines) {
    const rows = rowsByLine.get(line.lineNo) ?? [];
    let amendmentPriceProof: AmendmentPriceProof | null = null;
    if (revision.unknown || revision.byLine.has(line.id)) {
      amendmentPriceProof = rows.length === 1 && !revision.unknown ? proveAmendedPrice(revision.byLine.get(line.id), rows[0], line,
        legacyReply.receivedAt, storedNative, legacyReply.inReplyTo, true) : null;
      if (!amendmentPriceProof) {
        if (rows.length || parsed.replaceAll) unprovenAmendmentLines.push(line.lineNo);
        continue; // Never replace a proven revised offer (even with an unscoped decline or empty replacement).
      }
    }
    if (staleLineIds.has(line.id)) {
      if (rows.length > 0 || parsed.replaceAll) staleLineNumbers.push(line.lineNo);
      continue;
    }
    const allocationEntries = allocations.filter((entry) => entry.line.id === line.id);
    if (rows.length === 0) {
      // Partial reply: only reported lines change. A declared complete
      // replacement that omits a line withdraws it without inventing a price.
      const completeReplacement =
        parsed.replaceAll &&
        parsed.declaredLineCount != null &&
        parsed.declaredLineCount === batch.lines.length;
      if (completeReplacement) {
        for (const entry of allocationEntries) {
          await createBatchOfferVersion({
            entry,
            item: itemById.get(entry.allocation.enquiryItemId),
            demand: demandById.get(entry.allocation.demandId),
            row: null,
            responseStatus: "NO_BID",
            reason: "Omitted from a complete replacement offer.",
            supersede: true,
            parsedValidity: parsed.validityDate,
            parsedCurrency: parsed.currency,
            legacyReplyId: legacyReply.id,
            inboundMessageId: inboundMessage.id,
            input,
            receivedAt,
            now,
            supplierName: supplier.name,
            batch,
            equivalences,
            method,
            policyVersion: policy.version,
          });
        }
        batchLineStatus.set(line.id, "DECLINED");
        declinedLines += 1;
      }
      continue;
    }
    const distinct = new Map<string, SupplierReplyRow>();
    for (const row of rows) distinct.set(rowSignature(row), row);
    if (distinct.size > 1) {
      ambiguousReasons.push(`Line ${line.lineNo} appears more than once with conflicting values.`);
      for (const entry of allocationEntries) {
        await createBatchOfferVersion({
          entry,
          item: itemById.get(entry.allocation.enquiryItemId),
          demand: demandById.get(entry.allocation.demandId),
          row: rows[0],
          responseStatus: "UNRESOLVED",
          reason: `Line ${line.lineNo} has conflicting duplicate rows in the reply.`,
          supersede: false,
          parsedValidity: parsed.validityDate,
          parsedCurrency: parsed.currency,
          legacyReplyId: legacyReply.id,
          inboundMessageId: inboundMessage.id,
          input,
          receivedAt,
          now,
          supplierName: supplier.name,
          batch,
          equivalences,
          method,
          policyVersion: policy.version,
        });
      }
      unresolvedLines += 1;
      batchLineStatus.set(line.id, "PARTIAL");
      continue;
    }
    const row = rows[0];
    if (row.declined) {
      for (const entry of allocationEntries) {
        await createBatchOfferVersion({
          entry,
          item: itemById.get(entry.allocation.enquiryItemId),
          demand: demandById.get(entry.allocation.demandId),
          row,
          responseStatus: "DECLINED",
          amendmentPriceProof,
          reason: row.notes ?? "Supplier declined this line.",
          supersede: true,
          parsedValidity: parsed.validityDate,
          parsedCurrency: parsed.currency,
          legacyReplyId: legacyReply.id,
          inboundMessageId: inboundMessage.id,
          input,
          receivedAt,
          now,
          supplierName: supplier.name,
          batch,
          equivalences,
          method,
          policyVersion: policy.version,
        });
      }
      declinedLines += 1;
      batchLineStatus.set(line.id, "DECLINED");
      continue;
    }
    if (row.ambiguous || row.unitPrice == null || row.unitPrice <= 0) {
      const reason = row.validityIssue
        ? `Line ${line.lineNo}: ${row.validityIssue}`
        : `Line ${line.lineNo} is ambiguous or has no usable unit price.`;
      ambiguousReasons.push(reason);
      for (const entry of allocationEntries) {
        await createBatchOfferVersion({
          entry,
          item: itemById.get(entry.allocation.enquiryItemId),
          demand: demandById.get(entry.allocation.demandId),
          row,
          responseStatus: "UNRESOLVED",
          reason,
          supersede: false,
          parsedValidity: parsed.validityDate,
          parsedCurrency: parsed.currency,
          legacyReplyId: legacyReply.id,
          inboundMessageId: inboundMessage.id,
          input,
          receivedAt,
          now,
          supplierName: supplier.name,
          batch,
          equivalences,
          method,
          policyVersion: policy.version,
        });
      }
      unresolvedLines += 1;
      batchLineStatus.set(line.id, "PARTIAL");
      continue;
    }
    for (const entry of allocationEntries) {
      await createBatchOfferVersion({
        entry,
        item: itemById.get(entry.allocation.enquiryItemId),
        demand: demandById.get(entry.allocation.demandId),
        row,
        responseStatus: "QUOTED",
        amendmentPriceProof,
        reason: null,
        supersede: true,
        parsedValidity: parsed.validityDate,
        parsedCurrency: parsed.currency,
        legacyReplyId: legacyReply.id,
        inboundMessageId: inboundMessage.id,
        input,
        receivedAt,
        now,
        supplierName: supplier.name,
        batch,
        equivalences,
        method,
        policyVersion: policy.version,
      });
      if (entry.demand && ["BATCHED", "ESTIMATED", "RESERVED", "CONFIRMED", "UNRESOLVED"].includes(entry.demand.status)) {
        await db.sourcingDemand.update({ where: { id: entry.demand.id }, data: { status: "QUOTED" } });
      }
    }
    quotedLines += 1;
    batchLineStatus.set(line.id, "QUOTED");
  }

  for (const [lineId, status] of batchLineStatus) {
    await db.sourcingBatchLine.update({ where: { id: lineId }, data: { status } });
  }
  const ambiguous = ambiguousReasons.length > 0 || ignoredRows.length > 0;
  const updated = await db.sourcingBatch.updateMany({
    where: { id: batch.id, status: { in: ["SENT", "RESPONDING"] } },
    data: { status: "RESPONDING" },
  });
  if (updated.count !== 1) {
    return { handled: true, status: "NEEDS_REVIEW", batchId: batch.id, reason: "The consolidated request changed during reply processing." };
  }
  const decisionJson = {
    ...parseJson<Record<string, unknown>>(inboundMessage.decisionJson, {}),
    processingStatus: "COMPLETE",
    quotedLines,
    declinedLines,
    unresolvedLines,
    ambiguousReasons,
    ignoredRows,
    staleLineNumbers, unprovenAmendmentLines,
    completedAt: sourcingNow().toISOString(),
  };
  await db.sourcingMessage.update({ where: { id: inboundMessage.id }, data: { decisionJson: stringifyJson(decisionJson) } });
  if (ambiguous) {
    await db.supplierEmailReply.update({
      where: { id: legacyReply.id },
      data: {
        matchingStatus: "NEEDS_REVIEW",
      },
    });
  }
  await db.sourcingEvent.create({
    data: {
      enquiryId: batch.lines[0]?.allocations[0]?.enquiryId ?? null,
      type: "reply.batch_ingested",
      payloadJson: stringifyJson({
        batchId: batch.id,
        replyId: legacyReply.id,
        inboundMessageId: inboundMessage.id,
        quotedLines,
        declinedLines,
        unresolvedLines,
        ambiguousReasons,
        ignoredRows,
        correlationMethod: method,
        senderVerified: true,
        parsedRows: parsed.rows.length,
      }),
    },
  }).catch(() => undefined);
  await supervise({
    organizationId,
    subjectType: "SourcingBatch",
    subjectId: batch.id,
    checkType: "message.reply_correlation",
    status: ambiguous ? "WARN" : "PASS",
    inputs: { from, method, externalMessageId: input.externalMessageId },
    output: { quotedLines, declinedLines, unresolvedLines, ambiguousReasons, ignoredRows },
    evidence: { parsedRows: parsed.rows.length, sourceRefs: parsed.rows.map((row) => row.sourceRef).slice(0, 20) },
    decision: ambiguous ? "REVIEW_AMBIGUOUS_LINES" : "APPLY_VERIFIED_REPLY",
  });
  const evidenceCheck = checkEvidenceCompleteness({
    claims: parsed.rows
      .filter((row) => row.unitPrice != null)
      .map((row) => ({ label: `Line ${row.lineNo ?? "?"} price`, evidence: row.sourceRef })),
  });
  await supervise({
    organizationId,
    subjectType: "SourcingBatch",
    subjectId: batch.id,
    checkType: "message.price_provenance",
    status: evidenceCheck.status === "PASS" ? "PASS" : "WARN",
    inputs: { pricedRows: parsed.rows.filter((row) => row.unitPrice != null).length },
    output: { missingEvidence: evidenceCheck.missing },
  });
  return {
    handled: true,
    replyId: legacyReply.id,
    status: "MATCHED",
    batchId: batch.id,
    enquiryId: batch.lines[0]?.allocations[0]?.enquiryId,
    quotedLines,
    declinedLines,
    unresolvedLines,
    ambiguous,
  };
}

async function createBatchOfferVersion(args: {
  entry: {
    line: BatchLineForReply;
    allocation: BatchAllocationForReply;
    demand?: { organizationId: string; canonicalKey: string; normalizedSpecJson: string; status: string; enquiryId: string } | null;
  };
  item: Awaited<ReturnType<typeof db.enquiryItem.findUnique>> | undefined;
  demand: Awaited<ReturnType<typeof db.sourcingDemand.findUnique>> | undefined;
  row: SupplierReplyRow | null;
  responseStatus: "QUOTED" | "DECLINED" | "NO_BID" | "UNRESOLVED";
  reason: string | null;
  supersede: boolean;
  amendmentPriceProof?: AmendmentPriceProof | null;
  parsedValidity: string | null;
  parsedCurrency: string | null;
  legacyReplyId: string;
  inboundMessageId: string;
  input: BatchReplyInput;
  receivedAt: Date;
  now: Date;
  supplierName: string;
  batch: { id: string; supplierId: string; correlationToken: string };
  equivalences: EquivalenceRule[];
  method: string;
  policyVersion: number;
}): Promise<void> {
  const { entry, item, demand, row, responseStatus } = args;
  if (!item) return;
  // Resumable ingestion: the same reply can be replayed after a crash without
  // creating duplicate offer versions for lines already processed.
  const existingForReply = await db.sourcingOfferVersion.findFirst({
    where: {
      batchId: args.batch.id,
      batchLineId: entry.line.id,
      enquiryItemId: item.id,
      sourceReplyId: args.legacyReplyId,
    },
    orderBy: { version: "desc" },
  });
  if (existingForReply) return;

  const prior = await db.sourcingOfferVersion.findMany({
    where: { batchId: args.batch.id, batchLineId: entry.line.id, enquiryItemId: item.id },
    orderBy: { version: "desc" },
  });
  const nextVersion = (prior[0]?.version ?? 0) + 1;
  const match = row
    ? evaluateRow(item, row, args.equivalences)
    : { status: "UNKNOWN", eligible: false, reason: args.reason ?? "No response for this line." };
  const validityDate = row ? parseValidity(row.validityIssue ? null : row.validityDate ?? args.parsedValidity) : parseValidity(args.parsedValidity);
  const currency = row?.currency ?? args.parsedCurrency ?? null;
  const unitPrice = row?.unitPrice ?? null;
  const priceBasis = row?.priceBasis ?? "UNKNOWN";
  const standardChargeIssue=unaccountedStandardCharge(priceBasis,row?.standardCharges);
  const freightPerShipment = row?.freightPerShipment ?? null;
  const leadTimeDays = row?.leadTimeDays ?? null;
  const expressLeadTimeDays = row?.expressLeadTimeDays ?? null;
  const expressSurcharge = row?.expressSurcharge ?? null;
  let eligible = responseStatus === "QUOTED" && match.eligible;
  let exclusionReason = responseStatus === "QUOTED" ? match.reason : args.reason;
  if (responseStatus === "QUOTED") {
    if (standardChargeIssue) {
      eligible = false;
      exclusionReason = standardChargeIssue;
    } else if (unitPrice == null || unitPrice <= 0) {
      eligible = false;
      exclusionReason = "Unit price is missing or invalid.";
    } else if (!currency) {
      eligible = false;
      exclusionReason = "Currency is not stated.";
    } else if (priceBasis === "EX_WORKS" && (freightPerShipment == null || freightPerShipment <= 0)) {
      eligible = false;
      exclusionReason = "Ex-works price has no stated freight per shipment.";
    } else if (priceBasis !== "DELIVERED" && priceBasis !== "EX_WORKS") {
      eligible = false;
      exclusionReason = "The supplier did not say whether freight is included in the unit price.";
    } else if (!validityDate) {
      eligible = false;
      exclusionReason = "Offer validity date is not stated.";
    } else if (validityDate.getTime() < args.now.getTime()) {
      eligible = false;
      exclusionReason = "Offer has expired.";
    } else if (leadTimeDays == null) {
      eligible = false;
      exclusionReason = "Delivery lead time is not stated.";
    }
  }
  // A revised row that cannot be used commercially must not evict the prior proven price.
  const preserveRevised = Boolean(args.amendmentPriceProof && responseStatus === "QUOTED" && !eligible);
  if (args.supersede && responseStatus !== "UNRESOLVED" && !preserveRevised) {
    await db.sourcingOfferVersion.updateMany({
      where: { batchId: args.batch.id, batchLineId: entry.line.id, enquiryItemId: item.id, status: "VALID" },
      data: { status: "SUPERSEDED" },
    });
  }
  const version = await db.sourcingOfferVersion.create({
    data: {
      enquiryId: demand?.enquiryId ?? entry.allocation.enquiryId,
      enquiryItemId: item.id,
      threadId: `batch:${args.batch.id}`,
      supplierId: args.batch.supplierId,
      supplierName: args.supplierName,
      version: nextVersion,
      status: responseStatus === "UNRESOLVED" || preserveRevised ? "SUPERSEDED" : "VALID",
      responseStatus,
      unitPrice: unitPrice != null ? unitPrice : null,
      currency,
      priceBasis,
      quantityAvailable: args.amendmentPriceProof ? args.amendmentPriceProof.capacity : row?.availability ?? row?.quantity ?? null,
      moq: row?.moq ?? null,
      packSize: row?.packSize ?? null,
      leadTimeDays,
      expressLeadTimeDays,
      expressSurchargePerShipment: expressSurcharge,
      freightPerShipment,
      validityDate,
      offeredDescription: row?.description ?? null,
      offeredMaterial: row?.material ?? null,
      offeredGrade: row?.grade ?? null,
      offeredSize: row?.size ?? null,
      offeredStandard: row?.standard ?? null,
      offeredCertificates: /certificate/i.test(row?.notes ?? "") ? row?.notes ?? null : null,
      offeredWarranty: /warrant/i.test(row?.notes ?? "") ? row?.notes ?? null : null,
      batchId: args.batch.id,
      batchLineId: entry.line.id,
      matchStatus: match.status,
      eligible,
      exclusionReason,
      sourceReplyId: args.legacyReplyId,
      evidenceJson: stringifyJson({
        sourceRef: row?.sourceRef ?? "No row",
        amendmentPriceProof: args.amendmentPriceProof ?? null,
        batchId: args.batch.id,
        batchLineId: entry.line.id,
        lineNo: entry.line.lineNo,
        lineRef: entry.line.lineRef,
        correlationMethod: args.method,
        replyMessageId: args.inboundMessageId,
        externalMessageId: args.input.externalMessageId,
        provider: args.input.provider,
        attachmentNames: (args.input.attachments ?? []).map((file) => file.filename),
        receivedAt: args.receivedAt.toISOString(),
        matchReason: match.reason,
        expressFee: row?.expressFee ?? null,
        standardCharges: row?.standardCharges ?? [],
        quoteWideExw: row?.quoteWideExw ?? null,
        quoteWideSingleShipment: row?.quoteWideSingleShipment ?? null,
        standardChargeIssue,
        notes: row?.notes ?? null,
      }),
      receivedAt: args.receivedAt,
    },
  });
  // Mirror into legacy SupplierOffer for existing UI and PO conversion.
  await db.supplierOffer.create({
    data: {
      organizationId: demand?.organizationId ?? (await db.enquiry.findUnique({ where: { id: entry.allocation.enquiryId }, select: { organizationId: true } }))?.organizationId ?? "__unset__",
      enquiryItemId: item.id,
      supplierId: args.batch.supplierId,
      supplierName: args.supplierName,
      productTitle: row?.description ?? item.description,
      matchStatus: match.status,
      unitPrice,
      currency,
      quantityAvailable: args.amendmentPriceProof ? args.amendmentPriceProof.capacity : row?.availability ?? row?.quantity ?? null,
      moq: row?.moq ?? null,
      shippingCost: freightPerShipment,
      leadTimeDays,
      validityDate,
      status: "QUOTE_RECEIVED",
      sourceType: "SUPPLIER_QUOTE",
      quotedAt: args.receivedAt,
      quoteRef: args.legacyReplyId,
      verificationStatus: "UNVERIFIED",
      isEligible: eligible,
      ineligibilityReason: exclusionReason,
      evidenceJson: stringifyJson({
        sourcingOfferVersionId: version.id,
        batchId: args.batch.id,
        batchLineId: entry.line.id,
        sourceRef: row?.sourceRef ?? null,
      }),
      offeredSpecJson: stringifyJson({
        material: row?.material ?? null,
        grade: row?.grade ?? null,
        size: row?.size ?? null,
        standard: row?.standard ?? null,
      }),
      offerSource: "INDEPENDENT",
      version: nextVersion,
      sourcingOfferVersionId: version.id,
    },
  }).catch(() => undefined);

  if (responseStatus === "QUOTED" && unitPrice != null && !standardChargeIssue && priceBasis!=="EX_WORKS") {
    const canonical =
      demand?.canonicalKey ??
      canonicalKeyForItem({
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
        fastenerSpecJson: item.fastenerSpecJson,
      }).key;
    await recordOfferPriceHistory({
      organizationId: demand?.organizationId ?? "__unset__",
      canonicalKey: canonical,
      description: item.description,
      specsJson: demand?.normalizedSpecJson ?? "{}",
      supplierId: args.batch.supplierId,
      supplierName: args.supplierName,
      sourceOfferVersionId: version.id,
      batchId: args.batch.id,
      batchLineId: entry.line.id,
      enquiryId: entry.allocation.enquiryId,
      enquiryItemId: item.id,
      unitPrice,
      previousPrice: prior[0]?.unitPrice == null ? null : Number(prior[0].unitPrice),
      currency,
      quantity: entry.allocation.quantity,
      moq: row?.moq ?? null,
      freightPerShipment,
      validityDate,
      receivedAt: args.receivedAt,
      evidence: {
        sourceReplyId: args.legacyReplyId,
        externalMessageId: args.input.externalMessageId,
        sourceRef: row?.sourceRef ?? null,
        attachmentNames: (args.input.attachments ?? []).map((file) => file.filename),
        offeredPrice: unitPrice,
        currency,
        matchStatus: match.status,
        eligible,
      },
    }).catch(() => undefined);
  }
}
