import { z } from "zod";

import { completeForCapability, type GatewayResult } from "../ai/gateway";

/**
 * Phase 1 foundation for packet-level document understanding.
 *
 * This module is intentionally additive. It does not replace or mutate the
 * existing extraction pipeline. It produces a schema-validated understanding
 * plan that can run in shadow mode and be compared with existing extraction
 * output before any production record is created.
 */

export const DocumentRoleSchema = z.enum([
  "primary_procurement_demand",
  "technical_reference",
  "bill_of_quantities",
  "product_catalogue",
  "inventory_sheet",
  "supplier_quotation",
  "customer_quotation",
  "customer_lpo",
  "supplier_purchase_order",
  "invoice",
  "delivery_note",
  "inspection_document",
  "drawing",
  "datasheet",
  "email_context",
  "supporting_correspondence",
  "unknown_or_mixed",
]);

export const DocumentEvidenceSchema = z.object({
  documentId: z.string().min(1),
  location: z.string().min(1),
  excerpt: z.string().min(1).max(500),
  reason: z.string().min(1).max(500),
});

export const DocumentRelationshipSchema = z.object({
  fromDocumentId: z.string().min(1),
  toDocumentId: z.string().min(1),
  relationship: z.string().min(1).max(200),
  evidence: z.array(DocumentEvidenceSchema).default([]),
});

export const SectionClassificationSchema = z.object({
  documentId: z.string().min(1),
  section: z.string().min(1).max(300),
  role: DocumentRoleSchema,
  evidence: z.array(DocumentEvidenceSchema).default([]),
});

export const ExtractionStrategySchema = z.object({
  documentId: z.string().min(1),
  action: z.enum(["extract_demand", "reference_only", "inventory_data", "supplier_offer", "email_context", "review_required"]),
  sections: z.array(z.string()).default([]),
  tables: z.array(z.string()).default([]),
  pages: z.array(z.number().int().positive()).default([]),
  reason: z.string().min(1).max(500),
});

export const DocumentUnderstandingPlanSchema = z.object({
  enquiryPurpose: z.string().min(1).max(1000),
  primaryDemandSources: z.array(
    z.object({
      documentId: z.string().min(1),
      reason: z.string().min(1).max(500),
      evidence: z.array(DocumentEvidenceSchema).default([]),
    }),
  ),
  supportingReferences: z.array(
    z.object({
      documentId: z.string().min(1),
      reason: z.string().min(1).max(500),
      evidence: z.array(DocumentEvidenceSchema).default([]),
    }),
  ),
  commercialDocuments: z.array(
    z.object({
      documentId: z.string().min(1),
      reason: z.string().min(1).max(500),
      evidence: z.array(DocumentEvidenceSchema).default([]),
    }),
  ),
  inventoryDocuments: z.array(
    z.object({
      documentId: z.string().min(1),
      reason: z.string().min(1).max(500),
      evidence: z.array(DocumentEvidenceSchema).default([]),
    }),
  ),
  sectionClassifications: z.array(SectionClassificationSchema).default([]),
  documentRelationships: z.array(DocumentRelationshipSchema).default([]),
  duplicateSources: z.array(
    z.object({
      documentIds: z.array(z.string().min(1)).min(2),
      reason: z.string().min(1).max(500),
    }),
  ).default([]),
  contradictions: z.array(
    z.object({
      description: z.string().min(1).max(1000),
      documentIds: z.array(z.string().min(1)).min(2),
      evidence: z.array(DocumentEvidenceSchema).default([]),
    }),
  ).default([]),
  ambiguities: z.array(
    z.object({
      description: z.string().min(1).max(1000),
      documentIds: z.array(z.string().min(1)).default([]),
      evidence: z.array(DocumentEvidenceSchema).default([]),
    }),
  ).default([]),
  excludedRegions: z.array(
    z.object({
      documentId: z.string().min(1),
      region: z.string().min(1).max(300),
      reason: z.string().min(1).max(500),
      evidence: z.array(DocumentEvidenceSchema).default([]),
    }),
  ).default([]),
  extractionStrategy: z.array(ExtractionStrategySchema),
  recommendedNextSteps: z.array(z.string().min(1).max(500)).default([]),
  // Explicitly not a confidence score authorization. Confidence is informational only.
  confidenceNote: z.string().max(500).optional(),
});

export type DocumentUnderstandingPlan = z.infer<typeof DocumentUnderstandingPlanSchema>;

export const PacketAttachmentManifestSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  sha256: z.string().min(1),
  sizeBytes: z.number().int().nonnegative().optional(),
  format: z.string().optional(),
  pageCount: z.number().int().nonnegative().optional(),
  sheetNames: z.array(z.string()).default([]),
  tableCount: z.number().int().nonnegative().default(0),
  textPreview: z.string().max(4000).default(""),
});

export const DocumentPacketManifestSchema = z.object({
  enquiryId: z.string().min(1),
  email: z.object({
    id: z.string().optional(),
    sender: z.string().optional(),
    subject: z.string().default(""),
    body: z.string().max(20000).default(""),
  }),
  attachments: z.array(PacketAttachmentManifestSchema).default([]),
  existingRelationships: z.array(z.string()).default([]),
  contentHash: z.string().min(1),
});

export type DocumentPacketManifest = z.infer<typeof DocumentPacketManifestSchema>;

export type ShadowComparison = {
  existingExtractionItemCount: number;
  planPrimaryDemandSourceIds: string[];
  planExcludedDocumentIds: string[];
  planSupportingDocumentIds: string[];
  classificationDisagreements: string[];
  unresolvedAmbiguities: string[];
  shadowOnly: true;
};

export function buildShadowComparison(input: {
  existingExtractionItemCount: number;
  plan: DocumentUnderstandingPlan;
  allDocumentIds: string[];
}): ShadowComparison {
  const primary = new Set(input.plan.primaryDemandSources.map((s) => s.documentId));
  const supporting = new Set(input.plan.supportingReferences.map((s) => s.documentId));
  const excluded = new Set(input.plan.excludedRegions.map((r) => r.documentId));
  const excludedDocs = input.allDocumentIds.filter((id) => excluded.has(id) && !primary.has(id));
  // A primary demand document may still contain excluded regions (headings,
  // subtotals). Those are section-level exclusions, not a document-level
  // disagreement, so they are not reported here.
  const disagreements: string[] = [];
  return {
    existingExtractionItemCount: input.existingExtractionItemCount,
    planPrimaryDemandSourceIds: [...primary],
    planExcludedDocumentIds: excludedDocs,
    planSupportingDocumentIds: [...supporting],
    classificationDisagreements: disagreements,
    unresolvedAmbiguities: input.plan.ambiguities.map((a) => a.description),
    shadowOnly: true,
  };
}

export async function understandDocumentPacket(
  manifest: DocumentPacketManifest,
  options: { jobType?: string; enquiryId?: string | null; traceId?: string } = {},
): Promise<GatewayResult<DocumentUnderstandingPlan>> {
  const validatedManifest = DocumentPacketManifestSchema.parse(manifest);

  const system = [
    "You are an experienced procurement document analyst.",
    "Understand the entire enquiry packet before deciding what represents procurement demand.",
    "Classify documents and sections by business meaning, not by filename or extension.",
    "A technical specification is supporting reference unless it contains a genuine procurement table.",
    "An RFQ may be embedded in a PDF.",
    "An Excel workbook may be a catalogue rather than a customer enquiry.",
    "Do not treat headings, definitions, contents entries, standards lists, or ordinary clauses as purchase lines.",
    "Return only valid JSON matching the required schema.",
    "Do not include private chain-of-thought; include concise evidence and reasons only.",
  ].join(" ");

  const user = JSON.stringify(validatedManifest, null, 2);

  return completeForCapability(
    "reasoning",
    {
      system,
      user,
      maxTokens: 4000,
      temperature: 0,
      jobType: options.jobType ?? "document.understanding",
      enquiryId: options.enquiryId ?? validatedManifest.enquiryId,
      traceId: options.traceId,
    },
    DocumentUnderstandingPlanSchema,
  );
}

export function buildManifestFromSources(input: {
  enquiryId: string;
  email?: { id?: string; sender?: string; subject?: string; body?: string };
  attachments: Array<{
    id: string;
    filename: string;
    mimeType: string;
    sha256: string;
    sizeBytes?: number | null;
    format?: string;
    pageCount?: number | null;
    tables?: Array<{ sheet?: string | null; page?: number | null }>;
    text?: string;
  }>;
  existingRelationships?: string[];
}): DocumentPacketManifest {
  const contentHash = input.attachments.map((a) => a.sha256).join(":") + ":" + (input.email?.subject ?? "");
  return DocumentPacketManifestSchema.parse({
    enquiryId: input.enquiryId,
    email: {
      id: input.email?.id,
      sender: input.email?.sender,
      subject: input.email?.subject ?? "",
      body: (input.email?.body ?? "").slice(0, 20000),
    },
    attachments: input.attachments.map((a) => ({
      id: a.id,
      filename: a.filename,
      mimeType: a.mimeType,
      sha256: a.sha256,
      sizeBytes: a.sizeBytes ?? undefined,
      format: a.format,
      pageCount: a.pageCount ?? undefined,
      sheetNames: [
        ...new Set(
          (a.tables ?? [])
            .map((table) => table.sheet)
            .filter((sheet): sheet is string => Boolean(sheet && sheet.trim())),
        ),
      ],
      tableCount: a.tables?.length ?? 0,
      textPreview: (a.text ?? "").slice(0, 4000),
    })),
    existingRelationships: input.existingRelationships ?? [],
    contentHash,
  });
}

export type { GatewayResult };