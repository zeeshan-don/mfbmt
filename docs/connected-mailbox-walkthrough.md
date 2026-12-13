# Connected mailbox walkthrough (email flow)

This walkthrough uses the real connector or approved forwarding path. It does not send live email until the test inboxes and sending are explicitly approved.

## Prerequisites
- A buyer test mailbox that is allowed to send to the company procurement address.
- A company procurement mailbox connected through the approved connector or forwarding setup.
- For the pilot, the company mailbox is Microsoft 365 / Outlook.
- Demo or test tenant data loaded.
- `procurement.automation` policy set to the agreed test values.

## Steps
1. Send one ordinary RFQ email from the buyer test mailbox to the company procurement address.
   - Include one clear purchase line and a buyer target budget.
   - Keep the subject and body simple.
2. Wait for capture.
   - Confirm one `ProcurementEmailMessage` row with status `LINKED`.
   - Confirm one RFQ quote linked to the purchase line.
   - Confirm one buyer target offer recorded.
3. Confirm the independent check.
   - Confirm at most one independent RFQ was created.
   - Confirm it is marked `excludedFromCounteroffer`.
4. Ingest or wait for the supplier reply.
   - Confirm one supplier offer is created.
   - Confirm one counteroffer draft or approval is created.
   - Confirm only one counteroffer is sent from the company procurement address.
5. Open Assistant.
   - Confirm the same purchase shows the buyer target, supplier original offer, revised supplier price, and best independent quote.
   - Confirm the saving is measured from the supplier's first written offer.
6. If the supplier sends a revised quote, confirm the older decision package becomes `STALE` and a new pending package appears.
7. Approve or reject the final decision in Assistant.
   - Confirm the decision package status changes.
   - Confirm no second counteroffer is sent.

## Outlook identifier check before automatic negotiation
- The Microsoft Graph sync requests `id`, `conversationId`, `internetMessageId`, and the message headers.
- `conversationId` is used as the provider thread id. `internetMessageId` and the `In-Reply-To` / `References` headers are used to match a supplier reply to the RFQ it answers.
- Graph `sendMail` does not return a message id. The system therefore keeps the thread id and the correlation token in the subject or body, and matches replies by thread first, then headers, then token.
- Automatic negotiation should stay off until one supervised Outlook reply has been matched correctly and the owner has reviewed the matched RFQ and supplier offer.


## Three test inboxes needed for the supervised Outlook pilot
1. Buyer test inbox — sends the RFQ to the company procurement address.
2. Company procurement inbox — the connected Microsoft 365 / Outlook mailbox that receives and sends supplier mail.
3. Independent supplier test inbox — receives the independent price check and replies with a comparable quote.

All three must be approved by the operator before any live send. Until then, use demo mode simulated delivery, which records `SENT` without transmitting.

## Where to check that the original reply was matched
- `SupplierEmailReply` row for the supplier reply, with `matchingStatus` = `MATCHED`.
- `SupplierEmailReply.supplierQuoteId` points at the RFQ quote created for the outbound buyer email.
- `SupplierEmailReply.providerThreadId` (Outlook `conversationId`) and `internetMessageId` / `In-Reply-To` / `References` agree with the original RFQ.
- `SupplierOffer` created from that reply carries the same `supplierQuoteId` / enquiry item as the RFQ.

## What confirms the counteroffer stayed with the right purchase
- The counteroffer `SupplierQuote` has `kind` = `NEGOTIATION_COUNTEROFFER`, `sourceQuoteId` = the original RFQ quote, and the same `providerThreadId`.
- Its `enquiryItemId` and `supplierId` match the original purchase line and supplier.
- The decision package for that enquiry shows the buyer target, supplier original offer, revised price, and best independent quote together.
- No second counteroffer is created when the reply is replayed.

## Live send approval
Live sends remain disabled until the operator explicitly approves:
- buyer test inbox
- company procurement inbox
- connector or forwarding path
- sending from the company procurement address

## Local proof already run
- `npx tsc --noEmit`
- `npx eslint` on changed files
- `TEST_DATABASE_URL=... npx vitest run tests/supplier-email-ingest.test.ts` (6 passed)
- `TEST_E2E_DATABASE_URL=... npx playwright test tests/e2e/procurement-email-flow.spec.ts --project=desktop` (passed)
- `TEST_E2E_DATABASE_URL=... npx playwright test tests/e2e/procurement-email-flow.spec.ts --project=mobile` (passed)
- `npm run build`

## Gaps
- Live connector capture was not exercised in this pass.
- Live mailbox permissions and forwarding rules were not verified.
- Multi-recipient and multi-thread edge cases were not exercised.
- Prisma `EPERM` was not encountered; if it appears, retry after stopping the dev server and regenerating the client.