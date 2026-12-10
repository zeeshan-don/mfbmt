# Procurement ingestion repair

```mermaid
flowchart TD
  U[Inbound attachment] --> S[Tenant-scoped attachment storage]
  S --> C[Package read and parser-version cache]
  C --> F[Content detection and native parser]
  F --> E[Text, workbook cells, PDF pages and tables, OCR or image evidence]
  E --> P[Procurement packet role and row mapping]
  P --> N[Deterministic product normalization]
  P --> A[AI extraction for eligible demand evidence]
  P --> R[Technical reference evidence]
  N --> V[Source verification and review findings]
  A --> V
  R --> V
  V --> D[Enquiry lines and review summary]
```

| Stage | Implementation and dependency | Output and failure handling |
| --- | --- | --- |
| Upload | `ingestInboundMessage` and `resolvePendingMedia` in `src/lib/workflow/enquiry.ts`, `assertAllowedUpload` and `saveAttachmentForOrganization` in `src/lib/storage.ts` | Validated attachment and tenant-scoped storage key. The package reads the checked original; file failures require review. |
| Package and cache | `extractEnquiryById` calls `processDocumentPackage`; Prisma stores attachment processing results | Cache reuse checks the parser version. Native tables, pages and metadata are persisted. Vision payloads are regenerated from stored originals. |
| Detection | `analyzeDocument` and `detectDocumentFormat` | Content-derived format, MIME mismatches, parser status and quality. Unsupported formats, encryption and timeouts result in explicit statuses. |
| Native workbook | `extractExcel`, `loadExcelWorkbook`, ExcelJS and `captureWorkbookCell` | Sheet, row, cell address, raw or cached formula value, merge and visibility flags. Human-readable row summaries are derived separately. Sheet and row limits can require partial review. |
| Native PDF | `extractPdf`, MuPDF and pdf-parse | Page text and human page numbers. The flat pdf-parse fallback can lose reliable layout. Low-text pages can be rendered for OCR or configured vision. |
| Native images | `extractImage`, Sharp and Tesseract | Decoded, oriented raster input and OCR text. Bounded visual inputs are transient. Unreadable content is routed for review. |
| Classification and rows | `classifyProcurementPacket` and `readDemandTable` | Role, source identity and one row per demand line. Technical references stay out of demand parsing. Before repair the mapped row dropped secondary dimensions and unrecognized columns even when ExcelJS had read them. |
| Products and validation | `extractProcurementRows`, `finalizeItems`, `verifyProcurementRows` and `technicalEvidence` | Source rows accompany normalized products. Existing technical linking uses a unique locator and records conflicts without overwriting source evidence. Missing units are warnings. |
| AI | `src/lib/ai/extract.ts` | Eligible demand sources supply native text, rows and available images. Model output is schema-validated. Structured procurement rows take the deterministic path. |
| Result | `extractEnquiryById` and the enquiry document review | Prisma persists line evidence and uses source keys to reconcile reruns. A review summary surfaces incomplete or unsupported attachments. |

## Baseline reproduction

The native parser and deterministic packet ran on the original documents. ExcelJS returned 47 SS MATERIAL and 19 Manual Valves rows. The latter summed to 107 with unspecified units. The product on SS MATERIAL row 21 lost both size fields. Manual Valves retained certification but dropped project and drawing columns from product output. MuPDF read all 115 pages and the packet identified the PDF as a technical reference, with zero structured tables.

## Repairs and their verification

| Files | Change and coverage |
| --- | --- |
| `src/lib/intake/procurementTable.ts`, `procurementPacket.ts`, `src/lib/catalog/normalize.ts` | Map both end sizes and drawing status, retain customer and headerless cells by address and keep repeated products distinct. Product normalization uses the stated size column. The inch parser preserves decimals and fractions, fixing false size mismatch findings on the valves schedule. The workbook tests exercise the native reader, packet and verifier. |
| `src/lib/intake/documents-core.ts`, `pdfTables.ts`, `formats.ts` | Rebuild digital tables from visible ruling geometry and positioned native text. Keep page, caption, section, cell boundaries, blank cells and nearby labeled notes. Recognize a continuation when consecutive fragments repeat the table number and headers. Preserve the original page and flag uncertain table layout. Render scanned and review pages at bounded dimensions. Controlled PDF tests exercise exact columns, notes, mixed pages, scan OCR and corrupt input. |
| `src/lib/intake/technicalClauses.ts`, `procurementPacket.ts`, `src/lib/workflow/enquiry.ts`, enquiry page | Rank subtype-specific excerpts and structured rows from the package's technical references. Retain document number, revision, page and table source when available. Show the applicability status separately from evidence linked by a unique item identifier. The ADNOC reproduction verifies that candidate evidence points to the original document and stays unverified. |
| `src/lib/intake/documents-core.ts`, `documentIntelligence.ts` | Apply EXIF orientation, fit within bounded dimensions, composite transparent images against white and retain Tesseract confidence. Render vision inputs when configured. Low-confidence and unreadable results require review. Keep safe parser errors and report partial extraction. Controlled JPEG, transparent PNG and blank-image tests invoke Sharp and Tesseract. |
| `src/lib/ai/extract.ts` | Serialize table columns, title and section with escaped cell values. Explicitly mark context omitted from the request and prompt the model to distinguish observed evidence, normalized fields and unverified requirements. AI suites use controlled provider responses. |
| `src/lib/intake/documentPackage.ts`, `documentIntelligence.ts`, `src/components/document-review.tsx` | Advance the attachment parser version, cache page evidence, and retain the prior version if a storage read falls back to historical extraction. Expose a downloadable report with format, parser version, counts, native duration and issue codes. The cache integration test seeds old parser output and verifies it is replaced from original bytes. |
| `package.json`, `scripts/repro-procurement-workbooks.ts`, `tests/ss-material-ingestion.test.ts`, `tests/procurement-originals.test.ts`, `tests/procurement-media.test.ts`, `tests/document-intelligence.test.ts` | Include the archive's reproduction command and extend regression coverage. The CLI reports aggregate counts and verification codes. Original procurement file bytes stay outside source control. |

## Original file results

- **SS MATERIAL.xlsx** produced 47 independently sourced products. Source row 21 retains End1Size 3 and End2Size 2. The unit groups were 42 rows totaling 863 pcs and five rows totaling 608.351 m. The regression checks the original descriptions, quantities and unit spellings.
- **Manual Valves - Air Cooler Upgrade.xlsx** produced 19 independently sourced products. Final QTY totaled 107 and all units stayed null. The regression checks the source size, certification, drawing, both customer columns, original descriptions and per-row quantities.
- **ADNOC AGPS-SP-PI-003, revision 00** retained all 115 page records and classified as `TECHNICAL_SPECIFICATION` with the package role `TECHNICAL_REFERENCE`. The parser returned 43 table regions, including results associated with all 18 numbered captions. Tests checked sections 10, 13, 14, 15, 16 and 20 and Appendix 1. They verified the exact Table 1 headings and first row value. Complex layout candidates remained marked for review. The number of detected regions measures extraction output and includes unnumbered layouts. Five repeated reads under forced JavaScript garbage collection returned the same counts after replacing the MuPDF device callback path with direct content-stream reads.
- **Images** passed native OCR with a real repository WebP RFQ photo and controlled JPEG and transparent PNG fixtures. A blank fixture remained unreadable. A raster-only PDF page was rendered and read through Tesseract.
- **Original-file persistence** exercised inbound attachment validation and private storage, enquiry creation, package analysis and persisted product lines in an isolated PostgreSQL test tenant. A forced rerun returned the same 66 active line IDs and source keys. Test copies were removed after the run.

## Current limits

- Borderless layouts, drawings, ambiguous merged cells and scanned table layouts still require source-page review. The page reference remains available for manual comparison. Agreement across every PDF table cell and every appendix drawing has not been established.
- Clause retrieval uses local keywords and attachment metadata. The repository has no existing vector index. Semantic retrieval, authoritative revision precedence, and applicability checks across conflicting specifications remain open. Candidate scores never certify conformance.
- OCR accuracy across other real procurement images, HEIC conversion and live provider connectivity were not verified. The text/image model still has explicit request size limits.
- The download includes native parser counts, durations, source-preservation indicators and safe issue codes. Timings through product identification, retrieval and validation are not yet tracked per attachment. Worksheet-level parser exception recovery and a shared retryability taxonomy remain incomplete.

## Staging and rollback

There is no Prisma schema or migration change. Use Node 24 and the locked dependencies. On an isolated staging database, run the validation commands below and reprocess a copy of the three original attachments through an authenticated staging enquiry. Compare product counts, original descriptions, units and field evidence. Check the document review for partial-layout warnings and download its diagnostics. Verify repeats retain the same source keys. Deploy the application and its worker from the same revision through the existing release workflow.

To roll back, restore the previous application and worker revision together. The previous parser ignores cached rows written under the newer version and will re-read original files as needed. Preserve line history and original attachments. Reprocess a staging copy before scheduling any production reruns.

```powershell
$env:MFBMT_PROCUREMENT_FIXTURES = '<private fixture directory>'
$env:TEST_DATABASE_URL = '<fresh isolated PostgreSQL test database URL>'
npm run repro:procurement-workbooks -- '<SS MATERIAL.xlsx>' '<Manual Valves - Air Cooler Upgrade.xlsx>'
npm test -- tests/ss-material-ingestion.test.ts tests/procurement-originals.test.ts tests/procurement-media.test.ts tests/ogs-procurement-packet.test.ts
npm test
npm run typecheck
npm run build
```

## Test execution

The checks used Node 24.18.0 and a fresh loopback PostgreSQL test database. The focused counts below exclude tests filtered by `-t`.

| Command or selection | Exit | Passed | Failed | Filtered |
| --- | ---: | ---: | ---: | ---: |
| `npm run repro:procurement-workbooks` with both originals | 0 | 2 workbooks | 0 | 0 |
| `npm test` with the workbook/Excel selection | 0 | 4 | 0 | 2 |
| `npm test` with the PDF selection | 0 | 4 | 0 | 5 |
| `npm test` with the image OCR/WebP selection | 0 | 6 | 0 | 6 |
| `npm test` with the packet and original-file persistence selection | 0 | 5 | 0 | 2 |
| `npm test` with the multimodal, semantic AI, industrial and supplier AI extraction suites | 0 | 63 | 0 | 0 |
| `npm test` full suite with original-file fixtures | 0 | 905 | 0 | 0 |
| Standalone static-render check of the diagnostic download | 0 | 1 | 0 | 0 |
| `npm run typecheck` | 0 | — | — | — |
| ESLint on changed TypeScript files | 0 | — | — | — |
| `npm run build` with `NEXT_DIST_DIR=.next-verify` and isolated database config | 0 | — | — | — |

The static-render check decoded the download and checked that filenames, source text, internal attachment identifiers and raw parser messages were excluded.

An earlier full run on the pre-existing test database surfaced stale queue fixtures as well as image compatibility and PDF note regressions. The final full run used a clean test database and the repaired code. A build retry repaired a MuPDF declaration type error and completed the optimized build, type validation and page generation.
