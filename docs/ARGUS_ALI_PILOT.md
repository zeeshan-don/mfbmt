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
- Have Ali or his approved administrator authorize the two intended Outlook identities. Verify the account address and role independently; grant only the intended consent. Do not enable a legacy connector as a workaround.
- Run a separately authorized pilot with approved recipients. Verify real threading and attachments, duplicates, wrong-inbox handling, recovery after a connection failure, and the human approval points. Start with low volume and reviewed send permissions.
- Measure search/model spend and latency with a representative staged workload before claiming the AED 1,500 monthly ceiling. Synthetic and mocked checks do not prove live cost.
- Do not change an offer while approval or dispatch of its related unsent document is in progress. The current preflight guard is not a shared atomic claim across selection, approval and dispatch; verify concurrency before unattended live operation.

## Verification recorded on 18 December

- Fresh isolated PostgreSQL: all 43 migrations applied. The release snapshot passed 25 integration tests and TypeScript checking.
- Recording transport proved grouped 50- and 20-line requests, exact approved PDF dispatch in single and split modes, quote-version acceptance, and idempotent supplier purchase flow. The approval and Ask Argus browser suite passed 8/8 across desktop and mobile after adding the missing modal-slot fallback.
- Independent final checks passed for exact/equivalent supplier pins (6/6 on disposable PostgreSQL) and split mailbox worker/consent/sender safeguards (35 mocked cases). Live Outlook consent, mailbox delivery, staging credentials, and monthly operating cost have not been measured or verified.
- Walkthrough prompt: would Ali pay AED 900 more to receive this representative order two days earlier? In the fixture, compare AED 78,400 / 5 days with AED 79,300 / 3 days, then trace the chosen offer to the supplier evidence and preview the customer PDF. These are fictional figures, not a current customer quote.

The production-mode build completed locally. This does not verify deployment or production configuration.


## Synthetic sourcing load

The opt-in test `tests/argus-company-rounds-load.test.ts` passed with 100 enquiries, 1,000 lines, 400 product groups, and nine recorded supplier requests. Round processing took 9.3 seconds and replay added zero sends. A partial reply fanned out to the nine expected customer lines; replay added no new offer versions. The test started from prequalified synthetic supplier data in a dedicated loopback database and prohibited HTTP. It does not establish live discovery, 200-email processing time, real provider delivery or monthly cost.
