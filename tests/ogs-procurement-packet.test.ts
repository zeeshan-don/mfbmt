import { createHash,randomUUID } from "node:crypto";
import { describe, expect, it,vi } from "vitest";
import { alternateWorkbook, gateDescription, ogsBody, ogsSubject, ogsWorkbook, technicalPdf, waferDescription } from "./fixtures/ogs-procurement";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { classifyProcurementPacket, extractProcurementRows, verifyProcurementRows, type PacketItem } from "../src/lib/intake/procurementPacket";
import { procurementQuantity } from "../src/lib/catalog/procurementUnits";
import { db, rawDb } from "../src/lib/db";
import { ingestInboundMessage, processInboundMessage, extractEnquiryById } from "../src/lib/workflow/enquiry";
import { procurementReadiness, procurementSummary } from "../src/lib/workflow/procurementReadiness";
import { updateEnquiryItemValues } from "../src/lib/workflow/itemEdit";
import { createDraftSupplierQuoteRequest } from "../src/lib/workflow/supplierQuotes";
import { runSourcingForItem } from "../src/lib/sourcing/engine";
import { runWithTenant } from "../src/lib/tenant";
import {saveMailboxConnection} from "../src/lib/email/mailboxes";
import {syncEmailIntake} from "../src/lib/email/sync";
import {runNextJob} from "../src/lib/workflow/process";
import {nativeReadingPreview,provisionNativeReading} from "../src/lib/procurement/existingTenantIntakePolicy";

async function workbookSource(buffer: Buffer, id: string) {
  const doc = await analyzeDocument(buffer, "material.xlsx");
  return { ...doc, id, filename: "material.xlsx", kind: "excel" as const };
}

async function referenceSource(buffer: Buffer, id: string) {
  const doc = await analyzeDocument(buffer, "support.pdf");
  return { ...doc, id, filename: "support.pdf", kind: "pdf" as const };
}

const email = { id: "fixture-email", body: ogsBody, subject: ogsSubject };

describe("sanitized OGS procurement packet", () => {
  it("accounts for every MTO row exactly once and ignores specifications, samples and correspondence as demand", async () => {
    const [workbook, pdf] = await Promise.all([ogsWorkbook(), technicalPdf()]);
    const [sheet, reference] = await Promise.all([workbookSource(workbook, "excel"), referenceSource(pdf, "pdf")]);
    const packet = classifyProcurementPacket([sheet, reference], email);
    expect(packet.decisions.map((entry) => entry.role)).toEqual(["CORRESPONDENCE", "PROCUREMENT_DEMAND", "TECHNICAL_REFERENCE"]);
    const { items, verification } = extractProcurementRows(packet);
    expect(verification).toEqual([]);
    expect(items).toHaveLength(19);
    expect(new Set(items.map((item) => item.sourceKey)).size).toBe(19);
    const [gate, wafer, missing, material] = items;
    expect(gate).toMatchObject({
      description: gateDescription, size: "4in", quantity: 6, unit: null, category: "Valves", material: "A351 CF8M",
      procurementEvidence: { rowNumber: 3, quantityMethod: "calculated",
        fields: { quantity: { address: "H3", value: null, formula: "SUM(D3:F3)" }, certification: { address: "G3", value: "MTC 3.2" } } },
    });
    expect(gate.procurementEvidence.components.map(({ address, cell }) => [address, cell?.value])).toEqual([["D3", 1], ["E3", 2], ["F3", 3]]);
    expect(gate.standard).toBe("API 600");
    expect(gate.technicalEvidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "standard", page: 2, sourceDocumentId: "pdf", decision: "stated" }),
      expect.objectContaining({ field: "material", page: 2, decision: "validated" }),
    ]));
    expect(gate.technicalEvidence.every((entry) => entry.page === 2)).toBe(true);
    expect(wafer).toMatchObject({ description: waferDescription, category: "Valves", quantity: 6, material: "SS316L",
      procurementEvidence: { quantityMethod: "formula_cache" }, rowReview: { flags: expect.arrayContaining(["technical_conflict:material"]) } });
    expect(missing.quantity).toBeNull();
    expect(missing.procurementIssues).toContain("quantity_formula_unresolved");
    expect(material.quantity).toBeNull();
    expect(items[18]).toMatchObject({ quantity: 1.5, unit: "pcs", procurementEvidence: { rowNumber: 3, sheet: "Small bore" } });
    expect(items.every((item) => !/Valve Data Sheets|Types of Valves|Please|Air Cooler Upgrade/.test(item.description))).toBe(true);
  });

  it("supports multiple independent demand workbooks, merged cells, and multiple supporting references", async () => {
    const [a, b, conflicting] = await Promise.all([
      ogsWorkbook().then((buffer) => workbookSource(buffer, "a")),
      alternateWorkbook().then((buffer) => workbookSource(buffer, "b")),
      technicalPdf([
        "Technical specification. Valve products shall comply with the applicable standards.",
        "Valve Tag: GV-101\nApplicable Standard: API 602",
        "Drawing Ref: DWG-100\nItem Number: 22\nApplicable Standard: API 6D",
        "Drawing Ref: DWG-999\nItem Number: 23\nApplicable Standard: ASME B16.34",
      ]).then((buffer) => referenceSource(buffer, "other")),
    ]);
    const noPdf = extractProcurementRows(classifyProcurementPacket([a, b], email));
    expect(noPdf.items).toHaveLength(21);
    expect(noPdf.items[0].technicalEvidence).toEqual([]);
    expect(noPdf.items[20]).toMatchObject({ quantity: 2.5, unit: "pcs", size: "3in",
      procurementEvidence: { fields: { size: { address: "B7", mergedFrom: "B6" }, unit: { hidden: true } } },
      rowReview: { flags: expect.arrayContaining(["hidden_source_row"]) },
    });
    const first = await technicalPdf().then((buffer) => referenceSource(buffer, "first"));
    const withReferences = extractProcurementRows(classifyProcurementPacket([a, b, first, conflicting], email));
    expect(withReferences.items[0].standard).toBeNull();
    expect(withReferences.items[0].procurementIssues).toContain("technical_conflict:standard");
    expect(withReferences.items[19].standard).toBe("API 6D");
    expect(withReferences.items[20].technicalEvidence).toEqual([]);
  });

  it("detects missing, extra, duplicate and altered source records independently", async () => {
    const document = await ogsWorkbook().then((buffer) => workbookSource(buffer, "a"));
    const packet = classifyProcurementPacket([document], email);
    const { items } = extractProcurementRows(packet);
    const changed: PacketItem = { ...items[0], quantity: 316, unit: "l", size: null, otherSpecs: {}, category: "Flanges" };
    const result = verifyProcurementRows(packet.rows, [changed, items[0], { ...items[1], sourceKey: "invented" }]);
    expect(result.map((issue) => issue.code)).toEqual(expect.arrayContaining([
      "quantity_source_mismatch", "unit_source_mismatch", "size_source_mismatch", "certification_source_mismatch",
      "category_source_mismatch", "duplicate_source_row", "unsupported_source_row", "missing_source_row",
    ]));
    for (const grade of ["316L", "SS316L", "A351 CF8M", "800#", '4"', "MTC 3.2", "not quantified"]) {
      expect(procurementQuantity(grade)).toEqual({ quantity: null, unit: null });
    }
    expect(procurementQuantity("10 PCS")).toEqual({ quantity: 10, unit: "pcs" });
    expect(procurementQuantity("1/2 TON")).toEqual({ quantity: 0.5, unit: "t" });
  });
});

describe.skipIf(process.env.SKIP_TEST_DB === "1")("OGS packet persistence and readiness", () => {
  it("persists 19 active lines, retires old candidates and preserves corrections across concurrent retries", async () => {
    const slug = `ogs-packet-${randomUUID()}`;
    const organization = await rawDb.organization.create({ data: {
      slug, name: "Sanitized OGS regression", procurementProfile: "INDUSTRIAL",
    } });
    try {
      await runWithTenant({ organizationId: organization.id, source: "job" }, async () => {
      const [workbook, pdf] = await Promise.all([ogsWorkbook(), technicalPdf()]);
      const received = await ingestInboundMessage({
        channel: "EMAIL", externalMessageId: `ogs-packet-${randomUUID()}`, from: "fixture@example.test",
        subject: ogsSubject, body: ogsBody, attachments: [
          { filename: "Manual Valves - Air Cooler Upgrade.xlsx", buffer: workbook },
          { filename: "Piping and Pipeline Valves.pdf", buffer: pdf },
        ],
      });
      const handled = await processInboundMessage(received.messageId);
      if (!handled.enquiryId) throw new Error(`Unexpected ingestion result: ${handled.outcome}`);
      const enquiryId = handled.enquiryId;
      const stale = await db.enquiryItem.create({ data: {
        enquiryId, description: "Types of Valves", sourceRef: "Piping and Pipeline Valves.pdf page 1",
        quantity: 316, unit: "l", extractedJson: JSON.stringify({ description: "Types of Valves" }),
      }});
      expect(await extractEnquiryById(enquiryId)).toMatchObject({ items: 19, requiresReview: true });
      expect((await db.enquiryItem.findUniqueOrThrow({ where: { id: stale.id } })).retiredAt).toBeInstanceOf(Date);
      let active = await db.enquiryItem.findMany({ where: { enquiryId, retiredAt: null }, orderBy: { lineNo: "asc" } });
      const first = active[0];
      expect(first).toMatchObject({ quantity: 6, unit: null, size: "4in" });
      expect(procurementReadiness(first)).toMatchObject({ canRequest: false, reasons: expect.arrayContaining(["missing:unit"]) });
      expect(procurementReadiness(active[2]).reasons).toContain("missing:quantity");
      expect(procurementSummary(active)).toMatchObject({ total: 19, needsClarification: 18, missingCritical: 18, readyForRfq: 1 });
      expect(active[18]).toMatchObject({ unit: "pcs", quantity: 1.5 });
      expect(procurementReadiness(active[18]).canRequest).toBe(true);
      const supplier = await db.supplier.create({ data: { name: `Fixture supplier ${randomUUID()}`, email: "fixture-supplier@example.test" } });
      const owner = await db.user.create({ data: {
        email: "fixture-owner@example.test", name: "Fixture Owner", role: "OWNER", passwordHash: "not-a-real-password-hash",
      } });
      const request = { supplierId: supplier.id, enquiryItemId: first.id, userId: owner.id, actorLabel: "fixture" };
      expect(await createDraftSupplierQuoteRequest(request)).toMatchObject({ ok: false, error: expect.stringContaining("missing:unit") });

      await updateEnquiryItemValues({ itemId: first.id, values: { quantity: 7, unit: "PCS" }, confirm: true });
      expect(await createDraftSupplierQuoteRequest(request)).toMatchObject({ ok: true });
      expect(await runSourcingForItem(first.id)).toMatchObject({ status: expect.any(String) });
      const ids = active.map((item) => item.id);
      await Promise.all([extractEnquiryById(enquiryId, { forceDocumentProcessing: true }), extractEnquiryById(enquiryId)]);
      active = await db.enquiryItem.findMany({ where: { enquiryId, retiredAt: null }, orderBy: { lineNo: "asc" } });
      expect(active.map((item) => item.id)).toEqual(ids);
      expect(active[0]).toMatchObject({ quantity: 7, unit: "pcs" });
      expect(JSON.parse(active[0].extractedJson ?? "{}").procurementEvidence.quantity).toBe(6);
      expect(procurementReadiness(active[0]).canRequest).toBe(true);
      const enquiry = await db.enquiry.findUniqueOrThrow({ where: { id: enquiryId } });
      expect(JSON.parse(enquiry.extractedJson ?? "{}").customerContext).toMatchObject({ projectName: "Air Cooler Upgrade", messageId: received.messageId });
      expect(enquiry.responseDeadline?.toISOString().slice(0, 10)).toBe("2027-01-20");
      expect(enquiry.deliveryDate?.toISOString().slice(0, 10)).toBe("2027-02-15");

      const sheet = await db.attachment.findFirstOrThrow({ where: { enquiryId, filename: { endsWith: ".xlsx" } } });
      await db.attachment.update({ where: { id: sheet.id }, data: { storagePath: `missing/${randomUUID()}.xlsx` } });
      expect(await extractEnquiryById(enquiryId, { forceDocumentProcessing: true })).toMatchObject({ items: 19, requiresReview: true });
      expect((await db.enquiryItem.findUniqueOrThrow({ where: { id: first.id } })).quantity).toBe(7);
      await db.attachment.update({ where: { id: sheet.id }, data: { storagePath: sheet.storagePath } });
      expect(await extractEnquiryById(enquiryId, { forceDocumentProcessing: true })).toMatchObject({ items: 19 });
      expect(await db.enquiryItem.count({ where: { enquiryId, retiredAt: null } })).toBe(19);
      });
    } finally {
      await rawDb.organization.delete({ where: { id: organization.id } });
    }
  }, 60_000);
});


// Security regression only, NOT replacement acceptance for the 19-line OGS
// end-to-end test above. The original packet has multiple worksheets, formulas,
// missing units and a reference PDF without explicit authored role assignment.
// A fail-closed hold proves nothing about native 19-row persistence parity.
it("retains the exact complex original OGS packet without commercial effects when native binding cannot verify it",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.ARGUS_TRANSPORT).toBe("recording");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
 const nonce=randomUUID(),org=(await rawDb.organization.create({data:{slug:"ogs-native-hold-"+nonce,name:"OGS packet recording fixture",procurementProfile:"INDUSTRIAL"}})).id,sales="sales@"+nonce+".test",proc="procurement@"+nonce+".test",buyer="buyer@"+nonce+".test",mid="<"+nonce+"@ogs.test>",now=Date.now();
 const files=[{name:"Manual Valves - Air Cooler Upgrade.xlsx",mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",bytes:await ogsWorkbook()},{name:"Piping and Pipeline Valves.pdf",mime:"application/pdf",bytes:await technicalPdf()}];
 const digests=files.map(x=>createHash("sha256").update(x.bytes).digest("hex"));
 const unexpected:string[]=[],actions:string[]=[];
 for(const [k,v] of Object.entries({ARGUS_AGENT_FIRST_ENABLED:"1",ARGUS_RESPONSES_ENABLED:"1",ARGUS_RESPONSES_MODEL:"gpt-6.2-sol",ARGUS_RESPONSES_API_KEY:"fixture-only",ARGUS_RESPONSES_INPUT_USD_PER_M:"1",ARGUS_RESPONSES_OUTPUT_USD_PER_M:"2",ARGUS_RESPONSES_MAX_CALLS:"16",ARGUS_CASE_GOVERNOR_KEY:"fixture-governor",ARGUS_CASE_GOVERNOR_INPUT_USD_PER_M:"8",ARGUS_CASE_GOVERNOR_OUTPUT_USD_PER_M:"40"}))vi.stubEnv(k,v);
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
  const u=new URL(String(input)),token=new Headers(init?.headers).get("authorization"),address=token==="Bearer ogs-sales"?sales:token==="Bearer ogs-proc"?proc:null;
  if(u.origin==="https://gmail.googleapis.com"&&address&&(init?.method??"GET")==="GET"){
   const p=u.pathname.replace(/^\/gmail\/v1\/users\/me\//,"");if(p==="profile")return Response.json({emailAddress:address,historyId:"107"});if(p==="messages")return Response.json({messages:address===sales?[{id:nonce}]:[]});if(p==="history")return Response.json({historyId:"107",history:[]});
   for(const [i,f] of files.entries())if(p===`messages/${nonce}/attachments/${i}`&&address===sales)return Response.json({size:f.bytes.length,data:f.bytes.toString("base64url")});
   if(p===`messages/${nonce}`&&address===sales)return Response.json({id:nonce,threadId:nonce,internalDate:String(now),labelIds:["INBOX"],payload:{mimeType:"multipart/mixed",headers:[{name:"From",value:buyer},{name:"To",value:sales},{name:"Subject",value:ogsSubject},{name:"Message-ID",value:mid},{name:"Authentication-Results",value:"fixture; dmarc=pass"}],parts:[{mimeType:"text/plain",body:{size:Buffer.byteLength(ogsBody),data:Buffer.from(ogsBody).toString("base64url")}},...files.map((f,i)=>({mimeType:f.mime,filename:f.name,body:{attachmentId:String(i),size:f.bytes.length}}))]}});
  }
  if(u.origin==="https://api.openai.com"&&u.pathname==="/v1/responses"){
   const q=JSON.parse(String(init?.body)),menu=q.tools.map((t:{name:string})=>t.name);
   const send=(name:string,args:unknown)=>{actions.push(name);return Response.json({id:"ogs-"+randomUUID(),model:q.model,status:"completed",output:[{type:"function_call",name,arguments:JSON.stringify(args),call_id:randomUUID()}],usage:{input_tokens:4,output_tokens:2}})};
   if(menu.includes("escalate_exception"))return send("escalate_exception",{code:"INSUFFICIENT_EVIDENCE"});
   expect(q.model).toBe("gpt-6.2-sol");const f=JSON.parse(q.input.filter((v:{role?:string;content?:string})=>v.role==="user"&&v.content?.startsWith('{"task"')).at(-1).content),e=f.events[0];
   const choose=(name:string,args:Record<string,unknown>={})=>{expect(menu).toContain("request_"+name);return send("request_"+name,{caseEventId:e.id,caseSourceVersion:e.version,...args});};
   if(!actions.length)return choose("read_request");
   if(menu.includes("request_inspect_original_attachment")){const next=f.facts.originalInspections.find((a:{code:string;sha256:string})=>a.code==="UNINSPECTED"&&digests.includes(a.sha256));if(next)return choose("inspect_original_attachment",{attachmentId:next.id,sha256:next.sha256});}
   if(menu.includes("request_record_case_disposition")&&!actions.includes("request_record_case_disposition"))return choose("record_case_disposition",{disposition:"DEMAND",sourceQuote:ogsBody.split("\n")[0]});
   return send("wait_for_case_event",{dependencyId:"HOLD",wakeOn:"SAFETY_REVIEW"});
  }
  unexpected.push(u.origin+u.pathname);throw Error("No external calls from OGS fixture");
 });
 try{await runWithTenant({organizationId:org,source:"test"},async()=>{
  const owner=await db.user.create({data:{email:"owner@"+nonce+".test",name:"Fixture owner",passwordHash:"unused",role:"OWNER",isActive:true}});
  await db.contact.create({data:{email:buyer,kind:"CUSTOMER"}});await db.sourcingPolicy.create({data:{organizationId:org,commercialWorkflow:"OWNER_APPROVAL",outreachEnabled:false}});await db.appSetting.create({data:{key:"commercial.limits",value:JSON.stringify({monthlyAiBudgetAed:500,webSearchEnabled:false})}});
  for(const [role,address,token] of [["SALES",sales,"ogs-sales"],["PROCUREMENT",proc,"ogs-proc"]] as const)await saveMailboxConnection({role,provider:"GMAIL",address,status:"CONNECTED",config:{accountEmail:address,googleSubject:role+nonce,grantedScopes:["https://www.googleapis.com/auth/gmail.readonly"]},secrets:{ACCESS_TOKEN:token,EXPIRES_AT:String(now+3600000)}});
  const actor={id:owner.id,organizationId:org,role:"OWNER"},preview=await nativeReadingPreview(actor);expect(preview?.status).toBe("AUTHORIZE");expect(await provisionNativeReading(actor,preview!.stamp,true)).toBe("READY");
  expect(await syncEmailIntake({trigger:"poll"})).toMatchObject({processed:1,failed:0});expect((await runNextJob("ogs-packet-ingress",{organizationId:org,types:["INGEST_MESSAGE"]})).outcome).toBe("completed");
  const m=await db.message.findFirstOrThrow({where:{externalMessageId:mid},include:{attachments:true}});expect(m.enquiryId).toBeTruthy();expect(m.attachments.map(a=>a.sha256).sort()).toEqual([...digests].sort());expect((await db.enquiry.findUniqueOrThrow({where:{id:m.enquiryId!}})).publicRef).toMatch(/^CASE-/);
  expect((await runNextJob("ogs-packet-native",{organizationId:org,types:["EXTRACT_ENQUIRY"]})).outcome).toBe("completed");
  const memory=JSON.parse((await db.appSetting.findUniqueOrThrow({where:{organizationId_key:{organizationId:org,key:"procurement.case.v2:"+m.enquiryId}}})).value);
  expect(actions).toContain("request_read_request");expect(actions).toContain("request_inspect_original_attachment");
  expect(memory.history.some((h:{code:string;ok:boolean})=>h.ok===false&&h.code.startsWith("ORIGINAL_"))).toBe(true);expect(memory.history.some((h:{code:string;ok:boolean})=>h.code==="TRIAGE_DEMAND"&&h.ok)).toBe(false);
  expect(await db.enquiryItem.count()).toBe(0);expect(await db.approval.count()).toBe(0);expect(await db.supplierThread.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(unexpected).toEqual([]);
 });}finally{fetch.mockRestore();vi.unstubAllEnvs();}
},120000);