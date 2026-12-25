import { afterAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rawDb } from "../src/lib/db-base";
import {db} from "../src/lib/db";
import {runNextJob} from "../src/lib/workflow/process";
import {deriveIntakePolicy} from "../src/lib/procurement/defaultIntakePolicy";
import {boundedMsgDemand} from "../src/lib/procurement/boundedMsgDemand";
import {seedPreCutoverClassifiedEnquiryForRegression} from "./fixtures/preCutoverClassifiedEnquiry";
import { runWithTenant } from "../src/lib/tenant";
import {
  extractEnquiryById,
  ingestInboundMessage,
  processInboundMessage,
} from "../src/lib/workflow/enquiry";

/**
 * Golden regression from the real MOL Pakistan RFQ #AIA/30777/26.
 *
 * Unlike the extraction-only golden test, this drives the production services:
 * a durable inbound message is stored, classified, an enquiry is created, and
 * the attached Outlook `.msg` is read into enquiry-item rows in PostgreSQL.
 * A dedicated INDUSTRIAL tenant keeps the assertion independent of how the
 * shared demo tenant is configured.
 */

const RUN = randomUUID().slice(0, 8);
const externalMessageId = `golden-msg-${RUN}@mol.example`;
const from = `buyer-${RUN}@mol.example`;
const organizationId = `org_golden_msg_${RUN}`;
const nativeOrg=organizationId+"_native";

afterAll(async () => {
  await rawDb.organization.deleteMany({ where: { id: {in:[organizationId,nativeOrg]} } }).catch(() => undefined);
  await rawDb.$disconnect();
});

describe("golden MOL Pakistan RFQ through the database ingestion path", () => {
  it("retains the historical legacy .msg parser and full industrial identity assertions", async () => {
    await rawDb.organization.create({
      data: {
        id: organizationId,
        slug: `golden-msg-${RUN}`,
        name: `Golden MSG ${RUN}`,
        country: "AE",
        timezone: "Asia/Dubai",
        defaultCurrency: "AED",
        procurementProfile: "INDUSTRIAL",
        status: "ACTIVE",
      },
    });

    const buffer = readFileSync(
      path.join(process.cwd(), "tests", "fixtures", "rfq-aia-30777-26.msg"),
    );

    const result = await runWithTenant({ organizationId, source: "test" }, async () => {
      const ingested = await ingestInboundMessage({
        channel: "EMAIL",
        externalMessageId,
        from,
        fromName: "MOL Pakistan Buyer",
        subject: 'RFQ #AIA/30777/26 "STO PR FTM OF NOVEMBER 2025 - GAS CHROMATOGRAPHS ITEMS"',
        body: "Dear Sir, please find our RFQ in the attached message.",
        attachments: [{ filename: "RFQ-AIA-30777-26.msg", buffer }],
      });
      expect(ingested.duplicate).toBe(false);
      expect(ingested.ignored).toBe(false);
      expect(ingested.warnings).toEqual([]);

      const processed = await processInboundMessage(ingested.messageId);
      expect(processed.outcome).toBe("agent_policy_held");expect(processed.enquiryId).toBeFalsy();
      // Separately restore a pre-release already classified source for the
      // historical extraction assertions. Do not elect new ownership from it.
      const enquiryId = await seedPreCutoverClassifiedEnquiryForRegression(organizationId,ingested.messageId);
      const extracted = await extractEnquiryById(enquiryId);

      return { ingested, enquiryId, extracted };
    });

    const enquiry = await rawDb.enquiry.findUniqueOrThrow({ where: { id: result.enquiryId } });
    expect(enquiry.classification).toBe("RFQ");

    const message = await rawDb.message.findUniqueOrThrow({ where: { id: result.ingested.messageId } });
    expect(message.enquiryId).toBe(result.enquiryId);
    // Receipt → classification → extraction queue. The extraction itself was
    // run above through the same service the worker calls.
    expect(message.processingStatus).toBe("PROCESSING");
    expect(
      await rawDb.backgroundJob.count({
        where: { type: "EXTRACT_ENQUIRY", payloadJson: { contains: result.enquiryId } },
      }),
    ).toBe(1);
    expect(await rawDb.attachment.count({ where: { messageId: message.id } })).toBe(1);

    expect(result.extracted.items).toBe(2);
    const items = await rawDb.enquiryItem.findMany({
      where: { enquiryId: result.enquiryId },
      orderBy: { lineNo: "asc" },
    });
    expect(items).toHaveLength(2);

    const specs = items.map((item) => {
      const parsed = JSON.parse(item.industrialSpecJson ?? "{}") as {
        attributes?: Record<string, string>;
      };
      return parsed.attributes ?? {};
    });
    expect(specs.map((attributes) => attributes.partNumber)).toEqual(
      expect.arrayContaining(["2-3-0700-755", "3-2350-122"]),
    );
    for (const attributes of specs) {
      expect(attributes.manufacturer).toMatch(/DANIEL MEASUREMENT AND CONTROLS/i);
      expect(attributes.compatibleEquipment).toMatch(/GAS CHROMATOGRAPH/i);
    }

    // Sequence numbers in the first table column are not quantities.
    expect(items.map((item) => item.quantity)).toEqual([1, 1]);
    expect(items.map((item) => item.unit).sort()).toEqual(["kit", "pcs"]);
    expect(new Set(items.map((item) => item.description)).size).toBe(2);
  });
});

it("the same golden MSG binds both exact technical rows through authorized native intake without exposing commercial contents",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const b=readFileSync(path.join(process.cwd(),"tests","fixtures","rfq-aia-30777-26.msg")),projection=await boundedMsgDemand(b);
 expect(projection).toHaveLength(2);
 expect(projection!.map(r=>[r.cells[2],r.cells[3]])).toEqual([["01","EACH"],["01","KIT"]]);
 expect(JSON.stringify(projection)).not.toMatch(/@|NET 30|Ex-Works|Proposal should be submitted|November 24, 2026/);
 await rawDb.organization.create({data:{id:nativeOrg,slug:"native-golden-"+RUN,name:"Native golden fixture",country:"AE",timezone:"Asia/Dubai",defaultCurrency:"AED",procurementProfile:"INDUSTRIAL",status:"ACTIVE"}});
 const outer="Dear Sir, please find our RFQ in the attached message.",sales="authorized-sales@fixture.invalid";
 const journey=["read_request","inspect_original_attachment","record_case_disposition","save_extracted_demand","get_inventory_coverage","wait"],called:string[]=[];
 try{
 for(const [k,v] of Object.entries({ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only-sol",ARGUS_RESPONSES_INPUT_USD_PER_M:"2",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"10",ARGUS_RESPONSES_MAX_TURNS:"8",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-only-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 // All calls are deterministic fixture answers in this one process; the
 // network fence remains active and no golden source is sent to a provider.
 vi.stubGlobal("fetch",async(_url:unknown,init?:RequestInit)=>{
  const q=JSON.parse(String(init?.body));expect(q.model).toBe("gpt-6.2-sol");
  expect(JSON.stringify(q.input)).not.toMatch(/buyer@example.com|NET 30|Ex-Works|Proposal should be submitted|November 24, 2026/);
  const frame=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content);
  const next=journey[called.length],name=next==="wait"?"wait_for_case_event":"request_"+next;
  expect(q.tools.map((x:{name:string})=>x.name)).toContain(name);
  expect(q.tools.map((x:{name:string})=>x.name).some((x:string)=>/prepare_.*(?:quotation|rfq)|dispatch|send_|calculate_commercial_plan/.test(x))).toBe(false);
  const args:Record<string,unknown>=next==="wait"?{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"}:{caseEventId:frame.events[0].id,caseSourceVersion:frame.events[0].version};
  if(next==="inspect_original_attachment")Object.assign(args,{attachmentId:frame.facts.originalInspections[0].id,sha256:frame.facts.originalInspections[0].sha256});
  if(next==="record_case_disposition")Object.assign(args,{disposition:"DEMAND",sourceQuote:outer});
  if(next==="save_extracted_demand")Object.assign(args,{sourceId:frame.facts.originalInspections[0].id,sourceVersion:frame.events[0].version,rows:projection!.map((r,i)=>({sourceLine:i+1,description:r.cells[1],quantityText:r.cells[2],unitText:r.cells[3]}))});
  if(next==="get_inventory_coverage")Object.assign(args,{lineIds:frame.facts.stockRows.map((l:{lineId:string})=>l.lineId)});
  called.push(name);return Response.json({id:"fixture-"+called.length,model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:"fixture-"+called.length}],usage:{input_tokens:1,output_tokens:1}});
 });
 await runWithTenant({organizationId:nativeOrg,source:"test"},async()=>{
  await db.sourcingPolicy.create({data:{organizationId:nativeOrg,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});
  const connection=await db.mailboxConnection.create({data:{organizationId:nativeOrg,address:sales,provider:"GMAIL",role:"SALES",status:"CONNECTED"}});
  const p=deriveIntakePolicy({sales,procurement:null,whatsapp:null,caseCalls:16,monthlyAed:40,research:false,outreach:false})!;
  await db.appSetting.create({data:{organizationId:nativeOrg,key:"procurement.agent.v1",value:JSON.stringify(p)}});
  const m=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from:"first-buyer@fixture.invalid",to:sales,subject:"Request for quotation",body:outer,nativeSalesOrigin:{provider:"GMAIL",address:sales,connectionId:connection.id},attachments:[{filename:"original.msg",buffer:b}]});
  const intake=await processInboundMessage(m.messageId);expect(intake.outcome).toBe("neutral_case_created");
  const id=intake.enquiryId!,job=await runNextJob("golden-native-recording",{organizationId:nativeOrg,types:["EXTRACT_ENQUIRY"]});expect(job.outcome).toBe("completed");
  expect(called).toHaveLength(6);
  const rows=await db.enquiryItem.findMany({where:{organizationId:nativeOrg,enquiryId:id},orderBy:{lineNo:"asc"}});expect(rows).toHaveLength(2);
  expect(rows.map(r=>r.description)).toEqual(projection!.map(r=>r.cells[1]));expect(rows.map(r=>r.quantity)).toEqual([1,1]);expect(rows.map(r=>r.unit)).toEqual(["pcs","kit"]);
  expect(rows.every(r=>r.description.includes("DANIEL MEASUREMENT AND CONTROLS")&&r.description.includes("GAS CHROMATOGRAPH"))).toBe(true);expect(rows.map(r=>JSON.parse(r.industrialSpecJson??"{}").attributes?.partNumber)).toEqual(["2-3-0700-755","3-2350-122"]);
  const enquiry=await db.enquiry.findFirstOrThrow({where:{id,organizationId:nativeOrg}});expect(enquiry.deliveryDate).toBeNull();expect(enquiry.responseDeadline).toBeNull();
  expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
 });
 }finally{vi.unstubAllEnvs();vi.unstubAllGlobals();}
},120000);
