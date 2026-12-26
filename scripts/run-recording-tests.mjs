import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync, execFileSync } from "node:child_process";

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
if(historic){
  const archive=JSON.parse(readFileSync(join(root,"tests","removed-history.json"),"utf8"));
  const selected=env.ARGUS_HISTORICAL_CHECKOUT;
  if(!selected)throw Error("Historical source is intentionally absent. Create a detached checkout at "+archive.revision+" and set ARGUS_HISTORICAL_CHECKOUT; use a disposable loopback test DB.");
  const checkout=realpathSync(selected),current=realpathSync(root);
  if(checkout===current||checkout.startsWith(current+sep)||!existsSync(join(checkout,"node_modules","vitest","vitest.mjs")))throw Error("Use a separate historical checkout with its pinned dependencies installed.");
  const git=(...a)=>execFileSync("git",["-C",checkout,...a],{encoding:"utf8"}).trim();
  if(git("rev-parse","HEAD")!==archive.revision||git("status","--porcelain","--untracked-files=normal"))throw Error("Historical checkout must be clean at the exact sealed revision.");
  const digest=f=>createHash("sha256").update(readFileSync(join(checkout,f),"utf8").replace(/\r\n/g,"\n")).digest("hex");
  for(const [f,row] of Object.entries({...archive.wholeFiles,...archive.removedCases,...archive.helpers,...(archive.portedCases??{}),...(archive.browserContracts??{})}))if(digest(f)!==row.sourceSha256)throw Error("Historical source seal mismatch: "+f);
  const historicalScript=join(checkout,"scripts","run-recording-tests.mjs");
  const oldProfile=spawnSync(process.execPath,[historicalScript,"--historical",...args],{cwd:checkout,env,stdio:"inherit"});
  // Some retired routes were active contracts in that revision. Run those
  // original files through its ordinary profile, never through this app.
  const moved=[...new Set([...Object.keys(archive.wholeFiles),...Object.keys(archive.removedCases),...Object.keys(archive.portedCases??{})])].filter(f=>f.endsWith(".test.ts")&&existsSync(join(checkout,f)));
  const currentProfile=spawnSync(process.execPath,[historicalScript,...moved,...args],{cwd:checkout,env,stdio:"inherit"});
  if(oldProfile.error)throw oldProfile.error;if(currentProfile.error)throw currentProfile.error;
  process.exitCode=(oldProfile.status??1)||(currentProfile.status??1);
}else{
  const result=spawnSync(process.execPath,[join(root,"node_modules","vitest","vitest.mjs"),"run",...args],{cwd:root,env,stdio:"inherit"});
  if(result.error)throw result.error;process.exitCode=result.status??1;
}
