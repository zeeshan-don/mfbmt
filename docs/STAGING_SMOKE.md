# Staging smoke test

`npm run smoke:staging` performs **read-only** checks against a Preview deployment. It exists so staging
health can be confirmed without touching production, without sending email and without spending on AI or
search.

## What it does

Four GET requests, nothing else:

| Check | Expectation |
|---|---|
| `GET /login` | `200` and the sign-in page renders. A `500` means the deployment refused to start — see `docs/PREVIEW_ENV_CHECKLIST.md` |
| `GET /` | `3xx` to `/login` (unauthenticated visitors must not see business data) |
| `GET /api/quotations/<nonexistent>/pdf` | `401` — the API must reject an anonymous caller before any lookup |
| `GET /observability` | `3xx` to `/login` — owner-only pages are not exposed |

It never writes a row, never calls a provider, never sends a message and never enqueues a job. No
credential is read or printed.

## Deployment Protection

Vercel's Deployment Protection answers every request with a `302` to `vercel.com/sso-api` before the app
runs. When that is on, all four checks report `302` and the smoke test cannot see the application at all.
Either disable Protection for the Preview environment, or run the check through the protection-bypass token
(`vercel curl`). A wall of `302`s is a protection setting, not a broken deployment.

## Guard rails

- Refuses to run unless `STAGING_URL` is `https`.
- Refuses the known production hostnames (`systems.zeeshstudios.in`, `mfbmt.vercel.app`,
  `mfbmt-zeesh.vercel.app`, `mfbmt-git-main-zeesh.vercel.app`), so a mistyped URL cannot turn a smoke
  test into production traffic.
- Exits non-zero on the first failing check set, so CI fails loudly.

## Usage

```bash
STAGING_URL=https://<preview>.vercel.app npm run smoke:staging
```

Or run the **Staging smoke** GitHub Action (manual dispatch, or the weekly schedule). The URL comes from
the `STAGING_URL` repository secret; **no secret is stored in this repository**.

## What it deliberately does not cover

Integration health, email delivery, extraction quality and the commercial workflow. Those require a
connected mailbox and a verified provider, and are covered by the browser acceptance suite
(`tests/e2e/`) and `npm run verify:live` against staging credentials.
