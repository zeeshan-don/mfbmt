import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// Shared by local npm test and CI. Keep recording transport and a process-level
// network fence even when a developer's normal environment is production.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const historic = process.argv[2] === "--historical";
const args = process.argv.slice(historic ? 3 : 2);
const fence = resolve(root, "integration-net-fence.cjs").replaceAll("\\", "/");
const env = {...process.env, NODE_ENV:"test", ARGUS_TRANSPORT:"recording",
  AI_PROVIDER:"none", WEB_SEARCH_PROVIDER:"none", AI_API_KEY:"", OPENAI_API_KEY:"",
  ARGUS_RESPONSES_API_KEY:"", ARGUS_CASE_GOVERNOR_KEY:"", AI_GOVERNOR_OPENAI_API_KEY:"",
  GOOGLE_API_KEY:"", GEMINI_API_KEY:"", ARGUS_TEST_GEMINI_LIVE:"", CHECKPOINT_DISABLE:"1"};
env.ARGUS_INTEGRATION_RECEIPT_DIR ||= mkdtempSync(join(tmpdir(),"argus-recording-"));
if(!existsSync(env.ARGUS_INTEGRATION_RECEIPT_DIR))throw Error("Recording receipt directory is missing.");
if(!(env.NODE_OPTIONS ?? "").includes(fence))env.NODE_OPTIONS=(env.NODE_OPTIONS ? env.NODE_OPTIONS+" " : "")+'--require="'+fence+'"';
const result=spawnSync(process.execPath,[join(root,"node_modules","vitest","vitest.mjs"),"run",...(historic?["--config","vitest.historical.config.ts"]:[]),...args],{cwd:root,env,stdio:"inherit"});
if(result.error)throw result.error;
process.exitCode=result.status ?? 1;
