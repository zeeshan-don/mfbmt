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
  existing backlog to run a canary. Defer promotion if that scope is unavailable.
