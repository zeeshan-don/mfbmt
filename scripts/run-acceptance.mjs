import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const argumentsSet=new Set(process.argv.slice(2));
if([...argumentsSet].some(arg=>!["--recording-only","--browser-only"].includes(arg))||argumentsSet.size>1)throw Error("Use npm run acceptance [-- --recording-only|--browser-only].");
const browserOnly=argumentsSet.has("--browser-only");
const recordingOnly=argumentsSet.has("--recording-only");
const dbUrl=process.env.ACCEPTANCE_DATABASE_URL?.trim()||"postgresql://postgres:postgres@127.0.0.1:5432/mfbmt_test_acceptance_e2e?schema=public";
const db=new URL(dbUrl);
// Vitest uses isolated per-file databases derived from this local target. The
// browser preparer recreates only the explicitly named disposable E2E database.
if(!["postgresql:","postgres:"].includes(db.protocol)||!["127.0.0.1","localhost"].includes(db.hostname)||!/^\/[a-z0-9_]+$/i.test(db.pathname)||!/e2e/i.test(db.pathname)||!/test/i.test(db.pathname)||(db.searchParams.get("schema")??"public")!=="public")throw Error("Acceptance requires local PostgreSQL, public schema and a disposable database name containing test and e2e.");
const fence=resolve(root,"integration-net-fence.cjs").replaceAll("\\","/");
const env={...process.env,NODE_ENV:"test",TEST_DATABASE_URL:dbUrl,TEST_E2E_DATABASE_URL:dbUrl,ARGUS_TRANSPORT:"recording",
  AI_PROVIDER:"none",AI_API_KEY:"",OPENAI_API_KEY:"",GEMINI_API_KEY:"",GOOGLE_API_KEY:"",WEB_SEARCH_PROVIDER:"none",TAVILY_API_KEY:"",SERPER_API_KEY:"",BRAVE_SEARCH_API_KEY:"",
  ARGUS_RESPONSES_API_KEY:"",ARGUS_CASE_GOVERNOR_KEY:"",AI_GOVERNOR_OPENAI_API_KEY:"",ARGUS_TEST_GEMINI_LIVE:"",E2E_OUTBOUND_MODE:"deny",E2E_OUTBOUND_ALLOWLIST:"",
  E2E_EVIDENCE_DIR:join(root,"tmp-verify","argus-native-acceptance","screenshots"),CHECKPOINT_DISABLE:"1"};
env.ARGUS_INTEGRATION_RECEIPT_DIR ||= mkdtempSync(join(tmpdir(),"argus-acceptance-"));
if(!(env.NODE_OPTIONS??"").includes(fence))env.NODE_OPTIONS=(env.NODE_OPTIONS?env.NODE_OPTIONS+" ":"")+'--require="'+fence+'"';
function run(label,args,environment=env){
  console.log("\n> "+label);
  const result=spawnSync(process.execPath,args,{cwd:root,stdio:"inherit",env:environment});
  if(result.error)throw result.error;
  if(result.status!==0)process.exit(result.status??1);
}
const current=[
  // Current native case ownership, source binding, retry, real recording transport,
  // public research, current reply/negotiation and both commercial approvals.
  "tests/procurement-responses-native.test.ts","tests/procurement-responses-whatsapp.test.ts","tests/procurement-responses-mixed-load.test.ts",
  "tests/native-urgent-workbook-rfq.test.ts","tests/native-workbook-47-resume.test.ts","tests/native-incident-entrypoint.test.ts",
  "tests/native-public-contact-shortlist-recording.test.ts","tests/native-hosted-research-alternative.test.ts","tests/native-hosted-research-cache-scope.test.ts","tests/native-hosted-contact-alternative.test.ts",
  "tests/native-widened-public-search.test.ts","tests/native-research-tenant-stock-scope.test.ts","tests/native-internal-catalogue-evidence.test.ts",
  "tests/native-rfq-transport-durability.test.ts","tests/native-rfq-definite-retry.test.ts","tests/native-preliminary-replacement.test.ts",
  "tests/native-supplier-document-acceptance-parity.test.ts","tests/native-ordinary-exw-evidence.test.ts","tests/native-supplier-clarification.test.ts",
  "tests/historical-executor-absence.test.ts","tests/retired-inbound-reply.test.ts","tests/zoho-retired-receipt.test.ts",
  "tests/first-contact-provider-envelope.test.ts","tests/graph-sales-native-worker.test.ts","tests/native-body-schedule-parity.test.ts",
  "tests/argus-split-mailbox-sync.test.ts","tests/argus-gmail-split-routing.test.ts","tests/argus-gmail-exact-procurement-sync.test.ts",
  "tests/existing-tenant-native-consent.test.ts","tests/verified-outreach-owner.test.ts","tests/durable-outreach-grant.test.ts",
  "tests/argus-mailbox-onboarding.test.ts","tests/argus-split-mailbox-send-permission.test.ts","tests/order-lifecycle.test.ts",
];
const browsers=["tests/e2e/acceptance.spec.ts","tests/e2e/onboarding.spec.ts","tests/e2e/permission-check.spec.ts","tests/e2e/enquiry-workspace.spec.ts","tests/e2e/sourcing-shortlist.spec.ts","tests/e2e/assistant-original-quotes.spec.ts","tests/e2e/negotiation.spec.ts","tests/e2e/argus-drawer.spec.ts","tests/e2e/argus-approvals.spec.ts","tests/e2e/release.spec.ts"];
for(const file of [...current,...browsers])if(!existsSync(join(root,file)))throw Error("Missing current acceptance contract: "+file);
run("TypeScript current checkout",["node_modules/typescript/bin/tsc","--noEmit"]);
if(!browserOnly){
  run("Native recording acceptance (no real provider traffic)",["scripts/run-recording-tests.mjs",...current,"--testTimeout=300000"]);
  console.log("\nRecording acceptance passed.");
}else console.log("\nBrowser-only acceptance: recording tests were not run.");
if(recordingOnly){console.log("Browser acceptance not run (--recording-only).");process.exit(0);}
// Do not carry the React server condition into the Next browser server; it is
// needed only while preparing the isolated fixture through the server imports.
const prepareEnv={...env,NODE_OPTIONS:env.NODE_OPTIONS+" --conditions=react-server"};
run("Prepare disposable browser fixture",["node_modules/tsx/dist/cli.mjs","tests/e2e/prepare.ts"],prepareEnv);
run("Browser: current owner onboarding, navigation, privacy, access, approvals and original-evidence UI",["node_modules/@playwright/test/cli.js","test",...browsers],env);
console.log(browserOnly?"\nSelected current browser acceptance passed (recording not run).":"\nNative recording and selected browser acceptance passed.");
