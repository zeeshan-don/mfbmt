import { execSync } from "node:child_process";

const dbUrl = "postgresql://postgres:postgres@127.0.0.1:5432/mfbmt_acceptance_e2e?schema=public";
process.env.TEST_DATABASE_URL = dbUrl;
process.env.TEST_E2E_DATABASE_URL = dbUrl;

function run(command) {
  console.log(`\\n> ${command}`);
  execSync(command, { stdio: "inherit", env: process.env });
}

run("npm run typecheck");
run(
  "npx vitest run tests/outlook-rfq-capture.test.ts tests/outlook-sent-items-sync.test.ts tests/assistant-original-quotes-link.test.ts tests/procurement-interruption-recovery.test.ts tests/procurement-independent-check-recovery.test.ts tests/procurement-independent-check-retry.test.ts tests/scheduled-processor.test.ts tests/supplier-reply-correlation.test.ts tests/outlook-counteroffer-enqueue-recovery.test.ts tests/outlook-counteroffer-transaction-recovery.test.ts tests/outlook-counteroffer-sync-cursor.test.ts",
);
run("npx tsx tests/e2e/prepare.ts");
run("npx playwright test tests/e2e/assistant-original-quotes.spec.ts");
console.log("\\nAcceptance completed.");