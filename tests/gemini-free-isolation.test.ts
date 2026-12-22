import {it,expect} from "vitest";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
const preload=resolve("tests/fixtures/gemini-only-network.cjs"),privateGuard=resolve("tests/fixtures/gemini-private-env.cjs");
function checked(program:string){ const run=spawnSync(process.execPath,["--require",privateGuard,"--require",preload,"-e",program],{encoding:"utf8",env:{NODE_ENV:"test",SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,ARGUS_TEST_GEMINI_LIVE:"SYNTHETIC_FREE_PROJECT_VERIFIED",ARGUS_TEST_GEMINI_MODEL_QUOTA:"VERIFIED_FREE"}});expect(run.status).toBe(0);expect(run.stdout.trim()).toBe("blocked"); }
it.each(["wrong path","alternate host","request override","certificate override","raw nonlocal socket","private dotenv"])("blocks %s without network or secret access",k=>{
 const test=k==="raw nonlocal socket"?"require('net').connect(443,'network-must-not-run.invalid')":k==="private dotenv"?"require('fs').readFileSync('.env')":
 "require('https').request(new URL("+JSON.stringify(k==="wrong path"?"https://generativelanguage.googleapis.com/v1beta/models":k==="alternate host"?"https://network-must-not-run.invalid/v1beta/models/gemini-3.1-flash-lite:generateContent":"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent")+"),{method:'POST',agent:false,rejectUnauthorized:"+(k==="certificate override"?"false":"true")+",headers:{'x-goog-api-key':'fixture-only'}"+(k==="request override"?",path:'/wrong'":"")+"})";
 checked("try{"+test+";process.exit(1)}catch(e){if(!['Test network denied','Non-model HTTPS is denied','Private dotenv is unavailable in this fixture'].includes(e.message))process.exit(2); console.log('blocked')}");
});
