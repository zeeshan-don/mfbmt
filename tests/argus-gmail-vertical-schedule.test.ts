import { expect, it, vi } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { db, rawDb } from "../src/lib/db";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runWithTenant } from "../src/lib/tenant";
import { runNextJob } from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {parsePlaintextDemandTable} from "../src/lib/procurement/responsesPlaintextTable";

it("retains every Gmail plain-text RFQ cell through authorized native scheduled intake and worker extraction without delivery", async () => {
  const sales="sales@body-schedule.example";
  const procurement="procurement@body-schedule.example";
  const buyer="buyer@body-schedule.example";
  const organizationId="org_mfbmt";
  const headers=["PR","CODE","DETAILS","ADDITIONAL DETAILS","QTY","UNIT","PLANT"];
  const noteFront="Machined shell with bearing seat and a replaceable outer sleeve,";
  const noteTail="Retain key 7 mm and package label.";
  const rows=Array.from({length:27},(_,i)=>[
    String(782000+i),String(630000+i),["Abrasive sanding pad","Clamp guide bush","Mounting plate"][i%3]+" type N"+(i+1),
    i===20 ? noteFront+" "+noteTail : i%3===0 ? "" : "Keep drawing mark GT"+i, String(i+1),
    ({9:"Set",13:"EA",15:"ROL",24:"PAC"} as Record<number,string>)[i]??"PC","8500",
  ]);
  const flattened=rows.flatMap((row,i)=>i===20?[...row.slice(0,3),noteFront,noteTail,...row.slice(4)]:row);
  const retainedBody=["Dear buyer,","","Please quote the following items.","",...headers,...flattened,"","Thanks,"].join("\r\n");
  const subject="Synthetic vertical RFQ";
  const now=Date.now();
  const externalId="<vertical-rfq@body-schedule.example>";
  const providerReads: string[]=[]; let historyUpper="1000";
  const blockedCalls: string[]=[];
  const literal=parsePlaintextDemandTable(retainedBody);expect(literal.scope).toBe("recognized");expect(literal.rows).toHaveLength(27);
  const sourceRows=literal.rows.map(r=>r.sourceLine),modelCalls:string[]=[];
  for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-native",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_PUBLIC_SEARCH:"0"}))vi.stubEnv(k,v);
  const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
    const url=new URL(typeof input==="string" || input instanceof URL?input.toString():input.url);
    if(url.href==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
      const q=JSON.parse(String(init.body));expect(q.model).toBe("gpt-6.2-sol");
      const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),request=frame.events[0];
      const seen=(a:string)=>(frame.facts.recent as Array<{action:string;ok:boolean}>).some(v=>v.action===a&&v.ok);
      const next=!seen("read_request")?"read_request":!seen("record_case_disposition")?"record_case_disposition":!seen("save_extracted_demand")||Number(frame.facts.remainingSourceRows)>0?"save_extracted_demand":!seen("get_inventory_coverage")||Number(frame.facts.uncheckedStock)>0?"get_inventory_coverage":"wait";
      const name=next==="wait"?"wait_for_case_event":"request_"+next;expect(q.tools.some((t:{name:string})=>t.name===name)).toBe(true);
      const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:request.id,caseSourceVersion:request.version};
      if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:"Please quote the following items."});
      if(next==="save_extracted_demand"){const cursor=Math.max(0,sourceRows.length-Number(frame.facts.remainingSourceRows||sourceRows.length));Object.assign(args,{sourceId:request.id,bodyRows:sourceRows.slice(cursor,cursor+20)});}
      if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.filter((x:{status:string})=>x.status==="UNCHECKED").slice(0,20).map((x:{lineId:string})=>x.lineId)});
      modelCalls.push(name);return Response.json({id:"fixture-"+modelCalls.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"body-"+modelCalls.length}],usage:{input_tokens:1,output_tokens:1}});
    }
    const auth=new Headers(init?.headers).get("Authorization");
    const role=auth==="Bearer isolated-sales"?"sales":auth==="Bearer isolated-procurement"?"procurement":null;
    const base="/gmail/v1/users/me/";
    if(url.origin!=="https://gmail.googleapis.com" || !url.pathname.startsWith(base) ||
        init?.method && init.method.toUpperCase()!=="GET" || !role) {
      blockedCalls.push(url.pathname);
      throw new Error("Fixture blocks non-Gmail reads and every outbound call.");
    }
    const path=url.pathname.slice(base.length);
    providerReads.push(role+":"+path);
    if(path==="profile") return Response.json({emailAddress:role==="sales"?sales:procurement,historyId:historyUpper});
    if(path==="history") return Response.json({history:role==="sales"?[{messagesAdded:[{message:{id:"deleted-before-fetch"}},{message:{id:"vertical-rfq"}}]}]:[]});
    if(path==="messages/deleted-before-fetch" && role==="sales") return Response.json({error:{code:404,status:"NOT_FOUND",message:"Requested entity was not found."}},{status:404});
    if(path==="messages/vertical-rfq" && role==="sales") return Response.json({
      id:"vertical-rfq",threadId:"vertical-rfq",internalDate:String(now),labelIds:["INBOX"],
      payload:{mimeType:"text/plain",headers:[
        {name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:subject},{name:"Message-ID",value:externalId},
      ],body:{data:Buffer.from(retainedBody,"utf8").toString("base64url")}},
    });
    throw new Error("Unexpected read from Gmail emulator.");
  });
  try {
    await runWithTenant({organizationId,source:"test"},async()=>{
      await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});
      await db.sourcingPolicy.upsert({where:{organizationId},create:{organizationId,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false},update:{commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false,pausedAt:null}});
      const policy=deriveIntakePolicy({sales,procurement,whatsapp:null,caseCalls:16,monthlyAed:20,research:false,outreach:false})!;
      await db.appSetting.create({data:{organizationId,key:"procurement.agent.v1",value:JSON.stringify(policy)}});
      for(const [role,address,token] of [["SALES",sales,"isolated-sales"],["PROCUREMENT",procurement,"isolated-procurement"]] as const) {
        await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",
          config:{accountEmail:address,historyId:"900",initialSyncCompleted:true,googleSubject:"synthetic-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},
          secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
      }
      expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,skipped:1,failed:0});
      expect(await db.auditLog.count({where:{action:"email.gmail_message_unavailable"}})).toBe(1);
      const missingAudit=await db.auditLog.findFirstOrThrow({where:{action:"email.gmail_message_unavailable"}});
      expect(JSON.parse(missingAudit.metaJson)).toMatchObject({nativeMessageId:"deleted-before-fetch",role:"SALES",httpStatus:404,code:"NOT_FOUND"});
      expect(JSON.parse((await db.mailboxConnection.findFirstOrThrow({where:{role:"SALES"}})).configJson)).toMatchObject({historyId:"1000",gmailSplitContinuation:null});
      historyUpper="1100";
      expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:0,skipped:2,failed:0});
      expect(JSON.parse((await db.mailboxConnection.findFirstOrThrow({where:{role:"SALES"}})).configJson)).toMatchObject({historyId:"1100",gmailSplitContinuation:null});
      expect(await db.auditLog.count({where:{action:"email.gmail_message_unavailable"}})).toBe(1);
      expect(await db.message.count({where:{externalMessageId:externalId}})).toBe(1);
      expect(providerReads.filter(p=>p.endsWith(":messages"))).toEqual([]);
      const message=await db.message.findFirstOrThrow({where:{externalMessageId:externalId}});
      expect(message.body===retainedBody).toBe(true);
      expect(JSON.parse(message.bodyTablesJson??"[]")).toEqual([]);
      const types=[JOB_TYPES.INGEST_MESSAGE,JOB_TYPES.EXTRACT_ENQUIRY] as const;
      for(let i=0;i<2;i++) {
        expect(await runNextJob("vertical-gmail-fixture",{organizationId,types})).toMatchObject({ran:true,outcome:"completed"});
      }
      const enquiry=await db.enquiry.findFirstOrThrow({where:{rawText:retainedBody}});
      const state=JSON.parse((await db.appSetting.findFirstOrThrow({where:{organizationId,key:"procurement.agent.run.v1:"+enquiry.id}})).value);
      expect(state).toMatchObject({remainingInputs:0,uncheckedRows:0});
      const items=await db.enquiryItem.findMany({where:{enquiryId:enquiry.id,retiredAt:null},orderBy:{lineNo:"asc"}});
      expect(items).toHaveLength(27);
      const values=items.map(item=>{
        const proof=JSON.parse(item.extractedJson??"{}").bodyTableProof;
        expect(proof.originalColumns.map((c:{label:string})=>c.label)).toEqual(headers);
        expect(proof.originalColumns.every((c:{sourceLines:number[]})=>c.sourceLines.every(n=>proof.sourceLines.includes(n)))).toBe(true);
        expect(proof.quantityText).toBe(String(item.quantity));expect(proof.rawText).toBe(item.rawText);
        return proof.originalColumns.map((c:{text:string})=>c.text);
      });
      expect(values.filter((value,i)=>JSON.stringify(value)!==JSON.stringify(rows[i])).length).toBe(0);
      expect(modelCalls.filter(v=>v==="request_save_extracted_demand")).toHaveLength(2);
      expect(modelCalls.filter(v=>v==="request_get_inventory_coverage")).toHaveLength(2);
      expect(await db.outboundMessage.count()).toBe(0);
      expect(providerReads).toContain("sales:messages/vertical-rfq");
      expect(blockedCalls).toEqual([]);
    });
  } finally {
    fetchMock.mockRestore();
    vi.unstubAllEnvs();
    await rawDb.$disconnect();
  }
},60_000);
