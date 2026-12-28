import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { ingestInboundMessage, processInboundMessage } from "../src/lib/workflow/enquiry";
import { processJob } from "../src/lib/workflow/process";
import { analyzeDocument } from "../src/lib/intake/documentIntelligence";
import { readDemandTable } from "../src/lib/intake/procurementTable";
import { updateEnquiryItemValues } from "../src/lib/workflow/itemEdit";
import { checkInventoryForItem } from "../src/lib/inventory/check";
import { importInventory } from "../src/lib/inventory/import";
import { ensureSourcingApproval, decideApproval } from "../src/lib/workflow/approvals";
import { computeLandedCost } from "../src/lib/costing/landed";

async function makeProduct(input: {
  sku: string;
  name: string;
  quantity: number;
  size: string;
  material: string;
  category: string;
}) {
  const product = await db.product.create({
    data: {
      sku: input.sku,
      name: input.name,
      category: input.category,
      size: input.size,
      material: input.material,
      unit: "pcs",
    },
  });
  const location = await db.inventoryLocation.upsert({
    where: { organizationId_code: { organizationId: "org_mfbmt", code: "TEST-MAIN" } },
    update: {},
    create: { code: "TEST-MAIN", name: "Test warehouse" },
  });
  await db.inventoryStock.create({
    data: { productId: product.id, locationId: location.id, quantityOnHand: input.quantity },
  });
  return product;
}

async function makeEnquiryItem(input: { quantity: number; prefix: string }) {
  const enquiry = await db.enquiry.create({
    data: {
      publicRef: `TEST-${input.prefix}-${randomUUID().slice(0, 8)}`,
      channel: "MANUAL",
      rawText: "test",
      status: "READY",
    },
  });
  return db.enquiryItem.create({
    data: {
      enquiryId: enquiry.id,
      description: "SS316 elbow 1 inch",
      category: "Pipe Fittings",
      size: "1 inch",
      material: "SS316",
      unit: "pcs",
      quantity: input.quantity,
      missingFields: "[]",
    },
  });
}

beforeEach(async () => {
  await db.supplierOffer.deleteMany();
  await db.approval.deleteMany();
  await db.enquiryItem.deleteMany();
  await db.enquiry.deleteMany();
  await db.inventoryMovement.deleteMany();
  await db.inventoryStock.deleteMany();
  await db.product.deleteMany();
  await db.supplierProduct.deleteMany();
  await db.excludedContact.deleteMany();
  await db.message.deleteMany();
  await db.conversation.deleteMany();
  await db.contact.deleteMany();
  await db.notification.deleteMany();
  await db.auditLog.deleteMany();
  await db.backgroundJob.deleteMany();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("inbound message de-duplication", () => {
  it("processes a repeated webhook delivery only once", async () => {
    const externalMessageId = `wa-dup-${randomUUID()}`;
    const first = await ingestInboundMessage({
      channel: "WHATSAPP",
      externalMessageId,
      from: "+971500000201",
      body: "Please quote 5 hammers",
    });
    const second = await ingestInboundMessage({
      channel: "WHATSAPP",
      externalMessageId,
      from: "+971500000201",
      body: "Please quote 5 hammers",
    });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.messageId).toBe(first.messageId);
    expect(await db.message.count({ where: { externalMessageId } })).toBe(1);
  });

  it("assigns distinct native case references to simultaneous signed availability requests and preserves them on retry", async () => {
    const {POST}=await import("../src/app/api/webhooks/whatsapp/route");
    const {hmacSignature}=await import("../src/lib/crypto");
    const {saveIntegration}=await import("../src/lib/integrations/store");
    const {authorizedNativeWhatsAppFixture,recordingNativeWaPlanner}=await import("./fixtures/nativeWaRecording");
    const number="100000000000904",org="org_mfbmt";
    await saveIntegration({key:"WHATSAPP",status:"CONNECTED",secrets:{ACCESS_TOKEN:"fixture-token",WABA_ID:"fixture-waba",PHONE_NUMBER_ID:number}});
    await authorizedNativeWhatsAppFixture(org,number);
    const fixtures=["M10 hex nuts","M12 flat washers","M8 threaded rods","M10 drop-in anchors"].map(product=>({id:"wa-availability-"+randomUUID(),body:"Do you have "+product+" in stock?"}));
    const now=String(Math.floor(Date.now()/1000));
    const delivery=(f:typeof fixtures[number])=>{
      const body=JSON.stringify({object:"whatsapp_business_account",entry:[{id:"fixture-waba",changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:number},messages:[{id:f.id,from:"971500000301",timestamp:now,type:"text",text:{body:f.body}}]}}]}]});
      return POST(new Request("http://127.0.0.1/api/webhooks/whatsapp",{method:"POST",body,headers:{"content-type":"application/json","x-hub-signature-256":hmacSignature("test-app-secret",body)}}));
    };
    // A slow real INSERT forces the read-before-create overlap that previously
    // produced four ambiguous contacts on faster CI workers. Only a disposable
    // recording database may install this synthetic timing trigger.
    const fixtureUrl=new URL(process.env.DATABASE_URL!);
    expect(fixtureUrl.hostname).toBe("127.0.0.1");
    expect(fixtureUrl.pathname).toMatch(/^\/argus_vt_[0-9a-f]{12}_test_[0-9a-f]{16}$/);
    expect(process.env.ARGUS_TRANSPORT).toBe("recording");
    expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");
    await db.$executeRaw`CREATE FUNCTION fixture_slow_new_contact() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."organizationId" = 'org_mfbmt' AND NEW.phone = '+971500000301' THEN PERFORM pg_sleep(0.8); END IF; RETURN NEW; END $$`;
    await db.$executeRaw`CREATE TRIGGER fixture_slow_new_contact BEFORE INSERT ON "Contact" FOR EACH ROW EXECUTE FUNCTION fixture_slow_new_contact()`;
    try{
      const delivered=await Promise.all(fixtures.map(delivery));expect(delivered.every(r=>r.status===200)).toBe(true);
      const raw=await Promise.all(fixtures.map(f=>db.message.findFirstOrThrow({where:{externalMessageId:f.id}})));
      const results=await Promise.all(raw.map(({id})=>processInboundMessage(id)));
      expect(await db.contact.count({where:{phone:"+971500000301"}})).toBe(1);
      expect(new Set(raw.map(m=>m.conversationId)).size).toBe(1);
      expect(results.map(({outcome})=>outcome)).toEqual(fixtures.map(()=>"neutral_case_created"));
      const planner=recordingNativeWaPlanner(new Map(fixtures.map(f=>[f.body,{body:f.body,disposition:"INSUFFICIENT" as const}])));
      try{await planner.run(org,fixtures.length);}finally{planner.restore();}
      const replay=await delivery(fixtures[0]);expect(await replay.json()).toMatchObject({processed:[{outcome:"duplicate"}]});
      expect(await processInboundMessage(raw[0].id)).toEqual({outcome:"enquiry_exists",enquiryId:results[0].enquiryId});
      const enquiries=await db.enquiry.findMany({select:{id:true,publicRef:true,status:true,requiresReview:true}});
      expect(enquiries).toHaveLength(fixtures.length);
      for(const e of enquiries){expect(e.publicRef).toMatch(/^CASE-\d{4}-\d+$/);expect(e).toMatchObject({status:"NEEDS_REVIEW",requiresReview:true});}
      expect(new Set(enquiries.map(({publicRef})=>publicRef)).size).toBe(fixtures.length);
      expect(planner.trace.filter(x=>x.tool==="request_record_case_disposition")).toHaveLength(fixtures.length);
      expect(await db.enquiryItem.count()).toBe(0);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
    }finally{
      await db.$executeRaw`DROP TRIGGER IF EXISTS fixture_slow_new_contact ON "Contact"`;
      await db.$executeRaw`DROP FUNCTION IF EXISTS fixture_slow_new_contact()`;
      await db.appSetting.deleteMany({where:{organizationId:org,key:"procurement.agent.v1"}});
    }
  });

  it("keeps concurrent inbound contact identities tenant-local and still holds ambiguous or unauthenticated sources",async()=>{
    const {POST}=await import("../src/app/api/webhooks/whatsapp/route");
    const {hmacSignature}=await import("../src/lib/crypto");
    const {saveIntegration}=await import("../src/lib/integrations/store");
    const {authorizedNativeWhatsAppFixture}=await import("./fixtures/nativeWaRecording");
    const {runWithTenant}=await import("../src/lib/tenant");
    const orgs=[{id:"org_mfbmt",number:"100000000000915"},{id:"org_ogs",number:"100000000000916"}];
    const same="971500000391",different="971500000392",ambiguous="971500000393",unsigned="971500000394";
    const scoped=<T>(org:string,run:()=>Promise<T>)=>runWithTenant({organizationId:org,source:"test"},run);
    try{
      for(const {id,number} of orgs)await scoped(id,async()=>{
        await saveIntegration({key:"WHATSAPP",status:"CONNECTED",secrets:{ACCESS_TOKEN:"fixture-token",WABA_ID:"fixture-waba",PHONE_NUMBER_ID:number}});
        await authorizedNativeWhatsAppFixture(id,number);
      });
      const duplicates=await scoped(orgs[0].id,()=>Promise.all([1,2].map(()=>db.contact.create({data:{phone:"+"+ambiguous,kind:"UNKNOWN"}}))));
      const legacy=await scoped(orgs[0].id,()=>db.conversation.create({data:{channel:"WHATSAPP",externalId:"",contactId:duplicates[0].id}}));
      const send=async (org:{id:string;number:string},sender:string)=>{
        const id="wa-identity-"+randomUUID(),body=JSON.stringify({object:"whatsapp_business_account",entry:[{id:"fixture-waba",changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:org.number},messages:[{id,from:sender,timestamp:String(Math.floor(Date.now()/1000)),type:"text",text:{body:"Do you have washers in stock?"}}]}}]}]});
        expect((await POST(new Request("http://127.0.0.1/api/webhooks/whatsapp",{method:"POST",body,headers:{"content-type":"application/json","x-hub-signature-256":hmacSignature("test-app-secret",body)}}))).status).toBe(200);
        return scoped(org.id,async()=>{const raw=await db.message.findFirstOrThrow({where:{externalMessageId:id},include:{conversation:true}});return {raw,result:await processInboundMessage(raw.id)};});
      };
      const [a,b,c,d]=await Promise.all([send(orgs[0],same),send(orgs[1],same),send(orgs[0],different),send(orgs[0],ambiguous)]);
      expect([a.result.outcome,b.result.outcome,c.result.outcome]).toEqual(["neutral_case_created","neutral_case_created","neutral_case_created"]);
      expect(new Set([a.raw.conversation.contactId,b.raw.conversation.contactId,c.raw.conversation.contactId]).size).toBe(3);
      expect(a.raw.organizationId).toBe(orgs[0].id);expect(b.raw.organizationId).toBe(orgs[1].id);
      expect([a,b,c,d].map(x=>x.raw.conversation.externalId)).toEqual(["+"+same,"+"+same,"+"+different,"+"+ambiguous]);
      expect([a,b,c,d].every(x=>x.raw.conversationId!==legacy.id)).toBe(true);
      expect(d.result.outcome).toBe("agent_source_held");
      await scoped(orgs[0].id,async()=>{
        expect((await db.contact.findMany({where:{phone:"+"+same}})).map(x=>x.id)).toEqual([a.raw.conversation.contactId]);
        expect((await db.contact.findMany({where:{phone:"+"+different}})).map(x=>x.id)).toEqual([c.raw.conversation.contactId]);
        expect((await db.contact.findMany({where:{phone:"+"+ambiguous},orderBy:{id:"asc"}})).map(x=>x.id)).toEqual(duplicates.map(x=>x.id).sort());
        expect(await db.conversation.findUniqueOrThrow({where:{id:legacy.id}})).toEqual(legacy);
        const u=await ingestInboundMessage({channel:"WHATSAPP",externalMessageId:"wa-unsigned-"+randomUUID(),from:"+"+unsigned,toPhoneNumberId:orgs[0].number,body:"Please quote washers"});
        expect(await processInboundMessage(u.messageId)).toEqual({outcome:"agent_source_held"});
        expect(await db.enquiry.count()).toBe(2);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
      });
      await scoped(orgs[1].id,async()=>{
        expect((await db.contact.findMany({where:{phone:"+"+same}})).map(x=>x.id)).toEqual([b.raw.conversation.contactId]);
        expect(await db.contact.count({where:{phone:"+"+different}})).toBe(0);
        expect(await db.enquiry.count()).toBe(1);expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
      });
    }finally{for(const {id} of orgs)await scoped(id,()=>db.appSetting.deleteMany({where:{organizationId:id,key:"procurement.agent.v1"}}));}
  });
  it("retains explicit provider email threads and uses nonempty canonical sender fallbacks",async()=>{
    const incoming=async(from:string,conversationExternalId?:string)=>{
      const r=await ingestInboundMessage({channel:"EMAIL",externalMessageId:randomUUID(),from,body:"Please quote washers",conversationExternalId});
      return db.message.findUniqueOrThrow({where:{id:r.messageId},include:{conversation:true}});
    };
    const explicit=await incoming("First@buyer-fixture.test","Provider-Thread-Id-123");
    const reply=await incoming("Second@buyer-fixture.test","Provider-Thread-Id-123");
    expect(explicit.conversation.externalId).toBe("Provider-Thread-Id-123");expect(reply.conversationId).toBe(explicit.conversationId);
    const first=await incoming("FIRST@buyer-fixture.test"," ");const again=await incoming("first@buyer-fixture.test");
    expect(first.conversation.externalId).toBe("first@buyer-fixture.test");expect(again.conversationId).toBe(first.conversationId);expect(first.conversationId).not.toBe(explicit.conversationId);
    const second=await incoming("second@buyer-fixture.test");expect(second.conversation.externalId).toBe("second@buyer-fixture.test");expect(second.conversationId).not.toBe(first.conversationId);
    expect(await db.contact.count({where:{email:"first@buyer-fixture.test"}})).toBe(1);
    const count=await db.contact.count();await expect(incoming(" ")).rejects.toThrow("Inbound conversation identity is missing");expect(await db.contact.count()).toBe(count);
  });
  it("does not store the body of a family message or create an enquiry", async () => {
    const identifier = `+9715000002${String(Math.floor(Math.random() * 90) + 10)}`;
    await db.excludedContact.create({
      data: { identifier, category: "FAMILY", label: "Test family" },
    });

    const result = await ingestInboundMessage({
      channel: "WHATSAPP",
      externalMessageId: `wa-family-${randomUUID()}`,
      from: identifier,
      body: "Happy birthday, see you at dinner",
    });

    expect(result.ignored).toBe(true);
    const message = await db.message.findUnique({ where: { id: result.messageId } });
    expect(message?.body).toBeNull();
    expect(message?.bodyRetained).toBe(false);
    expect(message?.enquiryId).toBeNull();
    expect(message?.processingStatus).toBe("IGNORED");
  });
});

it("retains prior-classified CSV source-row evidence through database retrieval and an owner subtype correction", async () => {
  const description = "NUT PART NO: NT33108 SIZE 8MM";
  const ingested = await ingestInboundMessage({
    channel: "EMAIL",
    externalMessageId: `evidence-${randomUUID()}`,
    from: "buyer@example.test",
    subject: "Request for quotation",
    body: "Please quote the attached fasteners.",
    attachments: [{ filename: "fasteners.csv", buffer: Buffer.from(`DESCRIPTION,QTY,UOM\n${description},2500,PCS\n`) }],
  });
  const {seedPreCutoverClassifiedEnquiryForRegression} = await import("./fixtures/preCutoverClassifiedEnquiry");
  const enquiryId = await seedPreCutoverClassifiedEnquiryForRegression("org_mfbmt", ingested.messageId, "previously-classified");
  expect(enquiryId).toBeTruthy();
  const stored=await db.attachment.findFirstOrThrow({where:{enquiryId}});
  const analyzed=await analyzeDocument(Buffer.from("DESCRIPTION,QTY,UOM\n"+description+",2500,PCS\n"),stored.filename);
  const proof=readDemandTable(analyzed.tables![0],true).rows[0];
  expect(proof).toMatchObject({description,quantity:2500,unit:"pcs"});
  const evidence=JSON.stringify({sourceEvidence:{originalDescription:description,rowRef:stored.filename+" row "+proof.rowNumber,productType:{ambiguous:true,reviewRequired:true}}});
  // This represents a previously persisted historical line, not a new engine write.
  const item=await db.enquiryItem.create({data:{enquiryId,description,quantity:proof.quantity,unit:proof.unit,fastenerType:null,reviewStatus:"NEEDS_CLARIFICATION",extractedJson:evidence}});
  const job=await db.backgroundJob.findFirstOrThrow({where:{idempotencyKey:"extract:"+enquiryId}});
  expect(await processJob(job.id,"historical-csv")).toMatchObject({parked:true});
  expect(await db.enquiryItem.findUniqueOrThrow({where:{id:item.id}})).toEqual(item);
  await updateEnquiryItemValues({ itemId: item.id, values: { fastenerSpec: { type: "HEX_NUT" } }, confirm: true });
  const updated = await db.enquiryItem.findUniqueOrThrow({ where: { id: item.id } });
  expect(updated.fastenerType).toBe("HEX_NUT");
  expect(updated.extractedJson).toBe(item.extractedJson);
});

describe("inventory availability", () => {
  it("fulfils a request entirely from stock when enough is available", async () => {
    const sku = `STK-EXACT-${randomUUID().slice(0, 6)}`;
    await makeProduct({
      sku,
      name: "Stainless Steel Elbow 90 degree 1 inch SS316",
      quantity: 12,
      size: "1 inch",
      material: "SS316",
      category: "Pipe Fittings",
    });
    const item = await makeEnquiryItem({ quantity: 10, prefix: "exact" });
    const outcome = await checkInventoryForItem(item.id);
    expect(outcome.status).toBe("AVAILABLE");
    expect(outcome.fromStock).toBe(10);
    expect(outcome.toSource).toBe(0);
  });

  it("sources only the missing quantity when stock is partial", async () => {
    const sku = `STK-PART-${randomUUID().slice(0, 6)}`;
    await makeProduct({
      sku,
      name: "Stainless Steel Elbow 1 inch SS316 (partial)",
      quantity: 6,
      size: "1 inch",
      material: "SS316",
      category: "Pipe Fittings",
    });
    const item = await makeEnquiryItem({ quantity: 10, prefix: "partial" });
    const outcome = await checkInventoryForItem(item.id);
    expect(outcome.status).toBe("PARTIAL");
    expect(outcome.fromStock).toBe(6);
    expect(outcome.toSource).toBe(4);
  });

  it("sources everything when the matching product has zero stock", async () => {
    const sku = `STK-ZERO-${randomUUID().slice(0, 6)}`;
    await makeProduct({
      sku,
      name: "Stainless Steel Elbow 1 inch SS316 (empty)",
      quantity: 0,
      size: "1 inch",
      material: "SS316",
      category: "Pipe Fittings",
    });
    const item = await makeEnquiryItem({ quantity: 10, prefix: "zero" });
    const outcome = await checkInventoryForItem(item.id);
    expect(outcome.status).toBe("NONE");
    expect(outcome.fromStock).toBe(0);
    expect(outcome.toSource).toBe(10);
  });

  it("does not use a similar product with a different material", async () => {
    const sku = `STK-MAT-${randomUUID().slice(0, 6)}`;
    await makeProduct({
      sku,
      name: "Stainless Steel Elbow 1 inch SS304",
      quantity: 50,
      size: "1 inch",
      material: "SS304",
      category: "Pipe Fittings",
    });
    const item = await makeEnquiryItem({ quantity: 10, prefix: "mat" });
    const outcome = await checkInventoryForItem(item.id);
    expect(outcome.status).toBe("NONE");
    expect(outcome.note).toMatch(/does not match the requested specification/i);
  });

  it("proceeds to inventory check when only an advisory industrial field is missing", async () => {
    const item = await makeEnquiryItem({ quantity: 5, prefix: "clarify" });
    await db.enquiryItem.update({
      where: { id: item.id },
      data: { missingFields: JSON.stringify(["Size"]), clarificationQuestion: "Which valve type is required?" },
    });
    const outcome = await checkInventoryForItem(item.id);
    expect(outcome.status).toBe("NOT_CONFIGURED");
    expect(outcome.fromStock).toBe(0);
    expect(outcome.toSource).toBe(5);
  });
});

describe("inventory import", () => {
  it("imports valid rows and reports invalid ones without stopping", async () => {
    const user =
      (await db.user.findFirst({ where: { email: "import-test@mfbmt.local" } })) ??
      (await db.user.create({ data: { email: "import-test@mfbmt.local", name: "Import Test", passwordHash: "x", role: "OWNER" } }));
    const sku = `IMP-${randomUUID().slice(0, 6)}`;
    const report = await importInventory({
      rows: [
        ["Product A", "12", sku, "Pipe Fittings"],
        ["Product B", "not-a-number", `${sku}-B`, "Valves"],
        ["", "4", `${sku}-C`, "Valves"],
      ],
      mapping: { name: 0, quantity: 1, sku: 2, category: 3 },
      defaultLocationCode: "IMPORT-LOC",
      defaultLocationName: "Import test",
      userId: user.id,
    });

    expect(report.created).toBe(1);
    expect(report.errors.length).toBe(2);
    const product = await db.product.findFirst({ where: { sku } });
    expect(product).not.toBeNull();
    const stock = await db.inventoryStock.findFirst({ where: { productId: product!.id } });
    expect(stock?.quantityOnHand).toBe(12);
  });
});

describe("approval transitions", () => {
  it("records an owner decision once and unlocks the approved supplier", async () => {
    const item = await makeEnquiryItem({ quantity: 5, prefix: "approval" });
    await db.enquiryItem.update({
      where: { id: item.id },
      data: { quantityToSource: 5, quantityFromStock: 0 },
    });
    const offer = await db.supplierOffer.create({
      data: {
        enquiryItemId: item.id,
        supplierName: "Approval Test Supplier",
        productTitle: "SS316 elbow 1 inch",
        matchStatus: "EXACT",
        unitPrice: 12,
        currency: "AED",
        shippingCost: 20,
        status: "PRICE_CONFIRMED",
        verificationStatus: "VERIFIED",
        isEligible: true,
        landedCostJson: JSON.stringify({
          landed: computeLandedCost({
            unitPrice: 12,
            currency: "AED",
            quantity: 5,
            moq: null,
            shippingCost: 20,
            otherCharges: 0,
            taxes: 0,
            fxRate: null,
            targetCurrency: "AED",
            taxEnabled: false,
          }),
          evaluation: { rank: 1, eligible: true, blockers: [], reasons: ["Specification matches"] },
        }),
      },
    });

    const user =
      (await db.user.findFirst({ where: { email: "approver@mfbmt.local" } })) ??
      (await db.user.create({ data: { email: "approver@mfbmt.local", name: "Approver", passwordHash: "x", role: "OWNER" } }));

    const approvalId = await ensureSourcingApproval(item.id);
    expect(approvalId).toBeTruthy();

    const result = await decideApproval({
      approvalId: approvalId!,
      decision: "APPROVED",
      userId: user.id,
      actorLabel: user.name,
      selectedOfferId: offer.id,
    });
    expect(result.ok).toBe(true);

    const updated = await db.enquiryItem.findUnique({ where: { id: item.id } });
    expect(updated?.approvedOfferId).toBe(offer.id);
    expect(updated?.sourcingStatus).toBe("APPROVED");

    const second = await decideApproval({
      approvalId: approvalId!,
      decision: "REJECTED",
      userId: user.id,
      actorLabel: user.name,
    });
    expect(second.ok).toBe(false);
  });

  it("requires a reason to approve an ineligible offer", async () => {
    const item = await makeEnquiryItem({ quantity: 5, prefix: "override" });
    const offer = await db.supplierOffer.create({
      data: {
        enquiryItemId: item.id,
        supplierName: "Ineligible Supplier",
        productTitle: "SS304 elbow",
        matchStatus: "NO_MATCH",
        unitPrice: 9,
        currency: "AED",
        status: "VERIFIED",
        isEligible: false,
        landedCostJson: "{}",
      },
    });
    const user =
      (await db.user.findFirst({ where: { email: "approver@mfbmt.local" } })) ??
      (await db.user.create({ data: { email: "approver@mfbmt.local", name: "Approver", passwordHash: "x", role: "OWNER" } }));
    const approvalId = await ensureSourcingApproval(item.id);
    const blocked = await decideApproval({
      approvalId: approvalId!,
      decision: "APPROVED",
      userId: user.id,
      actorLabel: user.name,
      selectedOfferId: offer.id,
    });
    expect(blocked.ok).toBe(false);

    const allowed = await decideApproval({
      approvalId: approvalId!,
      decision: "APPROVED",
      userId: user.id,
      actorLabel: user.name,
      selectedOfferId: offer.id,
      reason: "Owner knows this supplier supplies an equivalent product",
    });
    expect(allowed.ok).toBe(true);
  });
});
