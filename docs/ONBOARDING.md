# Owner onboarding

After accepting the invitation, sign in to open the setup checklist. Use **Settings → Setup checklist** to return later.

| Step | What counts as done |
|---|---|
| Company details | Company address and email are recorded, plus either a legal name or a TRN |
| Owner account | Signed in as an owner |
| WhatsApp or email | Connect at least one channel. WhatsApp requires a real per-account connection (`CONNECTED`) |
| Email | Gmail or Microsoft 365 counts as the communication channel when it reports `CONNECTED` |
| AI document reading | Provider configured **and** the stored integration has been tested successfully |
| Supplier web search | A provider and its key are configured |
| Inventory or sourcing-first | Stock imported/configured **or** the organization policy is `SOURCING_FIRST` |
| Supplier directory | At least one supplier recorded |
| Pricing rules | At least one active rule exists (otherwise every price must be entered manually) |
| Personal contacts | Exclusion list is populated (optional, but recommended) |
| Background worker | A fresh `WorkerHeartbeat` exists. Zero failed jobs does **not** count |

## Worker

Run `npm run worker` as a long-lived process. It writes a heartbeat on every poll and every job, renews
job leases, and recovers expired leases. `/api/health` and the app shell show **Active**, **Not responding**
or **Unknown** from that heartbeat only.

If the worker is not running:

- queued extraction, stock checks, sourcing, e-mail sync and sends do not move;
- the dashboard shows the queue depth and a warning;
- onboarding step 11 stays open.

## Demo onboarding

`DEMO_MODE=true` + `SEED_DEMO_DATA=true` + `npm run db:seed` creates demo accounts, suppliers, products and
two walkthrough enquiries. The password is displayed only on the demo sign-in page; it is never printed by
the seed and never available in production builds. Replace the demo accounts and password before real use.

## Create a client workspace

From PowerShell, use the intended database and set the public origin before creating the workspace and first owner invitation together.

```powershell
$env:APP_URL = "https://systems.zeeshstudios.in"
npm run operator -- create-org --name "<client legal name>" --slug "<workspace-slug>" --owner-email "<approved-owner-email>" --owner-name "<approved-owner-name>"
```

The command prints a single-use link. Share it privately with the approved owner. For a workspace that already exists, use the invitation command below.

## Invite the first owner of an existing workspace

Create a one-time invitation for the owner. A replacement invitation invalidates earlier unused links for that workspace. The token is stored only as a hash, expires after 72 hours, and is written to a `0600` file for handoff (default `owner-invite-<workspace-slug>.txt`). The invitee opens the link and chooses their password. On the following sign-in, the workspace is prefilled and the owner is taken to the setup checklist.

```powershell
$env:APP_URL = "https://systems.zeeshstudios.in"
$env:ORG_SLUG = "<workspace-slug>"
$env:CONFIRM_ORGANIZATION = $env:ORG_SLUG
$env:OWNER_EMAIL = "<approved-owner-email>"
$env:OWNER_NAME = "<approved-owner-name>"
npm run provision:owner:invite
```

The workspace must be active and the email must be available. If the workspace already has an owner, use the account recovery process. Keep the invitation file private and remove your copy after handoff.
