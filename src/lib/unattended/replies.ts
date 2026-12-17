import { db } from "../db";
import { writeAudit } from "../audit";
import { parseJson, stringifyJson } from "../json";
import { parseInboundBody } from "../email/inboundBody";
import { matchProduct, type EquivalenceRule } from "../inventory/matching";
import { parseFastenerSpecJson } from "../fasteners/spec";
import { parseIndustrialSpecJson } from "../catalog/industrialSpec";
import { sourcingNow } from "./clock";
import { parseSupplierReply, type SupplierReplyRow } from "./extract";
import { enqueueUnattendedMessage, dispatchPendingForEnquiry } from "./planning";
import { outreachPermission, negotiationPermission, type SourcingPolicyRecord } from "./policy";

export type UnattendedReplyInput = {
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
  attachments?: Array<{ filename: string; buffer: Buffer }>;
};

export type UnattendedReplyResult = {
  handled: boolean;
  duplicate?: boolean;
  replyId?: string;
  status?: "MATCHED" | "NEEDS_REVIEW" | "UNMATCHED";
  quoteId?: string | null;
  offerId?: string | null;
  reason?: string;
  threadId?: string;
  enquiryId?: string;
  quotedLines?: number;
  declinedLines?: number;
  unresolvedLines?: number;
  ambiguous?: boolean;
};

const CORRELATION_PATTERN = /\[?ARGUS-RFQ:([a-f0-9]{16,64})\]?/gi;

function extractArgusTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  const tokens = new Set<string>();
  for (const match of text.matchAll(CORRELATION_PATTERN)) {
    if (match[1]) tokens.add(match[1].toLowerCase());
  }
  return [...tokens];
}

function loadPolicy(row: NonNullable<Awaited<ReturnType<typeof db.sourcingPolicy.findFirst>>>): SourcingPolicyRecord {
  return {
    ...row,
    maxOrderValueAed: row.maxOrderValueAed == null ? null : Number(row.maxOrderValueAed),
    maxEnquiryExposureAed: row.maxEnquiryExposureAed == null ? null : Number(row.maxEnquiryExposureAed),
  } as unknown as SourcingPolicyRecord;
}

async function findThreadForReply(input: UnattendedReplyInput): Promise<{
  thread: Awaited<ReturnType<typeof db.supplierThread.findFirst>>;
  method: string;
} | null> {
  const tokens = extractArgusTokens(`${input.subject ?? ""}\n${input.body ?? ""}`);
  if (tokens.length > 0) {
    const matches = await db.supplierThread.findMany({
      where: { correlationToken: { in: tokens } },
    });
    if (matches.length === 1) return { thread: matches[0], method: "CORRELATION_TOKEN" };
    if (matches.length > 1) return { thread: null, method: "AMBIGUOUS_TOKEN" };
  }
  if (input.providerThreadId) {
    const matches = await db.supplierThread.findMany({ where: { providerThreadId: input.providerThreadId } });
    if (matches.length === 1) return { thread: matches[0], method: "PROVIDER_THREAD" };
  }
  const headerIds = [input.inReplyTo, input.references]
    .flatMap((value) => (value ?? "").split(/[\s,<>]+/))
    .map((value) => value.trim())
    .filter((value) => value.length > 3);
  if (headerIds.length > 0) {
    const sent = await db.sourcingMessage.findMany({
      where: { providerMessageId: { in: headerIds }, status: "SENT" },
      select: { threadId: true },
    });
    const threadIds = [...new Set(sent.map((row) => row.threadId).filter((id): id is string => Boolean(id)))];
    if (threadIds.length === 1) {
      const thread = await db.supplierThread.findUnique({ where: { id: threadIds[0] } });
      if (thread) return { thread, method: "IN_REPLY_TO" };
    }
  }
  return null;
}

function normalizeField(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function buildRequestedSpec(item: {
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

function evaluateRowMatch(
  item: Parameters<typeof buildRequestedSpec>[0],
  row: SupplierReplyRow,
  equivalences: EquivalenceRule[],
): { status: string; eligible: boolean; reason: string | null; statedFields: Record<string, string> } {
  const requested = buildRequestedSpec(item);
  const statedFields: Record<string, string> = {};
  if (row.material) statedFields.material = row.material;
  if (row.grade) statedFields.grade = row.grade;
  if (row.size) statedFields.size = row.size;
  if (row.standard) statedFields.standard = row.standard;
  // A supplier quoting a line reference without restating a specification is
  // treated as quoting the requested scope. Stated deviations are compared
  // strictly and never overwritten with the requested value.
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
    // Do not copy the requested structured spec onto the offer. The matcher
    // derives the offered spec from the supplier-stated row fields so a
    // stated deviation (for example SS304 for an SS316 line) is detected.
  };
  const match = matchProduct(requested, candidate, { equivalences });
  const eligible = match.status === "EXACT" || match.status === "EQUIVALENT";
  const reason = eligible
    ? null
    : match.mismatches.length > 0
      ? match.mismatches.join("; ")
      : `Specification match is ${match.status}${match.missing.length > 0 ? ` (missing ${match.missing.join(", ")})` : ""}.`;
  return { status: match.status, eligible, reason, statedFields };
}

function parseValidity(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function ingestUnattendedSupplierReply(
  input: UnattendedReplyInput,
): Promise<UnattendedReplyResult | null> {
  const policyRow = await db.sourcingPolicy.findFirst();
  if (!policyRow) return null;
  const policy = loadPolicy(policyRow);
  const from = input.from.trim().toLowerCase();
  const found = await findThreadForReply(input);
  if (!found) return null;
  if (!found.thread) {
    // Ambiguous correlation token: never guess. Let the legacy review path keep
    // the message for the owner.
    return null;
  }
  const thread = found.thread;
  const now = sourcingNow();
  const receivedAt = input.receivedAt ?? now;

  // Durable inbound ledger row. The unique operation key makes mailbox replays
  // idempotent before any offer version is written.
  const operationKey = `reply:${input.provider}:${input.externalMessageId}`;
  const existingInbound = await db.sourcingMessage.findUnique({
    where: { organizationId_operationKey: { organizationId: thread.organizationId, operationKey } },
  });
  if (existingInbound) {
    return {
      handled: true,
      duplicate: true,
      status: "MATCHED",
      threadId: thread.id,
      enquiryId: thread.enquiryId,
      reason: "Reply was already ingested.",
    };
  }

  const inbound = await parseInboundBody({ plain: input.body, html: input.bodyHtml });
  const parsed = await parseSupplierReply({
    body: input.body,
    bodyHtml: input.bodyHtml ?? null,
    attachments: input.attachments,
    now,
  });
  const legacyQuote = await db.supplierQuote.findUnique({
    where: { correlationToken: thread.correlationToken },
    include: { items: true },
  });

  const inboundMessage = await db.sourcingMessage.create({
    data: {
      enquiryId: thread.enquiryId,
      threadId: thread.id,
      kind: "REPLY",
      round: thread.round,
      operationKey,
      status: "RECEIVED",
      recipient: from,
      subject: input.subject ?? null,
      body: inbound.text || input.body,
      attachmentsJson: stringifyJson((input.attachments ?? []).map((file) => ({ filename: file.filename, size: file.buffer.length }))),
      receivedAt,
      decisionJson: stringifyJson({
        correlationMethod: found.method,
        provider: input.provider,
        externalMessageId: input.externalMessageId,
        providerThreadId: input.providerThreadId ?? null,
        internetMessageId: input.internetMessageId ?? null,
        inReplyTo: input.inReplyTo ?? null,
        parsedRows: parsed.rows.length,
        declaredLineCount: parsed.declaredLineCount,
        replaceAll: parsed.replaceAll,
        currency: parsed.currency,
        simulatedClock: now.toISOString(),
      }),
    },
  });

  const legacyReply = await db.supplierEmailReply.create({
    data: {
      supplierQuoteId: legacyQuote?.id ?? null,
      supplierId: thread.supplierId,
      externalMessageId: input.externalMessageId,
      provider: input.provider,
      providerThreadId: input.providerThreadId ?? null,
      internetMessageId: input.internetMessageId ?? null,
      inReplyTo: input.inReplyTo ?? null,
      referencesHeader: input.references ?? null,
      fromAddress: from,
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
        method: found.method,
        threadId: thread.id,
        enquiryId: thread.enquiryId,
        correlationToken: thread.correlationToken,
      }),
      receivedAt,
      processedAt: now,
    },
  });

  const threadLines = await db.supplierThreadLine.findMany({
    where: { threadId: thread.id, state: "ACTIVE" },
    orderBy: { lineNo: "asc" },
  });
  const items = await db.enquiryItem.findMany({
    where: { id: { in: threadLines.map((line) => line.enquiryItemId) } },
  });
  const itemById = new Map(items.map((item) => [item.id, item]));
  const lineByNo = new Map(threadLines.map((line) => [line.lineNo, line]));
  const equivalenceRows = await db.materialEquivalence.findMany({ where: { isActive: true } });
  const equivalences: EquivalenceRule[] = equivalenceRows.map((rule) => ({
    requestedMaterial: rule.requestedMaterial,
    offeredMaterial: rule.offeredMaterial,
    requestedGrade: rule.requestedGrade ?? "",
    offeredGrade: rule.offeredGrade ?? "",
  }));

  // Group parsed rows by line number; duplicates with conflicting content are
  // ambiguous and never silently overwrite one another.
  const rowsByLine = new Map<number, SupplierReplyRow[]>();
  const unassigned: SupplierReplyRow[] = [];
  for (const row of parsed.rows) {
    if (row.lineNo == null) {
      unassigned.push(row);
      continue;
    }
    const list = rowsByLine.get(row.lineNo) ?? [];
    list.push(row);
    rowsByLine.set(row.lineNo, list);
  }
  if (threadLines.length === 1 && unassigned.length === 1 && rowsByLine.size === 0) {
    rowsByLine.set(threadLines[0].lineNo, [unassigned.pop()!]);
  }
  const ignoredRows: Array<{ lineNo: number | null; reason: string }> = [];
  for (const row of unassigned) {
    ignoredRows.push({ lineNo: row.lineNo, reason: "Row has no line number in a multi-line RFQ." });
  }
  for (const lineNo of rowsByLine.keys()) {
    if (!lineByNo.has(lineNo)) {
      ignoredRows.push({ lineNo, reason: "Line number is not part of this supplier's active RFQ." });
    }
  }

  const ambiguousReasons: string[] = [];
  if (parsed.declaredLineCount != null) {
    const distinct = [...rowsByLine.keys()].filter((lineNo) => lineByNo.has(lineNo)).length;
    if (parsed.declaredLineCount !== distinct) {
      ambiguousReasons.push(
        `Supplier declared ${parsed.declaredLineCount} line(s) but ${distinct} distinct active line(s) were parsed.`,
      );
    }
  }
  if (ignoredRows.length > 0) {
    ambiguousReasons.push(`${ignoredRows.length} row(s) could not be matched to an active RFQ line.`);
  }

  const latestVersions = await db.sourcingOfferVersion.findMany({
    where: { threadId: thread.id },
    orderBy: [{ enquiryItemId: "asc" }, { version: "desc" }],
  });
  const latestByItem = new Map<string, (typeof latestVersions)[number]>();
  for (const version of latestVersions) {
    if (!latestByItem.has(version.enquiryItemId)) latestByItem.set(version.enquiryItemId, version);
  }

  let quotedLines = 0;
  let declinedLines = 0;
  let unresolvedLines = 0;
  const processedLineNos = new Set<number>();

  const createVersion = async (args: {
    line: (typeof threadLines)[number];
    item: (typeof items)[number];
    row: SupplierReplyRow | null;
    responseStatus: "QUOTED" | "DECLINED" | "NO_BID" | "UNRESOLVED";
    reason?: string | null;
    supersede: boolean;
  }) => {
    const { line, item, row, responseStatus } = args;
    const priorVersions = await db.sourcingOfferVersion.findMany({
      where: { threadId: thread.id, enquiryItemId: item.id },
      orderBy: { version: "desc" },
    });
    const nextVersion = (priorVersions[0]?.version ?? 0) + 1;
    if (args.supersede && responseStatus !== "UNRESOLVED") {
      await db.sourcingOfferVersion.updateMany({
        where: { threadId: thread.id, enquiryItemId: item.id, status: "VALID" },
        data: { status: "SUPERSEDED" },
      });
    }
    const match = row
      ? evaluateRowMatch(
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
            fastenerSpecJson: item.fastenerSpecJson,
            industrialSpecJson: item.industrialSpecJson,
          },
          row,
          equivalences,
        )
      : { status: "UNKNOWN", eligible: false, reason: args.reason ?? "No response for this line.", statedFields: {} };

    const validityDate = row ? parseValidity(row.validityDate ?? parsed.validityDate) : null;
    const currency = row?.currency ?? parsed.currency ?? null;
    const unitPrice = row?.unitPrice ?? null;
    const priceBasis = row?.priceBasis ?? "UNKNOWN";
    const freightPerShipment = row?.freightPerShipment ?? parsed.freightPerShipment ?? null;
    const leadTimeDays = row?.leadTimeDays ?? parsed.leadTimeDays ?? null;
    const expressLeadTimeDays = row?.expressLeadTimeDays ?? parsed.expressLeadTimeDays ?? null;
    const expressSurcharge = row?.expressSurcharge ?? parsed.expressSurcharge ?? null;

    let eligible = responseStatus === "QUOTED" && match.eligible;
    let exclusionReason = responseStatus === "QUOTED" ? match.reason : args.reason ?? null;
    if (responseStatus === "QUOTED") {
      if (unitPrice == null || unitPrice <= 0) {
        eligible = false;
        exclusionReason = "Unit price is missing or invalid.";
      } else if (!currency) {
        eligible = false;
        exclusionReason = "Currency is not stated.";
      } else if (priceBasis === "EX_WORKS" && (freightPerShipment == null || freightPerShipment <= 0)) {
        eligible = false;
        exclusionReason = "Ex-works price has no stated freight per shipment and is not comparable as delivered.";
      } else if (priceBasis !== "DELIVERED" && priceBasis !== "EX_WORKS") {
        eligible = false;
        exclusionReason = "Price basis is not stated.";
      } else if (!validityDate) {
        eligible = false;
        exclusionReason = "Offer validity date is not stated.";
      } else if (validityDate.getTime() < now.getTime()) {
        eligible = false;
        exclusionReason = "Offer has expired.";
      } else if (leadTimeDays == null) {
        eligible = false;
        exclusionReason = "Delivery lead time is not stated.";
      }
    }

    const versionStatus = responseStatus === "UNRESOLVED" ? "SUPERSEDED" : "VALID";
    const version = await db.sourcingOfferVersion.create({
      data: {
        enquiryId: thread.enquiryId,
        enquiryItemId: item.id,
        threadId: thread.id,
        supplierId: thread.supplierId,
        supplierName: (await db.supplier.findUnique({ where: { id: thread.supplierId }, select: { name: true } }))?.name ?? "Supplier",
        version: nextVersion,
        status: versionStatus,
        responseStatus,
        unitPrice: unitPrice != null ? unitPrice : null,
        currency,
        priceBasis,
        quantityAvailable: row?.availability ?? row?.quantity ?? null,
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
        matchStatus: match.status,
        eligible,
        exclusionReason,
        sourceReplyId: legacyReply.id,
        supplierQuoteId: legacyQuote?.id ?? null,
        supplierQuoteItemId: legacyQuote?.items.find((entry) => entry.enquiryItemId === item.id)?.id ?? null,
        evidenceJson: stringifyJson({
          sourceRef: row?.sourceRef ?? "No row",
          statedFields: match.statedFields,
          notes: row?.notes ?? null,
          replyMessageId: inboundMessage.id,
          externalMessageId: input.externalMessageId,
          receivedAt: receivedAt.toISOString(),
          matchReason: match.reason,
          declaredLineCount: parsed.declaredLineCount,
          replaceAll: parsed.replaceAll,
          ambiguousReasons,
        }),
        receivedAt,
      },
    });

    // Legacy per-line quote item and offer mirror for the existing UI. The
    // immutable SourcingOfferVersion remains the authoritative record.
    const legacyItem = legacyQuote?.items.find((entry) => entry.enquiryItemId === item.id);
    if (legacyItem) {
      await db.supplierQuoteItem.update({
        where: { id: legacyItem.id },
        data: {
          unitPrice: responseStatus === "QUOTED" ? unitPrice : null,
          currency,
          moq: row?.moq ?? null,
          leadTimeDays,
          shippingCost: freightPerShipment,
          validityDate: validityDate ?? legacyItem.validityDate,
          notes: responseStatus === "DECLINED" ? "Declined by supplier" : row?.notes ?? null,
        },
      });
    }
    if (responseStatus === "QUOTED" && unitPrice != null) {
      const supplier = await db.supplier.findUnique({ where: { id: thread.supplierId }, select: { name: true } });
      await db.supplierOffer.create({
        data: {
          enquiryItemId: item.id,
          supplierId: thread.supplierId,
          supplierName: supplier?.name ?? "Supplier",
          productTitle: row?.description ?? item.description,
          matchStatus: match.status,
          unitPrice,
          currency,
          quantityAvailable: row?.availability ?? row?.quantity ?? null,
          moq: row?.moq ?? null,
          shippingCost: freightPerShipment,
          leadTimeDays,
          deliveryLocation: (await db.enquiry.findUnique({ where: { id: thread.enquiryId }, select: { deliveryLocation: true } }))?.deliveryLocation ?? null,
          validityDate,
          status: "QUOTE_RECEIVED",
          sourceType: "SUPPLIER_QUOTE",
          quotedAt: receivedAt,
          quoteRef: legacyReply.id,
          verificationStatus: "UNVERIFIED",
          isEligible: eligible,
          ineligibilityReason: exclusionReason,
          evidenceJson: stringifyJson({
            sourcingOfferVersionId: version.id,
            sourceRef: row?.sourceRef ?? null,
            statedFields: match.statedFields,
            replyId: legacyReply.id,
          }),
          offeredSpecJson: stringifyJson({
            material: row?.material ?? null,
            grade: row?.grade ?? null,
            size: row?.size ?? null,
            standard: row?.standard ?? null,
          }),
          offerSource: "INDEPENDENT",
          version: nextVersion,
          quoteItemId: legacyItem?.id ?? null,
          sourcingOfferVersionId: version.id,
        },
      });
    }
    return version;
  };

  const replaceAllComplete =
    parsed.replaceAll &&
    (parsed.declaredLineCount == null || parsed.declaredLineCount === threadLines.length) &&
    threadLines.every((line) => rowsByLine.has(line.lineNo));

  for (const line of threadLines) {
    const item = itemById.get(line.enquiryItemId);
    if (!item) continue;
    const rows = rowsByLine.get(line.lineNo);
    if (!rows || rows.length === 0) {
      if (replaceAllComplete) {
        // A complete replacement offer that omits a line withdraws that line;
        // no price is invented.
        await createVersion({
          line,
          item,
          row: null,
          responseStatus: "NO_BID",
          reason: "Omitted from a complete replacement offer.",
          supersede: true,
        });
        declinedLines += 1;
        processedLineNos.add(line.lineNo);
      }
      continue;
    }
    processedLineNos.add(line.lineNo);
    const distinct = new Map<string, SupplierReplyRow>();
    for (const row of rows) {
      const key = `${row.declined ? "D" : "Q"}:${row.unitPrice ?? ""}:${row.currency ?? ""}:${row.availability ?? ""}:${row.leadTimeDays ?? ""}`;
      distinct.set(key, row);
    }
    if (distinct.size > 1) {
      ambiguousReasons.push(`Line ${line.lineNo} appears multiple times with conflicting values.`);
      await createVersion({
        line,
        item,
        row: rows[0],
        responseStatus: "UNRESOLVED",
        reason: `Line ${line.lineNo} has conflicting duplicate rows in the reply.`,
        supersede: false,
      });
      unresolvedLines += 1;
      continue;
    }
    const row = rows[0];
    if (row.declined) {
      await createVersion({ line, item, row, responseStatus: "DECLINED", reason: "Supplier declined this line.", supersede: true });
      declinedLines += 1;
      continue;
    }
    if (row.ambiguous || row.unitPrice == null || row.unitPrice <= 0) {
      ambiguousReasons.push(`Line ${line.lineNo} is ambiguous or has no usable unit price.`);
      await createVersion({
        line,
        item,
        row,
        responseStatus: "UNRESOLVED",
        reason: `Line ${line.lineNo} is ambiguous or has no usable unit price.`,
        supersede: false,
      });
      unresolvedLines += 1;
      continue;
    }
    await createVersion({ line, item, row, responseStatus: "QUOTED", supersede: true });
    quotedLines += 1;
  }

  const ambiguous = ambiguousReasons.length > 0;
  if (ambiguous) {
    await db.sourcingEvent.create({
      data: {
        enquiryId: thread.enquiryId,
        threadId: thread.id,
        type: "reply.ambiguous",
        payloadJson: stringifyJson({
          replyId: legacyReply.id,
          reasons: ambiguousReasons,
          ignoredRows,
          declaredLineCount: parsed.declaredLineCount,
          parsedRows: parsed.rows.length,
        }),
      },
    });
  }

  const validVersions = await db.sourcingOfferVersion.findMany({
    where: { threadId: thread.id, status: "VALID" },
    select: { responseStatus: true },
  });
  const hasQuoted = validVersions.some((version) => version.responseStatus === "QUOTED");
  const allDeclined = validVersions.length >= threadLines.length && validVersions.every((version) => version.responseStatus !== "QUOTED");
  await db.supplierThread.update({
    where: { id: thread.id },
    data: {
      lastInboundAt: receivedAt,
      status: hasQuoted ? "RESPONDED" : allDeclined ? "DECLINED" : "AWAITING",
    },
  });
  if (legacyQuote) {
    await db.supplierQuote.update({
      where: { id: legacyQuote.id },
      data: {
        status: hasQuoted ? "RESPONDED" : allDeclined ? "DECLINED" : legacyQuote.status,
        respondedAt: receivedAt,
        responseNote: ambiguous ? `Ambiguous reply: ${ambiguousReasons.join(" ")}` : null,
      },
    });
  }
  await db.sourcingEvent.create({
    data: {
      enquiryId: thread.enquiryId,
      threadId: thread.id,
      type: "reply.ingested",
      payloadJson: stringifyJson({
        replyId: legacyReply.id,
        inboundMessageId: inboundMessage.id,
        quotedLines,
        declinedLines,
        unresolvedLines,
        ambiguous,
        parsedRows: parsed.rows.length,
        ignoredRows: ignoredRows.length,
      }),
    },
  });
  await writeAudit({
    action: "sourcing.reply_ingested",
    entityType: "SupplierEmailReply",
    entityId: legacyReply.id,
    actorLabel: "sourcing-reply",
    meta: {
      threadId: thread.id,
      quotedLines,
      declinedLines,
      unresolvedLines,
      ambiguous,
    },
  }).catch(() => undefined);

  return {
    handled: true,
    replyId: legacyReply.id,
    status: "MATCHED",
    quoteId: legacyQuote?.id ?? null,
    threadId: thread.id,
    enquiryId: thread.enquiryId,
    quotedLines,
    declinedLines,
    unresolvedLines,
    ambiguous,
  };
}

/**
 * Queue one clarification email per thread that has active lines without a
 * usable response (unanswered or ambiguous). Clarification is tracked
 * separately from negotiation and never invents a price or a decline.
 */
export async function queueClarificationsForEnquiry(enquiryId: string): Promise<{
  createdMessages: number;
  blockedReason?: string;
}> {
  const policyRow = await db.sourcingPolicy.findFirst();
  if (!policyRow) return { createdMessages: 0, blockedReason: "No sourcing policy." };
  const policy = loadPolicy(policyRow);
  const permission = outreachPermission(policy);
  if (!permission.allowed) return { createdMessages: 0, blockedReason: permission.reason };
  const now = sourcingNow();
  const threads = await db.supplierThread.findMany({
    where: { enquiryId, status: { notIn: ["CLOSED", "DECLINED"] } },
    include: { lines: true },
  });
  const enquiry = await db.enquiry.findUniqueOrThrow({
    where: { id: enquiryId },
    select: { publicRef: true, deliveryLocation: true, deliveryDate: true },
  });
  let createdMessages = 0;
  for (const thread of threads) {
    // Clarification only follows an actual reply. A supplier that has not yet
    // answered the RFQ is handled by reminders, never by a clarification.
    if (!thread.firstSentAt || !thread.lastInboundAt) continue;
    const activeLines = thread.lines.filter((line) => line.state === "ACTIVE");
    if (activeLines.length === 0) continue;
    const versions = await db.sourcingOfferVersion.findMany({
      where: { threadId: thread.id },
      orderBy: [{ enquiryItemId: "asc" }, { version: "desc" }],
    });
    const latestByItem = new Map<string, (typeof versions)[number]>();
    for (const version of versions) {
      if (!latestByItem.has(version.enquiryItemId)) latestByItem.set(version.enquiryItemId, version);
    }
    const missing = activeLines.filter((line) => {
      const latest = latestByItem.get(line.enquiryItemId);
      if (!latest) return true;
      if (latest.status === "VALID" && ["QUOTED", "DECLINED", "NO_BID"].includes(latest.responseStatus)) return false;
      return latest.responseStatus === "UNRESOLVED" || latest.status !== "VALID";
    });
    if (missing.length === 0) continue;
    const missingLineNos = missing.map((line) => line.lineNo).sort((a, b) => a - b);
    const existingClarifications = await db.sourcingMessage.findMany({
      where: { threadId: thread.id, kind: "CLARIFICATION", status: { notIn: ["CANCELLED", "FAILED_SAFE"] } },
    });
    const alreadyAsked = existingClarifications.some((message) => {
      const decision = parseJson<{ lineNos?: number[] }>(message.decisionJson, {});
      return JSON.stringify((decision.lineNos ?? []).slice().sort((a, b) => a - b)) === JSON.stringify(missingLineNos);
    });
    if (alreadyAsked) continue;
    const items = await db.enquiryItem.findMany({
      where: { id: { in: missing.map((line) => line.enquiryItemId) } },
      select: { id: true, lineNo: true, description: true, quantity: true, unit: true },
    });
    const itemById = new Map(items.map((item) => [item.id, item]));
    const linesText = missing
      .map((line) => {
        const item = itemById.get(line.enquiryItemId);
        return `Line ${line.lineNo} | ${item?.description ?? "Item"} | Qty ${line.requestedQty} ${line.unit}`;
      })
      .join("\n");
    const operationKey = `clarification:${thread.id}:${missingLineNos.join("-")}`;
    const subject = `Clarification RFQ ${enquiry.publicRef} — line${missingLineNos.length === 1 ? "" : "s"} ${missingLineNos.join(", ")} — [ARGUS-RFQ:${thread.correlationToken}]`;
    const body = [
      `Dear ${(await db.supplier.findUnique({ where: { id: thread.supplierId }, select: { name: true } }))?.name ?? "Supplier"},`,
      "",
      `Thank you for your reply to RFQ ${enquiry.publicRef}. We could not read a clear price or decline for the following line(s):`,
      "",
      linesText,
      "",
      "Please confirm for each line above either your best delivered unit price in AED (with availability, lead time and validity date) or that you are unable to supply it. Please keep the line numbers and the reference in the subject.",
      "",
      "Regards,",
      "Procurement",
    ].join("\n");
    const enqueued = await enqueueUnattendedMessage({
      enquiryId,
      threadId: thread.id,
      kind: "CLARIFICATION",
      round: thread.round,
      operationKey,
      recipient: thread.supplierEmail,
      subject,
      body,
      policyVersion: policy.version,
      decision: {
        lineNos: missingLineNos,
        permission: "automatic_within_policy",
        policyVersion: policy.version,
        simulatedClock: now.toISOString(),
      },
      metadata: { supplierId: thread.supplierId, lineNos: missingLineNos },
    });
    if (enqueued.created) createdMessages += 1;
  }
  return { createdMessages };
}

/**
 * Queue one negotiation email per participating supplier for a round. The
 * message never states an invented target price; it asks for the supplier's
 * best and final delivered price on the lines it quoted.
 */
export async function startNegotiationRound(
  enquiryId: string,
  options: { round?: number } = {},
): Promise<{
  createdMessages: number;
  round: number;
  blockedReason?: string;
  participatingSuppliers: string[];
}> {
  const policyRow = await db.sourcingPolicy.findFirst();
  if (!policyRow) return { createdMessages: 0, round: 0, blockedReason: "No sourcing policy.", participatingSuppliers: [] };
  const policy = loadPolicy(policyRow);
  const permission = negotiationPermission(policy);
  if (!permission.allowed) {
    return { createdMessages: 0, round: 0, blockedReason: permission.reason, participatingSuppliers: [] };
  }
  const threads = await db.supplierThread.findMany({
    where: { enquiryId, status: { in: ["AWAITING", "RESPONDED", "NEGOTIATING"] } },
    include: { lines: true },
  });
  const enquiry = await db.enquiry.findUniqueOrThrow({
    where: { id: enquiryId },
    select: { publicRef: true, deliveryLocation: true, deliveryDate: true },
  });
  const now = sourcingNow();
  const existingNegotiations = await db.sourcingMessage.findMany({
    where: { enquiryId, kind: "NEGOTIATION" },
    select: { round: true, threadId: true },
  });
  const maxExistingRound = existingNegotiations.reduce((max, row) => Math.max(max, row.round), 0);
  const round = options.round ?? maxExistingRound + 1;
  if (round > policy.maxNegotiationRounds) {
    return {
      createdMessages: 0,
      round,
      blockedReason: `Negotiation round ${round} exceeds policy maximum of ${policy.maxNegotiationRounds}.`,
      participatingSuppliers: [],
    };
  }
  const quotedThreads: Array<{ thread: (typeof threads)[number]; quotedLineNos: number[] }> = [];
  for (const thread of threads) {
    const versions = await db.sourcingOfferVersion.findMany({
      where: { threadId: thread.id, status: "VALID", responseStatus: "QUOTED" },
      orderBy: [{ enquiryItemId: "asc" }, { version: "desc" }],
    });
    const activeLineNos = new Set(thread.lines.filter((line) => line.state === "ACTIVE").map((line) => line.lineNo));
    const quotedLineNos = versions
      .map((version) => thread.lines.find((line) => line.enquiryItemId === version.enquiryItemId)?.lineNo)
      .filter((lineNo): lineNo is number => lineNo != null && activeLineNos.has(lineNo))
      .sort((a, b) => a - b);
    if (quotedLineNos.length > 0) quotedThreads.push({ thread, quotedLineNos });
  }
  const competing = quotedThreads.length > 1;
  let createdMessages = 0;
  const participatingSuppliers: string[] = [];
  for (const { thread, quotedLineNos } of quotedThreads) {
    const operationKey = `negotiation:${enquiryId}:${thread.id}:round:${round}`;
    const existing = await db.sourcingMessage.findUnique({
      where: { organizationId_operationKey: { organizationId: thread.organizationId, operationKey } },
    });
    if (existing) continue;
    const supplier = await db.supplier.findUnique({ where: { id: thread.supplierId }, select: { name: true } });
    const subject = `Negotiation RFQ ${enquiry.publicRef} — round ${round} — [ARGUS-RFQ:${thread.correlationToken}]`;
    const body = [
      `Dear ${supplier?.name ?? "Supplier"},`,
      "",
      `Thank you for your quotation for RFQ ${enquiry.publicRef}.`,
      competing
        ? "We have received comparable offers for these lines and would like to give you the opportunity to confirm your best and final delivered price."
        : "Please review your quotation and confirm your best and final delivered price.",
      "",
      `Lines under review: ${quotedLineNos.join(", ")}`,
      "",
      "For each line you still wish to supply, please confirm: your best delivered unit price in AED, quantity available, standard lead time, express option and cost per shipment, and offer validity date. If you cannot improve a line, please confirm your existing price. If you cannot supply a line, please mark it declined.",
      "",
      "Please reply to this email and keep the reference in the subject.",
      "",
      "Regards,",
      "Procurement",
    ].join("\n");
    const enqueued = await enqueueUnattendedMessage({
      enquiryId,
      threadId: thread.id,
      kind: "NEGOTIATION",
      round,
      operationKey,
      recipient: thread.supplierEmail,
      subject,
      body,
      policyVersion: policy.version,
      decision: {
        round,
        quotedLineNos,
        basis: competing ? "competing_comparable_offers" : "supplier_review",
        targetPriceStated: false,
        permission: "automatic_within_policy",
        policyVersion: policy.version,
        simulatedClock: now.toISOString(),
      },
      metadata: { supplierId: thread.supplierId, round, lineNos: quotedLineNos },
    });
    if (enqueued.created) {
      createdMessages += 1;
      participatingSuppliers.push(thread.supplierId);
      await db.supplierThread.update({
        where: { id: thread.id },
        data: { round, status: "NEGOTIATING" },
      });
    }
  }
  await db.sourcingEvent.create({
    data: {
      enquiryId,
      type: "negotiation.queued",
      payloadJson: stringifyJson({ round, createdMessages, participatingSuppliers, competing }),
    },
  });
  return { createdMessages, round, participatingSuppliers };
}

export async function sendClarificationsAndDispatch(enquiryId: string): Promise<{
  clarificationMessages: number;
  dispatch: Awaited<ReturnType<typeof dispatchPendingForEnquiry>>;
}> {
  const clarification = await queueClarificationsForEnquiry(enquiryId);
  const dispatch = await dispatchPendingForEnquiry(enquiryId);
  return { clarificationMessages: clarification.createdMessages, dispatch };
}
