import { describe, expect, it } from "vitest";
import { DocumentPacketManifestSchema, DocumentUnderstandingPlanSchema, buildShadowComparison } from "../src/lib/intake/documentUnderstanding";

describe("document understanding foundation", () => {
  it("validates a packet manifest", () => {
    const manifest = {
      enquiryId: "enq-1",
      email: { subject: "RFQ", body: "please check attached" },
      attachments: [{ id: "a1", filename: "SS MATERIAL.xlsx", mimeType: "application/xlsx", sha256: "abc", textPreview: "..." }],
      contentHash: "hash-1",
    };
    expect(() => DocumentPacketManifestSchema.parse(manifest)).not.toThrow();
  });

  it("validates an understanding plan", () => {
    const plan = {
      enquiryPurpose: "Request quotation for materials",
      primaryDemandSources: [{ documentId: "a1", reason: "workbook contains 47 material rows", evidence: [{ documentId: "a1", location: "Sheet1 row 2", excerpt: "EQ-TEE...", reason: "product row" }] }],
      supportingReferences: [],
      commercialDocuments: [],
      inventoryDocuments: [],
      sectionClassifications: [],
      documentRelationships: [],
      duplicateSources: [],
      contradictions: [],
      ambiguities: [],
      excludedRegions: [],
      extractionStrategy: [{ documentId: "a1", action: "extract_demand", sections: ["Sheet1"], tables: ["Sheet1"], pages: [], reason: "primary demand" }],
      recommendedNextSteps: [],
    };
    expect(() => DocumentUnderstandingPlanSchema.parse(plan)).not.toThrow();
  });

  it("builds a shadow comparison without authorizing extraction", () => {
    const plan = DocumentUnderstandingPlanSchema.parse({
      enquiryPurpose: "x",
      primaryDemandSources: [{ documentId: "a1", reason: "r", evidence: [] }],
      supportingReferences: [{ documentId: "a2", reason: "r", evidence: [] }],
      commercialDocuments: [],
      inventoryDocuments: [],
      sectionClassifications: [],
      documentRelationships: [],
      duplicateSources: [],
      contradictions: [],
      ambiguities: [{ description: "unclear quantity", documentIds: ["a1"], evidence: [] }],
      excludedRegions: [{ documentId: "a2", region: "headings", reason: "not demand", evidence: [] }],
      extractionStrategy: [{ documentId: "a1", action: "extract_demand", sections: [], tables: [], pages: [], reason: "r" }],
      recommendedNextSteps: [],
    });
    const cmp = buildShadowComparison({ existingExtractionItemCount: 47, plan, allDocumentIds: ["a1", "a2"] });
    expect(cmp.shadowOnly).toBe(true);
    expect(cmp.planPrimaryDemandSourceIds).toEqual(["a1"]);
    expect(cmp.unresolvedAmbiguities).toHaveLength(1);
  });
});