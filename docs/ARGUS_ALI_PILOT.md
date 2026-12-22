# Argus pilot release: Ali (19 December 2026)

## Decision

Do not turn on unattended live email or purchasing on the strength of local tests alone. Start with an owner-only walkthrough using synthetic records and recording transport. A live pilot is a separate gate, not a side effect of this checklist.

## Before the walkthrough

- Use a positively identified isolated workspace, database, and storage. Confirm the worker heartbeat and verify that no live outbound transport is active.
- Show Ali the Sales and Procurement cards separately. Distinguish a mailbox that can read from one granted `Mail.Send`. A disconnected role must not silently fall back to a different mailbox.
- Run a synthetic enquiry, check one grouped RFQ per supplier, then review the verified supplier basket. Select an alternate and check that the exact offer stays selected after reload. The change must not send email.
- Open Ask Argus while viewing one enquiry, then another. Check the current record and source links. Verify that staff do not see the owner drawer or financial details.
- In Approvals, check recipient, from-address, totals and PDF before sending via recording transport. Verify the customer quote goes from Sales, the supplier purchase goes from Procurement only after exact-version customer acceptance and owner approval, and a replay does not send twice.

## Before any live mail or purchase commitment

- Confirm the target deployment, backup and restore point, migrations, storage and worker. Keep the existing production tenant and records untouched.
- Have Ali or his approved administrator authorize the two intended mailbox identities. Verify the account address and role independently; grant only the intended consent. Do not enable a legacy connector as a workaround.
- Run a separately authorized pilot with approved recipients. Verify real threading and attachments, duplicates, wrong-inbox handling, recovery after a connection failure, and the human approval points. Start with low volume and reviewed send permissions.
- Measure search/model spend and latency with a representative staged workload before claiming the AED 1,500 monthly ceiling. Synthetic and mocked checks do not prove live cost.
- Do not change an offer while approval or dispatch of its related unsent document is in progress. Keep owner approval and commercial send separate. The application locks selection, approval and commercial dispatch, and rejects stale document bindings.

## Verification recorded on 18 December

- Fresh isolated PostgreSQL: all 43 migrations applied. The release snapshot passed 25 integration tests and TypeScript checking.
- Recording transport proved grouped 50- and 20-line requests, exact approved PDF dispatch in single and split modes, quote-version acceptance, and idempotent supplier purchase flow. The approval and Ask Argus browser suite passed 8/8 across desktop and mobile after adding the missing modal-slot fallback.
- Independent final checks passed for exact/equivalent supplier pins (6/6 on disposable PostgreSQL) and split mailbox worker/consent/sender safeguards (35 mocked cases). Live Outlook consent, mailbox delivery, staging credentials, and monthly operating cost have not been measured or verified.
- Walkthrough prompt: would Ali pay AED 900 more to receive this representative order two days earlier? In the fixture, compare AED 78,400 / 5 days with AED 79,300 / 3 days, then trace the chosen offer to the supplier evidence and preview the customer PDF. These are fictional figures, not a current customer quote.

The production-mode build completed locally. This does not verify deployment or production configuration.


## Synthetic sourcing load

The opt-in test `tests/argus-company-rounds-load.test.ts` passed with 100 enquiries, 1,000 lines, 400 product groups, and nine recorded supplier requests. Round processing took 9.3 seconds and replay added zero sends. A partial reply fanned out to the nine expected customer lines; replay added no new offer versions. The test started from prequalified synthetic supplier data in a dedicated loopback database and prohibited HTTP. It does not establish live discovery, 200-email processing time, real provider delivery or monthly cost.

## Separate Gmail setup

In Settings → Email intake, use **Add Sales Gmail** for customer enquiries, quotations and invoices. Use **Add Procurement Gmail** for supplier RFQs, replies, negotiations, and purchase documents. Enter the intended address and authorize that exact Google account. The read connection and sending permission are separate. Verify both roles show their own address and successful sync; approve Gmail sending only when you are ready for that role to send. Do not substitute the legacy single mailbox for either role.

For the walkthrough, put supplier replies through Procurement, compare the recorded offers, and stop at Approvals when the customer quotation draft is ready. The purchase draft requires the accepted quote, and the customer invoice draft is created after eligible delivery is recorded. Neither is sent simply by preparing or approving a draft. On a later authorized send, use **Approve & Send** or **Send approved document** in Argus, not the mailbox.

Synthetic mail and search tests verify application behavior, not permissions, external email delivery, supplier response times, or live model/search costs. Before live rollout, confirm both intended accounts consent and carry out a separately approved low-volume pilot.

### Expanded Gmail and workflow checks

- An isolated Gmail adapter run ingested, extracted, and stock-checked 100 synthetic Sales enquiries. Five misrouted messages were quarantined; replay duplicated no work. No real Google requests were made.
- In a separate 100-enquiry workflow simulation, Argus used recorded Procurement RFQs, captured two verified test supplier replies and compared offers for all 100 enquiries. It prepared 100 priced customer quotation drafts with pending owner approvals and transmitted no commercial drafts. This is not a live email throughput or deliverability claim.
- Grouped negotiation and the Procurement purchase/Sales invoice Send controls were checked separately with recording transport. No live owner, customer, or supplier email was sent. The invoice check used recorded proof of delivery before drafting.

## Acceptance decision: supervised pilot vs. paid unattended service

A private, recording-only demo is not acceptance of production service. A green test
suite or a mailbox with sending consent is not delivery proof. Review the feature
scope actually promised before a decision on the AED 15,000 commitment. This is
a product-readiness decision, not a valuation or a projection of returns.

Record the exact candidate and deployed revision, evidence type (local simulation,
provider acceptance, recipient receipt, or customer acceptance), date, and reviewer
for each gate below. Keep source messages and attested private evidence in the
authorized workspace, not in Git. A status check or field named "verified" alone
is not evidence.

1. **Final combined release:** type check, production build, login and worker
   health on the intended revision; full tests pass without unexplained failures.
   Exercise a separately isolated deployment and restore. Keep automatic sending
   and purchasing disabled in the demo. Record who can pause the worker and
   what to do with ambiguous send receipts so nothing is sent twice.
2. **Meaning and supplier fit:** grade previously unseen, representative
   in-scope requests without using their answers for tuning. Cover a straightforward
   exact maker/part with units and quantity, a multi-line partial quote, and a
   change/reminder/notice that must not start new sourcing. Verify every
   critical field and current supplier evidence, not just the product description.
   No invented fields, wrong recipient or repeated send. Show safe holds, missing
   coverage, and normal completions as separate counts; do not claim that holding
   every request is success. Agree the coverage expectation with the owner.
3. **Approved live round-trip:** only with separate authorization, use a fresh
   non-sensitive case and exact pre-approved recipient(s) in the intended workspace.
   Confirm distinct Sales/Procurement identities (not aliases), allowed sender,
   provider acceptance, independent recipient receipt and reply matched by the
   intended thread. On timeout, retry, and reprocessing verify exactly one RFQ.
   A simulated provider receipt, self-check, or Sent Items entry alone is not an
   end-to-end supplier test. Do not use historic customer mail or other tenants.
4. **Commercial close, if sold:** show price, exact specs, quality evidence and
   delivered lead time side by side; request unavailable facts rather than
   inventing them. Demonstrate supplier purchase and customer invoice drafts
   separately, with correct roles, exact recipients, prices and approvals, and
   no charge/purchase/send merely from preparing or reloading a draft.
5. **Operational and commercial fit:** verify Ali's data isolation, retention and
   deletion scope, backup/restore, owner escalation workflow and spend/latency
   against agreed limits on a representative pilot. Ensure both sides agree on
   deliverables, limits and support before the commitment. Provider charges,
   supplier stock and commercial savings are not established by local fixtures.

Record the decision as **demo only**, **approved supervised pilot**, or **approved
paid scope**. A narrow supervised pilot is not authorization for unattended
operations, contacting Ali, charging or accepting funds, or production deployment.
