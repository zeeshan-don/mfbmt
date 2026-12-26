# Argus workflow and authority

This record describes the local application, not a deployment. At admission the persisted inbound message, tenant, direction, sender and current authored body are evidence. A footer, quoted historical demand, a reference sheet or a detached offer is not a new purchase request.

| Stage | Authority | Never inferred |
|---|---|---|
| Intake | Classify the current request and link source rows or attachments to the message, not just extracted strings. | Sender confirmation, quantity from quoted history, a product from a signature. |
| Stock | Credit only verified, current and SKU-compatible available stock; reserve and account separately. | Unavailable inventory is not zero inventory. |
| Discovery | A source-backed description can support a catalogue search for relevant suppliers without specifying every variant. | A relevant lead does not prove a stock balance, contact or offer. |
| Supplier RFQ | A bounded price/availability question may quote the original wording and request variants. Check tenant, policy, current source, inventory basis, eligible contact, Procurement mailbox, deduplication and delivery state. | A price enquiry is not a technical selection, authorized substitute, customer quote or purchase. |
| Supplier response | Bind an authored current offer to the actual request, line, supplier, revision and offered quantity. Preserve deviations and conditions. | Prior mail, an unspecified currency or quoted alternative does not become an accepted price. |
| Customer quotation | Explicit price basis, lead time, costs and margin; draft from Sales. Owner approves the outward quotation. | A provider simulation or a recorded draft is not delivered mail. |
| Purchase | Require the customer’s authenticated acceptance of the current quote, exact commercially eligible goods and the owner's separate final commitment. | No automatic purchase, inferred acceptance, duplicate send or purchase upon customer quotation alone. |

## Existing integration points

- The native case worker (`src/lib/procurement/caseRuntime.ts`, `runAgentFirstCase`) owns current procurement execution. Its case frame and tools persist source versions, decisions, evidence and operations; the case Governor investigates bounded recoverable failures. The retired unattended, company-round and V1 executors do not run current cases. Historical identifiers, evidence and receipt reconciliation remain readable and auditable.
- Source reconstruction: `src/lib/intake/bodyScheduleProof.ts`. It validates original body spans; compact numbered requests preserve printed serial, description, quantity and printed unit.
- Row readiness for exact procurement: `src/lib/workflow/procurementReadiness.ts`. This is distinct from the narrow nonbinding lane in `src/lib/workflow/sourceBackedOptions.ts`.
- Sourcing: `src/lib/unattended/vendorOptionsDiscovery.ts`, `discovery.ts`, `planning.ts`. Options-only evidence must not mark candidates exact-qualified.
- Native request preparation: `src/lib/procurement/responsesSourcing.ts` and `nativePreliminaryOptions.ts`. The exact native operation, active case ownership, current verified recipient and applicable owner grant are independently rechecked at dispatch. Production delivery and historical receipt reconciliation require independent proof.
- Sales/purchase: `src/lib/workflow/quotations.ts`, `src/lib/unattended/resale.ts`. Preserve distinct approvals.
- No production changes, credentials or real supplier contacts belong in the acceptance tests. Keep data-bearing replay records and provider traces out of public Git.
