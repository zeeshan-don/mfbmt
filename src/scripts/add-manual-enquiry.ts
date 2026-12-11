#!/usr/bin/env tsx
/**
 * add-manual-enquiry.ts — add an enquiry from a local file, exactly like the
 * "Add a request" screen, without starting supplier searches.
 *
 * Usage:
 *   npm run enquiry:add -- --org org_mfbmt --file "C:\path\request.xlsx"
 *   npm run enquiry:add -- --org org_mfbmt --file request.xlsx --customer "Al Noor" --allow-sourcing
 *
 * Options:
 *   --org <id|slug>    organisation (required)
 *   --file <path>      request file to attach (required)
 *   --customer <name>  customer name (default "Walk-in customer")
 *   --text <text>      message text (default: a short note naming the file)
 *   --allow-sourcing   also run supplier searches after extraction (costs credits)
 *
 * By default no supplier search runs. The lines are still extracted, checked
 * against stock and left ready for review, so nothing is spent by accident.
 */
import "../lib/load-env";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rawDb } from "../lib/db-base";
import { db } from "../lib/db";
import { runWithTenant } from "../lib/tenant";
import { ingestInboundMessage, extractEnquiryById } from "../lib/workflow/enquiry";
import { nextEnquiryRef } from "../lib/workflow/sequences";
import { supplierSearchEligibility } from "../lib/workflow/supplierSearchEligibility";
import { procurementReadiness, procurementSummary, activeProcurementLines } from "../lib/workflow/procurementReadiness";
import { procurementUnit } from "../lib/catalog/procurementUnits";
import { parseStringArray, stringifyJson } from "../lib/json";

type Options = { org: string; file: string; customer: string; text: string | null; allowSourcing: boolean; unit: string | null };

function parseOptions(argv: string[]): Options {
  const get = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const org = get("org");
  const file = get("file");
  if (!org) throw new Error("Pass --org <organization id or slug>.");
  if (!file) throw new Error("Pass --file <path to the request file>.");
  const unitArg = get("unit")?.trim() ?? "pcs";
  const unit = unitArg === "none" ? null : unitArg;
  if (unit && !procurementUnit(unit)) throw new Error(`Unknown unit: ${unit}.`);
  return {
    org,
    file,
    customer: get("customer")?.trim() || "Walk-in customer",
    text: get("text")?.trim() || null,
    allowSourcing: argv.includes("--allow-sourcing"),
    unit,
  };
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));

  const organization = await rawDb.organization.findFirst({
    where: { OR: [{ id: options.org }, { slug: options.org }] },
    select: { id: true, name: true },
  });
  if (!organization) throw new Error(`Organization ${options.org} was not found.`);

  const filename = path.basename(options.file);
  const buffer = await readFile(options.file);
  if (buffer.length === 0) throw new Error(`${filename} is empty.`);

  const result = await runWithTenant({ organizationId: organization.id, source: "internal" }, async () => {
    const text = options.text ?? `Please quote the attached request: ${filename}`;

    const ingested = await ingestInboundMessage({
      channel: "MANUAL",
      externalMessageId: `manual-${randomUUID()}`,
      from: options.customer,
      fromName: options.customer,
      body: text,
      attachments: [{ filename, buffer }],
    });
    if (ingested.warnings.length > 0) {
      console.log("Intake warnings:", JSON.stringify(ingested.warnings));
    }

    const message = await db.message.findUniqueOrThrow({
      where: { id: ingested.messageId },
      include: { conversation: true },
    });
    const enquiry = await db.enquiry.create({
      data: {
        publicRef: await nextEnquiryRef(),
        channel: "MANUAL",
        contactId: message.conversation?.contactId ?? null,
        conversationId: message.conversationId,
        customerName: options.customer,
        rawText: text,
        classification: "RFQ",
        status: "EXTRACTING",
      },
    });
    await db.message.update({
      where: { id: message.id },
      data: { enquiryId: enquiry.id, processingStatus: "PROCESSING", classification: "RFQ" },
    });
    const linked = await db.attachment.updateMany({
      where: { messageId: message.id },
      data: { enquiryId: enquiry.id },
    });

    const extraction = await extractEnquiryById(enquiry.id, { skipAutoSourcing: !options.allowSourcing });

    // A quantity table often has no unit column. The unit is then left empty,
    // which blocks every line from being searched. Fill it only for lines that
    // state a quantity but no unit, so a stated unit is never overwritten.
    const filledUnits = options.unit
      ? await (async () => {
          const missing = await db.enquiryItem.findMany({
            where: { enquiryId: enquiry.id, unit: null, quantity: { not: null } },
          });
          for (const item of missing) {
            const remaining = parseStringArray(item.missingFields).filter(
              (field) => field.toLowerCase() !== "unit",
            );
            const readiness = procurementReadiness({
              ...item,
              unit: procurementUnit(options.unit),
              missingFields: stringifyJson(remaining),
            });
            await db.enquiryItem.update({
              where: { id: item.id },
              data: { unit: options.unit, missingFields: stringifyJson(readiness.missingFields) },
            });
          }
          return missing.length;
        })()
      : 0;

    // The review flag is raised before the unit is filled. Re-check it once the
    // lines are complete, but only for the clarification reason, so an unrelated
    // warning (AI fallback, unreadable page) is never cleared here.
    let clearedReview = false;
    const CLARIFY_REASON = "One or more product lines need clarification or source review.";
    const stored = await db.enquiry.findUniqueOrThrow({ where: { id: enquiry.id } });
    if (stored.requiresReview && stored.reviewReason === CLARIFY_REASON) {
      const lines = await db.enquiryItem.findMany({
        where: { enquiryId: enquiry.id, ...activeProcurementLines },
      });
      const summary = procurementSummary(lines);
      if (summary.needsClarification === 0 && summary.needsReview === 0) {
        await db.enquiry.update({
          where: { id: enquiry.id },
          data: { requiresReview: false, reviewReason: null, status: "READY" },
        });
        clearedReview = true;
      }
    }

    return { enquiry, extraction, attachments: linked.count, warnings: ingested.warnings, filledUnits, clearedReview };
  });

  const items = await rawDb.enquiryItem.findMany({
    where: { enquiryId: result.enquiry.id },
    orderBy: { lineNo: "asc" },
  });

  console.log(`Enquiry ${result.enquiry.publicRef} added (${result.enquiry.id}).`);
  console.log(`Attachments linked: ${result.attachments}. Items read: ${items.length}. Needs review: ${result.extraction.requiresReview}.`);
  if (result.filledUnits > 0) {
    console.log(`Unit set to "${options.unit}" on ${result.filledUnits} line(s) that stated a quantity but no unit.`);
  }
  if (result.clearedReview) {
    console.log("All lines are complete, so the enquiry is marked READY (no review needed).");
  }
  if (result.extraction.requiresReview) {
    console.log(`Review reason: ${result.enquiry.reviewReason ?? "(see the enquiry page)"}`);
  }

  for (const item of items) {
    const readiness = procurementReadiness(item);
    const eligibility = supplierSearchEligibility(item);
    const search = eligibility.eligible
      ? "ready to search"
      : `not searchable yet (${eligibility.reasons.join("; ") || eligibility.status.toLowerCase()})`;
    console.log(
      [
        `#${item.lineNo}`,
        item.description.slice(0, 70),
        `${item.quantity ?? "?"} ${item.unit}`,
        `stock: ${item.inventoryStatus}`,
        readiness.canRequest ? "details complete" : `missing: ${readiness.missingFields.join(", ")}`,
        search,
      ].join(" | "),
    );
  }

  const sessions = await rawDb.searchSession.count({ where: { enquiryItemId: { in: items.map((item) => item.id) } } });
  console.log(`Supplier searches started: ${sessions}${sessions === 0 ? " (as requested)" : ""}.`);
}

main()
  .catch((error) => {
    console.error("add-manual-enquiry failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => rawDb.$disconnect());
