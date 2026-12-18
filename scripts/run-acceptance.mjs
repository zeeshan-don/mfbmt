import { execSync } from "node:child_process";

const defaultDbUrl = "postgresql://postgres:postgres@127.0.0.1:5432/mfbmt_acceptance_e2e?schema=public";
const dbUrl = process.env.ACCEPTANCE_DATABASE_URL?.trim() || defaultDbUrl;

// Validate the disposable target before any suite can write. The default and
// overrides must be local PostgreSQL and the database name must contain e2e.
if (!/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost)(:\d+)?\/[^?]*e2e[^?]*(\?|$)/i.test(dbUrl)) {
  throw new Error("Acceptance must use a local disposable PostgreSQL database whose name contains e2e.");
}

process.env.TEST_DATABASE_URL = dbUrl;
process.env.TEST_E2E_DATABASE_URL = dbUrl;
process.env.ARGUS_TRANSPORT = "recording";
process.env.E2E_EVIDENCE_DIR = "tmp-verify/argus-overnight/screenshots";

function run(command) {
  console.log(`\n> ${command}`);
  execSync(command, { stdio: "inherit", env: process.env });
}

run("npm run typecheck");
// Drop, recreate and seed the isolated E2E database before the suites run. The
// fixture and visual suites then write to this freshly prepared database.
run("npx tsx tests/e2e/prepare.ts");
run(
  "npx vitest run tests/unattended-solver.test.ts tests/argus-generalization.test.ts tests/argus-unattended.test.ts tests/argus-adversarial.test.ts tests/pricing-recommendation.test.ts tests/argus-company-rounds.test.ts --testTimeout=300000",
);
run(
  "npx vitest run tests/outlook-rfq-capture.test.ts tests/outlook-sent-items-sync.test.ts tests/assistant-original-quotes-link.test.ts tests/procurement-interruption-recovery.test.ts tests/procurement-independent-check-recovery.test.ts tests/procurement-independent-check-retry.test.ts tests/scheduled-processor.test.ts tests/supplier-reply-correlation.test.ts tests/outlook-counteroffer-enqueue-recovery.test.ts tests/outlook-counteroffer-transaction-recovery.test.ts tests/outlook-counteroffer-sync-cursor.test.ts tests/argus-mailbox-acceptance.test.ts tests/argus-split-mailbox-acceptance.test.ts tests/argus-supplier-selection.test.ts tests/argus-unattended-discovery.test.ts",
);
run("npx vitest run tests/argus-mailbox-settings.test.ts tests/argus-inbox-cursor-identity.test.ts tests/argus-mailbox-worker-cas.test.ts tests/argus-owner-mode-legacy-send.test.ts tests/argus-owner-mode-counteroffer.test.ts tests/argus-recurring-mailboxes.test.ts tests/argus-split-mailbox-send-permission.test.ts tests/argus-split-mailbox-sync.test.ts tests/microsoft-split-oauth.test.ts tests/argus-drawer-scope.test.ts tests/argus-mailbox-onboarding.test.ts tests/argus-send-pinned-sender.test.ts tests/argus-transport-pinned-sender.test.ts");
run("npx vitest run tests/argus-assistant-timeline.test.ts tests/argus-gmail-settings-markup.test.ts tests/argus-gmail-split-cursor.test.ts tests/argus-gmail-split-routing.test.ts tests/argus-grouped-negotiation.test.ts tests/argus-page-fetch-budget.test.ts tests/gmail-split-oauth-persistence.test.ts tests/gmail-split-oauth.test.ts tests/order-lifecycle.test.ts");
run("npx playwright test tests/e2e/assistant-original-quotes.spec.ts tests/e2e/argus-unattended.spec.ts tests/e2e/argus-redesign-visual.spec.ts tests/e2e/argus-approvals.spec.ts tests/e2e/argus-drawer.spec.ts");
console.log("\nAcceptance completed.");
