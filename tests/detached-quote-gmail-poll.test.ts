import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import sharp from "sharp";
import {db} from "../src/lib/db";
import {env} from "../src/lib/env";
import {syncEmailIntake} from "../src/lib/email/sync";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {runWithTenant} from "../src/lib/tenant";
import {runNextJob} from "../src/lib/workflow/process";
import type {QuoteObservation} from "../src/lib/intake/detachedQuoteRows";

// Optional in-memory data from a user-provided fixture. Never check private prices,
// a source email, or a real attachment into this regression test.
const pastedCopy=process.env.ARGUS_USER_PASTED_QUOTE_B64;
const pastedOracle=process.env.ARGUS_USER_PASTED_QUOTE_ORACLE;
if(Boolean(pastedCopy)!==Boolean(pastedOracle))throw Error("Supply both the pasted copy and independent expected rows.");
const screenshotPath=process.env.ARGUS_USER_QUOTE_PNG_PATH;
const screenshotSha=process.env.ARGUS_USER_QUOTE_PNG_SHA256;
const screenshotOracle=process.env.ARGUS_USER_QUOTE_PNG_ORACLE;
if([screenshotPath,screenshotSha,screenshotOracle].filter(Boolean).length%3!==0)throw Error("Supply the exact screenshot, digest, and independent expected rows together.");
const hash=(s:string|Buffer)=>createHash("sha256").update(s).digest("hex");
async function syntheticAttachment(){
 const x=[0,90,360,450,540,640],y=[0,42,78,114,150];
 const rows=[["No","Description","Qty","Unit","Price"],["1","Seal ring","8","BOX","9.60"],["2","Seal ring","8","BOX","9.60"],["3","Bearing","12","PCS","7.40"]];
 const edges=x.map(v=>'<path d="M'+v+' 0V150"/>').join("")+y.map(v=>'<path d="M0 '+v+'H640"/>').join("");
 let svg='<svg xmlns="http://www.w3.org/2000/svg" width="641" height="158"><rect width="641" height="151" fill="white"/><rect width="641" height="42" fill="#384654"/><g fill="none" stroke="#ccc">'+edges+'</g>';
 for(let r=0;r<rows.length;r++)for(let c=0;c<x.length-1;c++)svg+='<text font-family="Arial" font-size="17" x="'+(x[c]+10)+'" y="'+(y[r]+26)+'" fill="'+(r?"#111":"white")+'">'+rows[r][c]+'</text>';
 return sharp(Buffer.from(svg+'<rect y="150" width="641" height="8" fill="#000"/></svg>')).jpeg({quality:94}).toBuffer();
}
it("polls detached Gmail offers through real jobs without creating lead, stock, price or mail records",async()=>{
 const old=env.OCR_PROVIDER;env.OCR_PROVIDER="auto";
 const organizationId="org_mfbmt",sales="sales@synthetic.invalid",vendor="vendor@synthetic.invalid";
 const now=Date.now(),file=await syntheticAttachment(),readFailures:string[]=[],readCounts=new Map<string,number>();
 const screenshot=screenshotPath?readFileSync(screenshotPath):null;
 if(screenshot&&hash(screenshot)!==screenshotSha)throw Error("The screenshot bytes do not match the approved fixture");
 const cases=[
  {id:"grid",body:"Please find attached our quotation as requested.",hasFile:true},
  {id:"file-fails",body:"Please find attached our quotation as requested.",hasFile:true,fail:true},
  {id:"text",body:"I am pleased to provide the following quote.\n1.SYNTHETIC CX-45-2NOS - 5.33 EA\nOn Tuesday, Some Vendor wrote:\n> 1.EXCLUDED OLD REQUEST-33NOS - 9.10 EA",hasFile:false},
  ...(screenshot?[{id:"user-screenshot",body:"Please find attached our quotation as requested.",hasFile:true}]:[]),
  ...(pastedCopy?[{id:"user-pasted-copy",body:Buffer.from(pastedCopy,"base64").toString("utf8").trim(),hasFile:false}]:[]),
 ];
 const mock=vi.spyOn(globalThis,"fetch").mockImplementation(async(incoming,opts)=>{
  const u=new URL(typeof incoming==="string"?incoming:incoming instanceof URL?incoming.href:incoming.url);
  if(u.hostname!=="gmail.googleapis.com"||!u.pathname.startsWith("/gmail/v1/users/me/")||
    (opts?.method!==undefined&&opts.method!=="GET")||new Headers(opts?.headers).get("Authorization")!=="Bearer fixture-access"){
   readFailures.push("unexpected fetch");throw Error("Only the Gmail-to-local test stub is permitted");
  }
  const p=u.pathname.slice("/gmail/v1/users/me/".length);
  if(p==="profile")return Response.json({emailAddress:sales,historyId:"100"});
  if(p==="history")return Response.json({historyId:"100",history:[{id:"100",messagesAdded:cases.map(c=>({message:{id:c.id,labelIds:["INBOX"]}}))}]});
  if(p==="messages")return Response.json({messages:cases.map(c=>({id:c.id}))});
  const [collection,id,kind,a]=p.split("/"),c=cases.find(v=>v.id===id);
  if(collection!=="messages"||!c)throw Error("Unknown fixture message");
  if(kind==="attachments"){
   expect(a).toBe("img");readCounts.set(id,(readCounts.get(id)??0)+1);
   if("fail" in c&&c.fail)return new Response(null,{status:404});
   const bytes=id==="user-screenshot"?screenshot!:file;
   return Response.json({size:bytes.length,data:bytes.toString("base64url")});
  }
  expect(u.searchParams.get("format")).toBe("full");
  const imagePart=id==="user-screenshot"?{mimeType:"image/png",filename:"user-quote.png",body:{size:screenshot!.length,attachmentId:"img"}}:
    {mimeType:"image/jpeg",filename:"synthetic.jpg",body:{size:file.length,attachmentId:"img"}};
  const parts=[
    {mimeType:"text/plain",body:{size:Buffer.byteLength(c.body),data:Buffer.from(c.body).toString("base64url")}},
    ...(c.hasFile?[imagePart]:[]),
  ];
  return Response.json({id:c.id,threadId:"thread-"+c.id,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",parts,headers:[
   {name:"From",value:vendor},{name:"To",value:sales},{name:"Subject",value:"Fixture delivered quotation"},{name:"Message-ID",value:"<"+id+"@synthetic.invalid>"},
  ]}});
 });
 try{await runWithTenant({organizationId,source:"test"},async()=>{
  await db.sourcingPolicy.create({data:{organizationId,outreachEnabled:false,pausedAt:new Date(now),commercialWorkflow:"OWNER_APPROVAL"}});
  await saveMailboxConnection({role:"SALES",provider:"GMAIL",address:sales,status:"CONNECTED",
   config:{accountEmail:sales,googleSubject:"synthetic-sales-scope",grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},
   secrets:{ACCESS_TOKEN:"fixture-access",EXPIRES_AT:String(now+3_600_000)}});
  const p=await syncEmailIntake({trigger:"poll"});expect(p.ok).toBe(true);
  const statuses=[];
  for(let i=0;i<cases.length;i++)statuses.push((await runNextJob("quote-fixture",{organizationId,types:["INGEST_MESSAGE"]})).ran);
  expect(statuses.every(Boolean)).toBe(true);
  const all=await db.message.findMany({where:{direction:"INBOUND"},include:{attachments:true}});
  expect(all).toHaveLength(cases.length);
  const list=(id:string)=>all.find(m=>m.externalMessageId==="<"+id+"@synthetic.invalid>");
  const detached=(id:string):{rows:QuoteObservation[];documents:{sourceId:string;status:string}[]}|undefined=>{
   const m=list(id);expect(m?.classification).toBe("SUPPLIER");expect(m?.enquiryId).toBeNull();
   return JSON.parse(m!.rawMeta??"{}").detachedQuote;
  };
  const rows=(id:string)=>detached(id)?.rows.map(q=>[q.rowNumber,q.quantity,q.unit,q.observedPrice,q.currency,q.pricingEligible]);
  expect(rows("text")).toEqual([[1,2,"NOS","5.33",null,false]]);
  expect(rows("grid")).toEqual([[1,8,"BOX","9.60",null,false],[2,8,"BOX","9.60",null,false],[3,12,"PCS","7.40",null,false]]);
  expect(list("grid")?.attachments[0]?.sha256).toBe(hash(file));
  expect(detached("grid")?.documents).toEqual([{sourceId:"attachment:"+hash(file),status:"transcribed"}]);
  expect(detached("file-fails")).toBeUndefined();
  if(screenshot){
   const observed=detached("user-screenshot");
   expect(observed?.documents).toEqual([{sourceId:"attachment:"+screenshotSha,status:"transcribed"}]);
   expect(list("user-screenshot")?.attachments[0]?.sha256).toBe(screenshotSha);
   expect(observed?.rows.map(q=>[q.rowNumber,q.description,q.quantity,q.unit,q.observedPrice,q.currency,q.pricingEligible])).toEqual(JSON.parse(screenshotOracle!));
   expect(observed?.rows.every(q=>q.origin==="image_transcript"&&q.sourceId==="attachment:"+screenshotSha&&q.bounds?.length===4)).toBe(true);
   expect(readCounts.get("user-screenshot")).toBe(1);
  }
  if(pastedCopy){
   expect(list("user-pasted-copy")?.bodyHash).toBe(hash(cases.at(-1)!.body));
   expect(rows("user-pasted-copy")).toEqual(JSON.parse(pastedOracle!));
  }
  expect(await db.enquiry.count()).toBe(0);
  expect(await db.enquiryItem.count()).toBe(0);
  expect(await db.supplierOffer.count()).toBe(0);
  expect(await db.supplierEmailReply.count()).toBe(0);
  expect(await db.supplierPriceHistory.count()).toBe(0);
  expect(await db.approvedSellingPrice.count()).toBe(0);
  expect(await db.inventoryMovement.count()).toBe(0);
  expect(await db.salesOrder.count()).toBe(0);
  expect(await db.purchaseOrder.count()).toBe(0);
  expect(await db.backgroundJob.count({where:{type:{not:"INGEST_MESSAGE"}}})).toBe(0);
  expect(await db.message.count({where:{direction:"OUTBOUND"}})).toBe(0);
  expect(readFailures).toEqual([]);expect(readCounts.get("grid")).toBe(1);expect(readCounts.get("file-fails")).toBe(1);
 })}finally{mock.mockRestore();env.OCR_PROVIDER=old}
},90_000);
