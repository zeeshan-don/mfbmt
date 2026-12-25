/** Local test adapter. No network, no provider, no production database. Its
 * two SQLite handles must be isolated synthetic databases owned by the caller. */
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { prepareSourceOptions,type OptionPacket,type OptionState } from "../../src/lib/unattended/sourceOptionsHandoff";
import type { RequestedOptions } from "../../src/lib/workflow/sourceBackedOptions";
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
function row(v:unknown):Record<string,unknown>|undefined{return v!==null&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:undefined;}
function synthetic(addr:string){return /^[a-z0-9._+-]+@[a-z0-9.-]+\.test$/i.test(addr);}
function safeEnvironment(){
 if(process.env.NODE_ENV!=="test"&&process.env.ARGUS_LOCAL_OPTIONS_REHEARSAL!=="1")throw Error("Local options rehearsal only");
}
export function setupOptionsCapture(ledger:DatabaseSync,inbox:DatabaseSync){
 safeEnvironment();
 ledger.exec("CREATE TABLE IF NOT EXISTS opt_claim (op TEXT PRIMARY KEY, srcline TEXT NOT NULL, supplier TEXT NOT NULL, address TEXT NOT NULL, sender TEXT NOT NULL, tenant TEXT NOT NULL, enquiry TEXT NOT NULL, correlation TEXT NOT NULL UNIQUE, status TEXT NOT NULL, UNIQUE(srcline,supplier),UNIQUE(srcline,address))");
 ledger.exec("CREATE TABLE IF NOT EXISTS opt_reply (tenant TEXT NOT NULL, msg TEXT NOT NULL, op TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind='OPTION_PROPOSAL_ONLY'), raw TEXT NOT NULL, PRIMARY KEY(tenant,msg))");
 inbox.exec("CREATE TABLE IF NOT EXISTS opt_inbox (providerid TEXT PRIMARY KEY, op TEXT NOT NULL UNIQUE, address TEXT NOT NULL, sender TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, html TEXT NOT NULL)");
}
export async function captureSourceOptions(ledger:DatabaseSync,inbox:DatabaseSync,frozen:OptionPacket,brief:RequestedOptions,
 readCurrentState:()=>Promise<OptionState>,simulate?:"lost-after-receipt"):Promise<"CAPTURED"|"DUPLICATE"|"HELD"|"UNKNOWN"> {
 safeEnvironment();const current=await readCurrentState();
 const fresh=prepareSourceOptions(brief,current);
 if(!fresh||hash(fresh)!==hash(frozen)||!synthetic(fresh.to)||!synthetic(fresh.from))return "HELD";
 ledger.exec("BEGIN IMMEDIATE");
 try{
   const prior=row(ledger.prepare("SELECT status FROM opt_claim WHERE op=? OR (srcline=? AND (supplier=? OR address=?)) LIMIT 1")
    .get(fresh.operationKey,fresh.sourceLineKey,fresh.supplierId,fresh.to));
   if(prior){ledger.exec("COMMIT");return prior.status==="CAPTURED"?"DUPLICATE":"UNKNOWN";}
   const used=row(ledger.prepare("SELECT COUNT(*) AS n FROM opt_claim WHERE srcline=?").get(fresh.sourceLineKey));
   // Existing ordinary RFQs reserve their slots too; unknown travels only once.
   if(Number(used?.n)+current.priorContacts.length>=fresh.contactLimit){ledger.exec("COMMIT");return "HELD";}
   ledger.prepare("INSERT INTO opt_claim VALUES(?,?,?,?,?,?,?,?,?)").run(fresh.operationKey,fresh.sourceLineKey,fresh.supplierId,
     fresh.to,fresh.from,fresh.tenant,fresh.enquiryId,fresh.correlation,"CLAIMED");
   ledger.exec("COMMIT");
 }catch(err){ledger.exec("ROLLBACK");throw err;}
 // A separate, local recipient store. No provider send function is imported.
 try{
   inbox.prepare("INSERT INTO opt_inbox VALUES(?,?,?,?,?,?,?)").run("fake-"+fresh.correlation,fresh.operationKey,fresh.to,fresh.from,
       fresh.subject,fresh.text,fresh.html);
   if(simulate==="lost-after-receipt")return "UNKNOWN";
   ledger.prepare("UPDATE opt_claim SET status='CAPTURED' WHERE op=? AND status='CLAIMED'").run(fresh.operationKey);
   return "CAPTURED";
 }catch {return "UNKNOWN";}
}
export function captureOptionReply(ledger:DatabaseSync,inbox:DatabaseSync,x:{tenant:string;from:string;to:string;inReplyTo:string;
 externalMessageId:string;body:string}):"OPTION_PROPOSAL_ONLY"|"DUPLICATE"|"UNMATCHED" {
 safeEnvironment();
 if(!synthetic(x.from)||!synthetic(x.to)||!x.externalMessageId||!x.body||x.body.length>10000)return "UNMATCHED";
 const receipt=row(inbox.prepare("SELECT op FROM opt_inbox WHERE providerid=? AND address=? AND sender=?").get(x.inReplyTo,x.from,x.to));
 if(typeof receipt?.op!=="string")return "UNMATCHED";
 const bound=row(ledger.prepare("SELECT status FROM opt_claim WHERE op=? AND tenant=? AND address=? AND sender=?").get(receipt.op,x.tenant,x.from,x.to));
 if(!bound||bound.status!=="CAPTURED")return "UNMATCHED";
 const result=ledger.prepare("INSERT INTO opt_reply(tenant,msg,op,kind,raw) VALUES(?,?,?,'OPTION_PROPOSAL_ONLY',?) ON CONFLICT(tenant,msg) DO NOTHING")
   .run(x.tenant,x.externalMessageId,receipt.op,x.body);
 return Number(result.changes)===1?"OPTION_PROPOSAL_ONLY":"DUPLICATE";
}

