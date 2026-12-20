import { expect, it, vi } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { db, rawDb } from "../src/lib/db";
import { saveMailboxConnection } from "../src/lib/email/mailboxes";
import { syncEmailIntake } from "../src/lib/email/sync";
import { runWithTenant } from "../src/lib/tenant";
import { runNextJob } from "../src/lib/workflow/process";

it("retains every Gmail plain-text RFQ cell through scheduled intake and worker extraction without delivery", async () => {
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
  const providerReads: string[]=[];
  const blockedCalls: string[]=[];
  const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
    const url=new URL(typeof input==="string" || input instanceof URL?input.toString():input.url);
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
    if(path==="profile") return Response.json({emailAddress:role==="sales"?sales:procurement,historyId:"1000"});
    if(path==="messages") return Response.json({messages:role==="sales"?[{id:"vertical-rfq"}]:[]});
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
      for(const [role,address,token] of [["SALES",sales,"isolated-sales"],["PROCUREMENT",procurement,"isolated-procurement"]] as const) {
        await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",
          config:{accountEmail:address,googleSubject:"synthetic-"+role,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},
          secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
      }
      expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({ok:true,processed:1,failed:0});
      const message=await db.message.findFirstOrThrow({where:{externalMessageId:externalId}});
      expect(message.body===retainedBody).toBe(true);
      expect(JSON.parse(message.bodyTablesJson??"[]")).toEqual([]);
      const types=[JOB_TYPES.INGEST_MESSAGE,JOB_TYPES.EXTRACT_ENQUIRY] as const;
      for(let i=0;i<2;i++) {
        expect(await runNextJob("vertical-gmail-fixture",{organizationId,types})).toMatchObject({ran:true,outcome:"completed"});
      }
      const enquiry=await db.enquiry.findFirstOrThrow({where:{rawText:retainedBody}});
      const proof=JSON.parse(enquiry.extractedJson??"{}").procurement?.bodyVerification;
      expect(proof).toMatchObject({method:"original_body_cells",completeBody:true,headersOriginal:headers});
      expect(proof?.spans).toHaveLength(27);
      const items=await db.enquiryItem.findMany({where:{enquiryId:enquiry.id,retiredAt:null},orderBy:{lineNo:"asc"}});
      expect(items).toHaveLength(27);
      const values=items.map(item=>{
        const source=JSON.parse(item.extractedJson??"{}").procurementEvidence;
        return [source?.otherFields?.PR?.value,source?.otherFields?.CODE?.value,item.description,
          source?.otherFields?.["ADDITIONAL DETAILS"]?.value||"",String(item.quantity),source?.fields?.unit?.value,
          source?.otherFields?.PLANT?.value];
      });
      expect(values.filter((value,i)=>JSON.stringify(value)!==JSON.stringify(rows[i])).length).toBe(0);
      expect(await db.outboundMessage.count()).toBe(0);
      expect(providerReads).toContain("sales:messages/vertical-rfq");
      expect(blockedCalls).toEqual([]);
    });
  } finally {
    fetchMock.mockRestore();
    await rawDb.$disconnect();
  }
},60_000);
