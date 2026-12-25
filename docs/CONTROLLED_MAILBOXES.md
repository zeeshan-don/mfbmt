# Controlled mailboxes and outbound allowlist

The commercial acceptance run (customer intake → supplier RFQ → supplier replies → customer PO →
supplier invoice) is only possible with mailboxes dedicated to testing. It must never be run against real
supplier or customer addresses.

## 1. Create the mailboxes

Use any provider you can administer. Keep them on a domain you own for test only (`.test` addresses work
for allowlisting but **cannot receive mail**, so use a real domain you control for the receiving side).

| Identity | Purpose | Suggested address |
|---|---|---|
| Company Sales | Receives customer enquiries; sends owner-approved customer pricing | `staging-sales@your-test-domain.tld` |
| Company Procurement | Sends supplier RFQs, receives supplier responses, sends owner-approved purchases | `staging-procurement@your-test-domain.tld` |
| Customer | Sends the RFQ email, receives the quotation, replies with a PO | `staging-customer@your-test-domain.tld` |
| Supplier A | Receives RFQ, replies with unit prices + a PDF quotation | `staging-supplier-a@your-test-domain.tld` |
| Supplier B | Receives RFQ, replies with an Excel price list, different MOQ/currency/lead time | `staging-supplier-b@your-test-domain.tld` |

Rules:

- Never use a real supplier address, even as a "test".
- Never forward a staging mailbox to a real inbox that triggers auto-replies to suppliers.
- Give each mailbox its own password and MFA; store credentials in your password manager, not in the repo.

## 2. Connect the two company mailboxes (owner action)

1. Sign in as the owner on **staging only**.
2. Settings → Microsoft 365 / Outlook (or Gmail) → **Connect**.
3. Connect and verify each distinct account for its intended role (Sales or Procurement). Record its provider account ID and address as well as the Argus mailbox connection ID. Grant the permissions:
   - Read: `Mail.Read` (and `Mail.ReadWrite` if moving/flagging is expected).
   - Send: the explicit Mail.Send consent, which is a **separate** consent from connecting. A read-only
     connection can read replies but will refuse every send — the app reports that as `FAILED_SAFE`.
4. Return to Settings and confirm the mailbox shows **Verified**.
5. Run the Integrations check for that provider; it reads only profile/metadata and sends nothing.

## 3. Turn on the outbound allowlist (staging only)

Set these on the **Preview** environment:

```
E2E_OUTBOUND_MODE=allowlist
E2E_OUTBOUND_ALLOWLIST=staging-sales@your-test-domain.tld,staging-procurement@your-test-domain.tld,staging-customer@your-test-domain.tld,staging-supplier-a@your-test-domain.tld,staging-supplier-b@your-test-domain.tld
```

Behaviour (`src/lib/email/outbound-guard.ts`):

- `allowlist` — only the listed addresses may receive mail.
- `deny` — nothing may be sent, regardless of the list.
- Empty list with either mode — everything is denied.
- An unrecognised value — fails closed, nothing is sent.
- `off` (or unset) — the guard is inert. **Production must stay `off`**; the app refuses to start in
  production with the guard enabled.

Domain entries are supported only for local test configurations, not hosted Preview. Matching is on the full address suffix, so
`supplier@notyour-test-domain.tld` and `supplier@your-test-domain.tld.evil.com` are both denied.

## 4. Verify the guard before running the workflow

1. Send a test RFQ to a listed address → it must be accepted.
2. Attempt a send to any address not in the list → it must be refused with
   "Outbound email is restricted in this test environment and … is not on the allowlist."
3. Confirm the refused message appears in Observability as a safe failure, not as `UNKNOWN`.

`E2E_OUTBOUND_ALLOWLIST` is per-environment. To stop a trial, set mode to `deny`, pause trial dispatch and stop/drain only trial workers. Do **not** set mode to `off` as rollback: that removes the safety restriction.

## 5. What to capture per run

- Provider message id for every outbound message.
- The `outbound_messages` row (status, attempts, recipient) for each send.
- The RFQ correlation token on the supplier email and the matching reply.
- A screenshot of Supplier Replies after sync.

Do not replay a job whose status is `UNKNOWN`; check the provider first (see Observability).


## 6. End-to-end release evidence (not supplied by a green local test)

- Begin with a new staging tenant in its own database, workers, job queues, object storage,
  credentials and provider identities. Pin the exact code/tree and migration version. Never copy
  production tokens, queued messages or reminders into staging. Use an allowlist of **individual
  test addresses**, not the entire domain. Verify all recipients are controlled, with no forwarding.
- With dispatch paused, take a before-snapshot of mailbox/role IDs, job and outbox counts and
  IDs/states of any older work in the trial. A prior real tenant backlog is *not* a test fixture.
  If trial routing or credentials overlap with a real tenant, stop the trial; do not unpause it.
- Use one synthetic, uniquely tagged multi-line enquiry (one in-stock item, one sourced item) and
  an unrelated issued quote as a negative control. Assert source quantities, units, inventory
  coverage, zero routine owner reviews and zero new RFQs for the quote. Only the sourced quantity
  should appear in procurement outreach. Record the grouping, exact recipient and stable RFQ ID.
- Using the actual provider, distinguish a submission ID from delivery: capture the matching
  message in the controlled supplier **recipient** inbox. Reply there; verify the exact supplier,
  RFQ and line association in Argus. Test a duplicate notification and an unrelated controlled
  reply; neither may generate a second RFQ, a second commercial action or a mislinked price.
  If negotiation is exercised, capture each provider message, received copy and correlated reply.
- Check the first owner action is customer-price approval. Before approval there must be no send;
  after approval capture exactly one customer copy from Sales with the agreed totals. A matching
  acceptance from the controlled customer should produce exactly one purchase draft with the correct
  supplier and selected lines. Before its independent owner approval there must be no purchase
  send; after approval capture exactly one purchase copy from Procurement. Confirm repeated jobs or
  button presses do not send another copy. Recipient evidence is mandatory for each claimed delivery.
- Record counts and IDs after the trial; only the new test lineage may change. Leave disputed
  provider outcomes in reconciliation, never automatic resend. Pause the staging tenant, set the
  recipient guard to deny, then confirm no dispatch/in-flight/unknown test messages remain. Preserve
  receipts per trial ID, timestamp and code hash. Do not label simulation, provider submission only,
  or an outcome from another release as real recipient delivery.
- Promotion is separate: verify real tenant pause and inventory of all older queued reminders and
  outbox IDs without dispatch. A narrowly scoped canary may proceed **only** if stale jobs stay
  ineligible and exactly the new enquiry and recipients are authorized. Never globally unpause an
  existing backlog to run a canary.

## Shared carrier mailboxes: one controlled correspondent, two simulated roles

This opt-in route never equates a mailbox owner with two independent businesses. No production operation needs this route. Do not use it to onboard an actual supplier or override an identity, specification, offer, invoice or purchase check.

1. Agree one random 32-hex marker, the two distinct MFBMT carrier addresses, one owner-controlled external address and a UTC window no longer than 24 hours. Verify native sender & receiving control and absence of forwarding without inspecting unrelated mail. Record each rule/folder ID. Do not share OAuth grants or tenant state between staging and production.
2. Only after separate mailbox-rule authorization, create a Gmail user label and a dedicated Graph folder, both named `Argus Trial <marker>`. For new mail only: from the exact controlled owner to Sales Gmail with the marker and buyer-role tag, apply that user label + Skip Inbox; from the owner to Procurement Outlook with the marker and supplier-role tag, move to that folder. No copying, deletion, forwarding, retroactive rule or global pause. Set each subject condition to one contiguous trial-marker-and-role phrase, not two alternative tokens. The app separately checks the exact brackets and role; provider-side subject search alone is not proof.
3. Separately approve and verify the same exclusion-bearing release in every production web/worker process, including push/manual/poll and optional Procurement Sent Items. Bind mode `exclude` only to the target production tenant and current carrier addresses. Compare the release against the actual deployed revision before any separately approved deployment; do not push an entire local branch blindly. Never infer production deployment from a local commit or a public health response. Normal messages to/from the same controlled person must continue normally. If an old worker, broad fallback or routing rule is unverified, do not send.
4. Separate operator-run stage: mode `stage`, dedicated tenant `argus-mailtrial-...`, empty disposable 127.0.0.1 PostgreSQL `argus_mailtrial_...` database, queues/storage, isolated signing secret and independent read/send grants for the exact Sales Gmail and Procurement Graph principals. No production tokens, database, worker, paid tools or forwarding. Configure the individual outbound allowlist only; leave dispatch denied while preparing. Verify marker, bounded timestamps, immutable principals, native user-label/folder IDs and exact same address for `buyer`/`supplier` with explicitly set `sharedTestCorrespondent: true`. Connect only the exact two role rows. Stage has no provider push renewal or ordinary Inbox/Sent Items importer. The narrowly scoped post-send lookup for its own generated message ID remains necessary.
5. Use `[ARGUS-TRIAL:<marker>] [ARGUS-ROLE:BUYER]` on the initial synthetic request to Sales. A supplier reply must go to Procurement with `[ARGUS-ROLE:SUPPLIER]`, same trial marker and native RFQ reference and conversation from the actual delivered request. Buyer's acceptance goes back to Sales in the actual quote thread. Do not invent IDs, prices, delivery receipts or responses. The RFQ, negotiation and commercial subjects are marked before the durable queue stores them; the final provider boundary rejects a wrong role or recipient even if the address is present in a broad allowlist. Keep the existing independent approvals. A successful transport run using one real account proves the two native routes for one simulated counterparty, not commercial authority for unrelated entities.
6. Stop stage, verify no pending or uncertain delivery before removing rules, deny outbound again and retain exclusion until all marked late/replayed events drain. On rollback disable only the recorded rules; keep trial messages outside normal inboxes. Remove scoped production configuration only after drain and separate approval. Do not revert unrelated deployment changes or delete business mail.

### No-provider-rule option: receipt-only staging

This choice does **not** require a mailbox label, folder, rule or alias. Delivery to an existing business address still lands in the actual business mailbox. This option excludes tagged mail from production **business processing**; it cannot make a message invisible to mailbox users or stop a provider from including it in a normal inbox delta. If physical separation is required, use dedicated addresses instead.

- Before any test send, deploy and attest the exact production exclusion on **all** workers, cron/manual handlers and webhook consumers for the MFBMT tenant; check optional Procurement Sent Items capture. Confirm a single active release/config, no old workers, split roles and no legacy fallback; do not discard or rewind business cursors. An unattended process on any other release invalidates the isolation. Obtain explicit release approval; a local pass is not this attestation.
- Set `exactIdTrial: true`, `sharedTestCorrespondent: true`, and set both `gmailLabel` and `graphFolder` to the literal sentinel `EXACT_RECEIPTS_ONLY` on both controlled route configurations (not mailbox provider settings). Keep the appropriate production/exclude or isolated/stage tenant, marker, UTC window, exact identities and native Graph principal. The previously documented contiguous role tags and exact recipients still apply. The verified alternate source is a reserved RFC ID of the form `<argus.<marker>.buyer|supplier.<32hex-nonce>@domain>` (choose exactly one lane word); never assume a sender UI lets you set it.
- For staging, populate `ARGUS_CONTROLLED_MAIL_RECEIPTS` with `{"tenant":"<stage tenant>","marker":"<marker>","receipts":[{"lane":"SALES","connection":"<stage Sales connection ID>","mid":"<native Internet Message-ID including angle brackets>"}]}`. Append actual sender-side Internet Message-IDs, not UI thread IDs or provider resource IDs. Maximum 12 per trial, no wildcards or pagination; no message search with a missing ID. Gmail uses exact rfc822msgid, Graph uses an exact internetMessageId predicate in the verified Inbox. A supplier reply still requires the native, already-issued RFQ conversation and full offer/identity checks. A sealed per-lane cursor suppresses reprocessing. No trial list/history/delta scan or general Sent Items import. Reading the staged test data is distinct from separately authorizing any particular outgoing message.
- An exact query limits the app operation, **not** the OAuth credential's scope. Current mailbox grants remain tenant-owned; an existing business tenant's stored grant is not a reusable staging credential. Do not copy it into staging or point stage at production storage. Either use separately authorized grants for the same two physical accounts, or separately design/authorize a production-side exact-operation relay that keeps credentials in the owning tenant and rejects arbitrary IDs, queries, bodies and recipients. No such relay or production capability is supplied by receipt-only intake.
- The production Gmail path checks metadata before any full fetch. The production Graph path can receive the normal Graph delta payload from the provider, but ignores qualifying trial messages before native ingestion, attachments or downstream Argus actions. The generic authenticated JSON forwarding endpoint separately drops the exact reserved marker before decoding attachments or calling intake, and cannot substitute for native receipts in staging. Verify any external forwarding integration preserves the trial marker or does not deliver this traffic; transformed, unmarked third-party forwards cannot be identified. Keep protection until late jobs and replayable history are reconciled; prove zero test-created production enquiries, commercial jobs, purchases or outbound mail. Provider webhook notifications and ordinary mailbox-sync jobs/checkpoints may still be recorded. Roll back only trial configuration after the verified drain, not a business cursor or inbox. Explicit mail approval and two distinct final commercial approvals remain necessary. Defer promotion if that scope is unavailable.
