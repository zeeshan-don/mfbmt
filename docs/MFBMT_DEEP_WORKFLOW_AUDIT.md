# MFBMT deep-workflow audit — current checkpoint

Date: 29 November 2026

This document is a current-code checkpoint, not an assertion that historic audit findings are still present or that staging integrations have passed.

| Requirement | Classification | Evidence |
| --- | --- | --- |
| Product-evidence regex has no control character | IMPLEMENTED / UNIT_TESTED | `src/lib/ai/segmentation.ts`; `tests/semantic-extraction.test.ts` |
| Customer enquiry email tables | IMPLEMENTED / UNIT_TESTED | Existing `Message.bodyTablesJson`, `parseInboundBody()` and MSG golden case |
| Supplier-reply HTML tables | IMPLEMENTED / UNIT_TESTED | `SupplierEmailReply.bodyTablesJson`; Gmail/Graph route through `ingestSupplierReply()` |
| Customer-acceptance HTML tables | IMPLEMENTED / UNIT_TESTED | `CustomerAcceptanceReview.bodyTablesJson`; Gmail/Graph route through `ingestCustomerAcceptanceReply()` |
| OEM current/old part-number-first research | IMPLEMENTED / UNIT_TESTED | `research/planner.ts`; `deep-research-planning.test.ts` |
| Per-enquiry finite research ceiling | IMPLEMENTED | Default AED 25 in `research/limits.ts` and environment schema |
| Provider rate cards, actual-cost ledger and atomic daily/monthly reservations | NOT_IMPLEMENTED | Current research still tracks estimated AI cost only; do not claim total provider-spend enforcement |
| Supplier invoice extraction and line-level three-way match | NOT_IMPLEMENTED | Recorded as a known limitation in `STATUS.md` |
| Live staging commercial transaction | BLOCKED | No verified providers or controlled mailboxes |

## Regression execution note

Source type-checking, Prisma validation and lint were run in this checkout. Database-backed tests did not start because the local isolated PostgreSQL endpoint was down. The build was not marked as passed because the existing `.next` cache returned `EPERM`; it was deliberately preserved.

## Required next release gates

1. Start isolated PostgreSQL and run the full Vitest, migration, concurrency and Playwright suites.
2. Implement and test provider rate cards, AED FX evidence, atomic reservations and actual-cost reconciliation before enabling paid Deep Research in production.
3. Configure staging storage, AI/search/OCR providers and controlled customer/supplier mailboxes; then run the browser commercial workflow without Production access.
