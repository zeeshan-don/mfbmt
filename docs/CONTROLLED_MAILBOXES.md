# Controlled mailboxes and outbound allowlist

The commercial acceptance run (customer intake → supplier RFQ → supplier replies → customer PO →
supplier invoice) is only possible with mailboxes dedicated to testing. It must never be run against real
supplier or customer addresses.

## 1. Create the mailboxes

Use any provider you can administer. Keep them on a domain you own for test only (`.test` addresses work
for allowlisting but **cannot receive mail**, so use a real domain you control for the receiving side).

| Identity | Purpose | Suggested address |
|---|---|---|
| Company mailbox | The one connected to MFBMT in Settings; sends RFQs and quotations | `staging-company@your-test-domain.tld` |
| Customer | Sends the RFQ email, receives the quotation, replies with a PO | `staging-customer@your-test-domain.tld` |
| Supplier A | Receives RFQ, replies with unit prices + a PDF quotation | `staging-supplier-a@your-test-domain.tld` |
| Supplier B | Receives RFQ, replies with an Excel price list, different MOQ/currency/lead time | `staging-supplier-b@your-test-domain.tld` |

Rules:

- Never use a real supplier address, even as a "test".
- Never forward a staging mailbox to a real inbox that triggers auto-replies to suppliers.
- Give each mailbox its own password and MFA; store credentials in your password manager, not in the repo.

## 2. Connect the company mailbox (owner action)

1. Sign in as the owner on **staging only**.
2. Settings → Microsoft 365 / Outlook (or Gmail) → **Connect**.
3. Grant the permissions:
   - Read: `Mail.Read` (and `Mail.ReadWrite` if moving/flagging is expected).
   - Send: the explicit Mail.Send consent, which is a **separate** consent from connecting. A read-only
     connection can read replies but will refuse every send — the app reports that as `FAILED_SAFE`.
4. Return to Settings and confirm the mailbox shows **Verified**.
5. Run the Integrations check for that provider; it reads only profile/metadata and sends nothing.

## 3. Turn on the outbound allowlist (staging only)

Set these on the **Preview** environment:

```
E2E_OUTBOUND_MODE=allowlist
E2E_OUTBOUND_ALLOWLIST=staging-company@your-test-domain.tld,staging-customer@your-test-domain.tld,staging-supplier-a@your-test-domain.tld,staging-supplier-b@your-test-domain.tld
```

Behaviour (`src/lib/email/outbound-guard.ts`):

- `allowlist` — only the listed addresses may receive mail.
- `deny` — nothing may be sent, regardless of the list.
- Empty list with either mode — everything is denied.
- An unrecognised value — fails closed, nothing is sent.
- `off` (or unset) — the guard is inert. **Production must stay `off`**; the app refuses to start in
  production with the guard enabled.

Domain entries are supported (`@your-test-domain.tld`). Matching is on the full address suffix, so
`supplier@notyour-test-domain.tld` and `supplier@your-test-domain.tld.evil.com` are both denied.

## 4. Verify the guard before running the workflow

1. Send a test RFQ to a listed address → it must be accepted.
2. Attempt a send to any address not in the list → it must be refused with
   "Outbound email is restricted in this test environment and … is not on the allowlist."
3. Confirm the refused message appears in Observability as a safe failure, not as `UNKNOWN`.

`E2E_OUTBOUND_ALLOWLIST` is per-environment. Removing it (or setting `off`) restores normal behaviour —
that is the rollback.

## 5. What to capture per run

- Provider message id for every outbound message.
- The `outbound_messages` row (status, attempts, recipient) for each send.
- The RFQ correlation token on the supplier email and the matching reply.
- A screenshot of Supplier Replies after sync.

Do not replay a job whose status is `UNKNOWN`; check the provider first (see Observability).
