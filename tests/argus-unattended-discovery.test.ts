import {setPublicPageFetcherForTests} from "../src/lib/sourcing/pages";
import {linkedPublicCatalogues} from "../src/lib/procurement/hostedLeadBridge";
import {createHash} from "node:crypto";
import {freezeOutreachPlan} from "../src/lib/unattended/planning";
import { enqueueJob } from "../src/lib/workflow/jobs";
import { runNextJob } from "../src/lib/workflow/process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db, rawDb } from "../src/lib/db";
import { runWithTenant } from "../src/lib/tenant";
import { setSourcingClock } from "../src/lib/unattended/clock";
import { saveSourcingPolicy } from "../src/lib/unattended/policy";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";
import { buildPlanPayload } from "../src/lib/unattended/planning";

import { webSearchAdapter } from "../src/lib/sourcing/adapters/web";
import type { AdapterResult } from "../src/lib/sourcing/types";

const RUN = randomUUID().slice(0, 8);
const createdOrgIds: string[] = [];

const FIXED_CLOCK = new Date("2026-12-14T09:00:00.000Z");
const ITEM_DESCRIPTION = "Gate valve DN25 SS316 API 600";
const ITEM_SPECS = { material: "SS316", size: "DN25", standard: "API 600" };

function searchResult(overrides: Partial<AdapterResult> = {}): AdapterResult {
  return {
    adapter: "PUBLIC_WEB",
    label: "Public web search",
    status: "OK",
    queries: [{ query: `${ITEM_DESCRIPTION} supplier SS316 DN25`, status: "OK", resultCount: 0 }],
    candidates: [],
    note: undefined,
    ...overrides,
  } as AdapterResult;
}

function firstParty(sourceUrl:string,text:string,email:string|null,checkedAt=FIXED_CLOCK) {
  const contactUrl=new URL("/contact",sourceUrl).href;
  return {
    firstPartyListing:{sourceUrl,text,observedAt:checkedAt.toISOString()},
    publicContacts:{emails:email?[email]:[],sourceUrl,contactCheckStatus:"CHECKED",retrievedAt:checkedAt.toISOString(),provenance:"PUBLIC_PAGE_ENRICHMENT",
      emailSourceUrls:email?{[email]:contactUrl}:{},contactLinks:email?[contactUrl]:[]},
    contactProvenance:email?[{sourceUrl:contactUrl,status:"PUBLIC_PAGE",emails:[email],retrievedAt:checkedAt.toISOString()}]:[],
  };
}

async function makeTenant(label: string) {
  const id = `org_disc_${RUN}_${label}`;
  await rawDb.organization.create({
    data: {
      id,
      slug: `disc-${RUN}-${label}`,
      name: `Discovery Test ${label}`,
      country: "AE",
      timezone: "Asia/Dubai",
      defaultCurrency: "AED",
      procurementProfile: "GENERAL",
      status: "ACTIVE",
    },
  });
  createdOrgIds.push(id);
  return id;
}

async function seedPolicy(escalationJson: Record<string, unknown>) {
  return saveSourcingPolicy(
    {
      outreachEnabled: true,
      followUpEnabled: false,
      negotiationEnabled: false,
      customerQuotingEnabled: false,
      purchasingEnabled: false,
      resaleMode: false,
      maxItemsPerEnquiry: 10,
      maxNegotiationRounds: 0,
      maxOrderValueAed: null,
      maxEnquiryExposureAed: null,
      maxOrdersPerSupplier: 5,
      allowSplitFulfilment: true,
      allowSurplusPurchases: false,
      planningDeadlineHours: 4,
      quoteValidityDays: 30,
      markupPct: 20,
      marginFloorPct: 0,
      escalationJson: JSON.stringify(escalationJson),
      paused: false,
    },
    { label: "Discovery Test" },
  );
}

async function seedEnquiry(description = ITEM_DESCRIPTION) {
  const enquiry = await db.enquiry.create({
    data: {
      publicRef: `ENQ-DISC-${RUN}-${randomUUID().slice(0, 4)}`,
      channel: "MANUAL",
      rawText: description,
      customerName: "Discovery Test Buyer",
      currency: "AED",
      status: "SOURCING",
      deliveryLocation: "Dubai, UAE",
    },
  });
  const item = await db.enquiryItem.create({
    data: {
      enquiryId: enquiry.id,
      lineNo: 1,
      description,
      category: "Valves",
      material: "SS316",
      size: "DN25",
      standard: "API 600",
      quantity: 10,
      unit: "pcs",
      quantityToSource: 10,
      missingFields: "[]",
      reviewStatus: "CONFIRMED",
      inventoryStatus: "NONE",
      inventoryCheckedAt: new Date(),
      stockIsStale: false,
      quantityFromStock: 0,
      stockMatchStatus: "NO_MATCH",
    },
  });
  return { enquiry, item };
}

const searchSpy = vi.spyOn(webSearchAdapter, "search");
const availableSpy = vi.spyOn(webSearchAdapter, "available");

beforeEach(() => {
  searchSpy.mockReset();
  availableSpy.mockReset();
  availableSpy.mockReturnValue(true);
  setSourcingClock(FIXED_CLOCK);
});

afterEach(async () => {
  searchSpy.mockReset();
  availableSpy.mockReset();
  for (const id of createdOrgIds.splice(0)) {
    await rawDb.organization.deleteMany({ where: { id } }).catch(() => undefined);
  }
});

describe("Argus unattended fresh supplier discovery", () => {
 it("native evidence research obeys actual public scope and never invokes the obsolete advisory model",async()=>{
  const org=await makeTenant("native-public-scope"),legacy=vi.spyOn(await import("../src/lib/unattended/sourcingGovernor"),"planGovernorRecovery").mockResolvedValue({status:"MODEL_DECLINED"});
  try{await runWithTenant({organizationId:org,source:"test"},async()=>{
   await seedPolicy({allowFreshSearch:true,competitionTarget:3,maxSearchQueries:2});
   const a=await seedEnquiry();searchSpy.mockResolvedValue(searchResult());
   await discoverEnquiryLines(a.enquiry.id,{lineIds:[a.item.id],nativeResearch:{allowPublic:false}});
   expect(searchSpy).not.toHaveBeenCalled();expect(legacy).not.toHaveBeenCalled();
   const b=await seedEnquiry(),tail=await db.enquiryItem.create({data:{enquiryId:b.enquiry.id,lineNo:2,description:"Gate valve DN50 SS316 API 600",category:"Valves",material:"SS316",size:"DN50",standard:"API 600",quantity:10,unit:"pcs",quantityToSource:10,missingFields:"[]",reviewStatus:"CONFIRMED",inventoryStatus:"NONE",inventoryCheckedAt:new Date(),stockIsStale:false,quantityFromStock:0,stockMatchStatus:"NO_MATCH"}});
   const researched=await discoverEnquiryLines(b.enquiry.id,{lineIds:[b.item.id,tail.id],nativeResearch:{allowPublic:true,deadlineAt:0}});
   expect(researched.lines).toHaveLength(1);expect(researched.lines[0].qualified).toEqual([]);expect(researched.unprocessed.map(r=>r.enquiryItemId)).toEqual([tail.id]);expect(await db.sourcingDiscoveryLine.findFirst({where:{enquiryItemId:tail.id},select:{completedAt:true}})).toEqual({completedAt:null});expect(searchSpy).toHaveBeenCalled();expect(searchSpy.mock.calls.length).toBeLessThanOrEqual(2);expect(legacy).not.toHaveBeenCalled();
   expect(await db.sourcingMessage.count({where:{enquiryId:b.enquiry.id}})).toBe(0);
  });}finally{legacy.mockRestore();}
 });
 it("verifies hosted search citations on the supplier's original pages and records only eligible grouped outreach",async()=>{
  const org=await makeTenant("hosted"),origin="https://gulfvalves.test",url=origin+"/gate-valve",bad="https://badvalves.test/gate-valve";setSourcingClock(new Date(Date.now()+1500));availableSpy.mockReturnValue(false);
  const fetches:string[]=[];setPublicPageFetcherForTests(async href=>{fetches.push(href);const u=new URL(href),email=u.hostname==="gulfvalves.test"?"sales@gulfvalves.test":"no-reply@badvalves.test";const text=u.pathname==="/gate-valve"?"We manufacture and supply "+ITEM_DESCRIPTION+". Request a quote.":"Sales: "+email;
   return {ok:true,status:"OK",finalUrl:href,text,html:"<p>"+text+"</p>"+(u.pathname==="/gate-valve"?'<a href="/contact">Contact sales</a>':'<a href="mailto:'+email+'">'+email+'</a>'),links:u.pathname==="/gate-valve"?[u.origin+"/contact"]:[]};});
  try{await runWithTenant({organizationId:org,source:"test"},async()=>{await seedPolicy({allowFreshSearch:true});const {enquiry,item}=await seedEnquiry();const version="c".repeat(64),key="procurement.web.v1:"+"b".repeat(64),digest=createHash("sha256").update(JSON.stringify([enquiry.id,version,item.id])).digest("hex"),usage=await db.aiUsage.create({data:{organizationId:org,enquiryId:enquiry.id,jobType:"procurement.web.responses",model:"fixture",provider:"openai",success:true}});
   await db.appSetting.createMany({data:[{organizationId:org,key:"procurement.web.line.v1:"+digest,value:JSON.stringify({key})},{organizationId:org,key,value:JSON.stringify({status:"OBSERVED",enquiryId:enquiry.id,sourceVersion:version,lineIds:[item.id],usage:usage.id,sources:[url,bad].map(url=>({url,domain:new URL(url).hostname,retrievedAt:new Date().toISOString()}))})}]});
   const links=await linkedPublicCatalogues(db,org,enquiry.id,version,item.id);expect(links).toEqual([url,bad]);expect(await linkedPublicCatalogues(db,org,enquiry.id,"wrong",item.id)).toEqual([]);await discoverEnquiryLines(enquiry.id,{lineIds:[item.id],hostedListings:new Map([[item.id,links]])});
   const plan=await buildPlanPayload(enquiry.id);expect(fetches).toContain(origin+"/contact");expect(plan.suppliers.map(s=>s.supplierEmail)).toEqual(["sales@gulfvalves.test"]);expect(searchSpy).not.toHaveBeenCalled();await expect(freezeOutreachPlan(enquiry.id)).rejects.toThrow();expect(await db.sourcingMessage.count({where:{enquiryId:enquiry.id,kind:"RFQ_INITIAL"}})).toBe(0);expect(await db.supplierOffer.count()).toBe(0);});
  }finally{setPublicPageFetcherForTests(null);}
 });
it("renews exact expired web proof append-only, rejects stale pages and requires proof for a changed email", async () => {
    const orgId = await makeTenant("web-proof-freshness");
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      await seedPolicy({ competitionTarget: 1, maxSearchQueries: 1 });
      const { enquiry } = await seedEnquiry();
      const sourceUrl = "https://recheckvendor.example/valve";
      const email = "sales@recheckvendor.example";
      const replacement = "quotes@recheckvendor.example";
      const result = (observedEmail: string, checkedAt: Date, contradictEmail?: string) => {
        const evidence = firstParty(sourceUrl, ITEM_DESCRIPTION, observedEmail, checkedAt);
        if (contradictEmail) evidence.contactProvenance[0].emails = [contradictEmail];
        return searchResult({ candidates: [{ adapter: "PUBLIC_WEB", sourceUrl,
          supplierName: "Fixture Valves", title: ITEM_DESCRIPTION, snippet: ITEM_DESCRIPTION,
          retrievedAt: new Date(), evidence }] });
      };
      const reads = () => db.sourcingCandidateEvidence.findMany({
        where: { enquiryId: enquiry.id, source: "SEARCH", qualified: true }, orderBy: { createdAt: "asc" },
      });
      searchSpy.mockResolvedValueOnce(result(email, FIXED_CLOCK));
      const original = (await discoverEnquiryLines(enquiry.id)).lines[0].qualified[0];
      expect(original?.supplierEmail).toBe(email);
      expect(await reads()).toHaveLength(1);
      expect((await reads())[0].createdAt).toEqual(FIXED_CLOCK);
      await discoverEnquiryLines(enquiry.id);
      expect(searchSpy).toHaveBeenCalledTimes(1);
      expect(await reads()).toHaveLength(1);

      const later = new Date(FIXED_CLOCK.getTime() + 49 * 60 * 60_000);
      setSourcingClock(later);
      // The provider result itself is recent, but the official page observations are not.
      searchSpy.mockResolvedValueOnce(result(email, FIXED_CLOCK));
      expect((await discoverEnquiryLines(enquiry.id)).lines[0].qualified).toEqual([]);
      expect(await reads()).toHaveLength(1);

      searchSpy.mockResolvedValueOnce(result(email, later));
      expect((await discoverEnquiryLines(enquiry.id)).lines[0].qualified[0]?.supplierEmail).toBe(email);
      expect((await reads()).map((row) => row.createdAt)).toEqual([FIXED_CLOCK, later]);

      // A canonical supplier contact can be updated separately by an authorized operator.
      await db.supplier.update({ where: { id: original.supplierId }, data: { email: replacement } });
      searchSpy.mockResolvedValueOnce(result(replacement, later, email));
      expect((await discoverEnquiryLines(enquiry.id)).lines[0].qualified).toEqual([]);
      expect(await reads()).toHaveLength(2);
      const conflictingAddr=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:enquiry.id}});
      expect(JSON.parse(conflictingAddr.resultJson).ordinaryNoContact).toBeNull();
      searchSpy.mockResolvedValueOnce(result(replacement, later));
      expect((await discoverEnquiryLines(enquiry.id)).lines[0].qualified[0]?.supplierEmail).toBe(replacement);
      const records = await reads();
      expect(records).toHaveLength(3);
      expect(new Set(records.map((record) => record.id)).size).toBe(3);
      expect(records.map((row) => JSON.parse(row.evidenceJson).contactProvenance.verifiedEmail).sort())
        .toEqual([replacement, email, email].sort());
      expect(await db.outboundMessage.count({ where: { relatedId: enquiry.id } })).toBe(0);
    });
  }, 120_000);

  it("avoids an external query when sufficient eligible supplier coverage exists", async () => {
    const orgId = await makeTenant("covered");
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      await seedPolicy({ competitionTarget: 2, maxContactsPerLine: 5, maxSearchQueries: 1, allowFreshSearch: true });
      const suppliers = [
        { name: "Covered Valves One", email: "covered-one@valves.example" },
        { name: "Covered Valves Two", email: "covered-two@valves.example" },
      ];
      for (const supplier of suppliers) {
        const row = await db.supplier.create({
          data: { name: supplier.name, email: supplier.email, status: "ACTIVE", identityStatus: "VERIFIED" },
        });
        await db.supplierProduct.create({
          data: {
            supplierId: row.id,
            title: ITEM_DESCRIPTION,
            description: "Stainless steel gate valve with flanged ends",
            specs: JSON.stringify(ITEM_SPECS),
            unitPrice: 123,
            currency: "AED",
          },
        });
      }
      const { enquiry } = await seedEnquiry();
      const summary = await discoverEnquiryLines(enquiry.id);
      expect(summary.lines.filter(x=>x.qualified.length>0)).toHaveLength(1);
      expect(searchSpy).not.toHaveBeenCalled();
      const evidence = await rawDb.sourcingCandidateEvidence.findMany({ where: { enquiryId: enquiry.id } });
      expect(evidence.some((row) => row.source === "SEARCH")).toBe(false);
      expect(evidence.filter((row) => row.source === "INTERNAL_CATALOG" && row.qualified)).toHaveLength(2);
    });
  }, 120_000);

  it("finds a spelled-out flange result via partial fallback and rejects wrong flange types", async () => {
    const orgId = await makeTenant("flange");
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      await seedPolicy({ country: "AE", maxSearchQueries: 2 });
      const { enquiry, item } = await seedEnquiry("BLD FLG, CL 150, RF, ASME B16.5/SAMSS-011, A350-GR.LF2 CL1");
      await db.enquiryItem.update({ where: { id: item.id }, data: { category: "Flanges", size: "3", material: "A350", grade: "A350-GR.LF2CL1", standard: "ASME B16.5", pressureRating: "CLASS150" } });
      const candidate = (name: string, family: string) => ({
        adapter: "PUBLIC_WEB",
        sourceUrl: "https://" + name + ".example/flanges",
        supplierName: name,
        title: "3 inch " + family + ", ASTM A350 LF2 Class 1, Class 150, raised face, ASME B16.5",
        evidence: {
          provider: "serper",
          specifications: { grade: "A350 LF2 Class 1", standard: "ASME B16.5" },
          ...firstParty("https://" + name + ".example/flanges","3 inch " + family + ", ASTM A350 LF2 Class 1, Class 150, raised face, ASME B16.5, SAMSS-011","sales@" + name + ".example"),
        },
        retrievedAt: new Date(),
      });
      searchSpy.mockResolvedValueOnce(searchResult({ status: "PARTIAL", candidates: [
        candidate("regional-metals", "blind flange"), candidate("wrong-flange", "weld neck flange"),
      ] }));
      const result = await discoverEnquiryLines(enquiry.id);
      expect(searchSpy.mock.calls[0][0][0]).toMatch(/3 inch A350 LF2 Class 1 blind flange Class 150/);
      expect(result.lines[0].qualified.map((x) => x.supplierName)).toEqual(["regional-metals"]);
      const rejected = await db.sourcingCandidateEvidence.findFirst({ where: { enquiryId: enquiry.id, supplierName: "wrong-flange" } });
      expect(rejected?.reason).toMatch(/type conflicts/);
    });
  }, 120_000);

  it("checks all returned bidders before taking three, rejecting a guessed email and unseen specifications", async () => {
    const orgId = await makeTenant("depth");
    await runWithTenant({organizationId:orgId,source:"test"}, async()=>{
      await seedPolicy({competitionTarget:3,maxContactsPerLine:3,maxSearchQueries:1});
      const {enquiry}=await seedEnquiry();
      const candidate=(name:string, variant:"exact"|"bare"|"missing"|"unseen"|"guessed"="exact")=>{
        const sourceUrl="https://"+name+".example/gate-valve";
        const email="sales@"+name+".example";
        const supplierText=variant==="missing"?"Gate Valve SS316 API 600":ITEM_DESCRIPTION;
        const proof=firstParty(sourceUrl,supplierText,variant==="guessed"?"info@"+name+".example":email);
        if(variant==="guessed") proof.publicContacts.emails=[email];
        return { adapter:"PUBLIC_WEB",sourceUrl,supplierName:name,title:ITEM_DESCRIPTION,snippet:ITEM_DESCRIPTION, retrievedAt: FIXED_CLOCK, evidence:
          variant==="bare"?{email,specifications:ITEM_SPECS}:variant==="unseen"?{...proof,firstPartyListing:null}:proof };
      };
      searchSpy.mockResolvedValueOnce(searchResult({candidates:[
        candidate("x-guess","guessed"),candidate("x-unseen","unseen"),candidate("x-no-size","missing"),
        candidate("z-exact"),candidate("y-exact"),candidate("w-exact"),candidate("a-exact"),candidate("x-bare","bare"),
      ]}));
      const discovery=await discoverEnquiryLines(enquiry.id);
      expect(discovery.lines[0].qualified).toHaveLength(4);
      expect(new Set((await buildPlanPayload(enquiry.id)).suppliers.map(s=>s.supplierName))).toEqual(new Set(["a-exact","w-exact","y-exact"]));
      expect(await db.outboundMessage.count()).toBe(0);
      expect(await db.sourcingMessage.count()).toBe(0);
    });
  },120_000);

  it("recovers a provider failure, qualifies a new prospect from partial results, and reuses evidence without duplicate prospects or RFQs", async () => {
    const orgId = await makeTenant("fresh");
    await runWithTenant({ organizationId: orgId, source: "test" }, async () => {
      await seedPolicy({
        competitionTarget: 2,
        maxContactsPerLine: 5,
        maxSearchQueries: 1,
        country: "AE",
        allowFreshSearch: true,
      });
      const { enquiry, item } = await seedEnquiry();

      searchSpy.mockResolvedValueOnce(
        searchResult({
          status: "FAILED",
          queries: [{ query: `${ITEM_DESCRIPTION} supplier`, status: "FAILED", resultCount: 0, error: "Tavily HTTP 503" }],
          note: "tavily failed with HTTP 503",
          candidates: [],
        }),
      );

      const failedTick = await discoverEnquiryLines(enquiry.id,{lineIds:[item.id]});
      expect(failedTick.lines.filter(x=>x.qualified.length>0)).toHaveLength(0);
      expect(searchSpy).toHaveBeenCalledTimes(1);
      expect(searchSpy.mock.calls[0][0]).toHaveLength(1);
      expect((searchSpy.mock.calls[0][1] as { limits?: { maxSearchQueries?: number } }).limits?.maxSearchQueries).toBe(1);
      expect(await rawDb.supplier.count({ where: { organizationId: orgId } })).toBe(0);
      const failedEvidence = await rawDb.sourcingCandidateEvidence.findMany({
        where: { enquiryId: enquiry.id, source: "SEARCH" },
      });
      expect(failedEvidence).toHaveLength(1);
      expect(failedEvidence[0].supplierId).toBeNull();
      expect(failedEvidence[0].qualified).toBe(false);
      expect(failedEvidence[0].reason ?? "").toMatch(/tavily failed|fresh search failed/i);
      expect(await rawDb.supplierThread.count({ where: { enquiryId: enquiry.id } })).toBe(0);
      expect(await rawDb.sourcingMessage.count({ where: { enquiryId: enquiry.id } })).toBe(0);

      searchSpy.mockResolvedValueOnce(
        searchResult({
          status: "PARTIAL",
          queries: [{ query: `${ITEM_DESCRIPTION} supplier`, status: "OK", resultCount: 4 }],
          candidates: [
            {
              adapter: "PUBLIC_WEB",
              sourceUrl: "https://gulfvalveworks.example/gate-valve",
              supplierName: "Gulf Valve Works",
              title: `${ITEM_DESCRIPTION} flanged gate valve`,
              snippet: "DN25 SS316 API 600 gate valve. Email sales@gulfvalveworks.example",
              evidence: {
                provider: "tavily",
                specifications: ITEM_SPECS,
                ...firstParty("https://gulfvalveworks.example/gate-valve",ITEM_DESCRIPTION + " flanged gate valve","sales@gulfvalveworks.example"),
              },
              retrievedAt: new Date(),
            },
            {
              adapter: "PUBLIC_WEB",
              sourceUrl: "https://gulfvalveworks.example/contact",
              supplierName: "Gulf Valve Works",
              title: `Duplicate listing ${ITEM_DESCRIPTION}`,
              snippet: "Same supplier, same contact email.",
              evidence: {
                provider: "tavily",
                specifications: ITEM_SPECS,
                ...firstParty("https://gulfvalveworks.example/gate-valve",ITEM_DESCRIPTION + " flanged gate valve","sales@gulfvalveworks.example"),
              },
              retrievedAt: new Date(),
            },
            {
              adapter: "PUBLIC_WEB",
              sourceUrl: "https://cheapvalves.example/gate-valve",
              supplierName: "Cheap Valves",
              title: `${ITEM_DESCRIPTION} SS304`,
              snippet: "SS304 gate valve DN25. Email sales@cheapvalves.example",
              evidence: {
                provider: "tavily",
                specifications: { material: "SS304", size: "DN25", standard: "API 600" },
                ...firstParty("https://cheapvalves.example/gate-valve","Gate valve DN25 SS304 API 600","sales@cheapvalves.example"),
              },
              retrievedAt: new Date(),
            },
            {
              adapter: "PUBLIC_WEB",
              sourceUrl: "https://nocontact.example/gate-valve",
              supplierName: "No Contact Valves",
              title: `${ITEM_DESCRIPTION} flanged gate valve`,
              snippet: "DN25 SS316 gate valve. Call us for a price.",
              evidence: {
                provider: "tavily",
                specifications: ITEM_SPECS,
                ...firstParty("https://nocontact.example/gate-valve",ITEM_DESCRIPTION,null),
              },
              retrievedAt: new Date(),
            },
          ],
        }),
      );

      const recoveredTick = await discoverEnquiryLines(enquiry.id,{lineIds:[item.id]});
      expect(recoveredTick.lines.filter(x=>x.qualified.length>0)).toHaveLength(1);
      expect(searchSpy).toHaveBeenCalledTimes(2);

      const suppliers = await rawDb.supplier.findMany({ where: { organizationId: orgId } });
      expect(suppliers).toHaveLength(1);
      expect(suppliers[0]).toMatchObject({
        name: "Gulf Valve Works",
        email: "sales@gulfvalveworks.example",
        status: "ACTIVE",
        identityStatus: "UNVERIFIED",
      });

      const evidence = await rawDb.sourcingCandidateEvidence.findMany({
        where: { enquiryId: enquiry.id, source: "SEARCH" },
        orderBy: { createdAt: "asc" },
      });
      const goodEvidence = evidence.filter((row) => row.supplierId === suppliers[0].id && row.qualified);
      expect(goodEvidence.length).toBeGreaterThanOrEqual(1);
      const badSpec = evidence.find((row) => row.supplierName === "Cheap Valves");
      expect(badSpec?.qualified).toBe(false);
      expect(badSpec?.reason ?? "").toMatch(/SS304|SS316/);
      const noContact = evidence.find((row) => row.supplierName === "No Contact Valves");
      expect(noContact?.qualified).toBe(false);
      expect(noContact?.reason ?? "").toMatch(/valid email contact/i);

      const discoveryLine = await rawDb.sourcingDiscoveryLine.findFirstOrThrow({
        where: { enquiryId: enquiry.id, enquiryItemId: item.id },
      });
      const result = JSON.parse(discoveryLine.resultJson) as {
        qualified: Array<{ supplierId: string; supplierName: string; vendorType: string }>;
        exclusionCount: number;
      };
      expect(result.qualified).toHaveLength(1);
      expect(result.qualified[0]).toMatchObject({ supplierId: suppliers[0].id, supplierName: "Gulf Valve Works", vendorType: "PROSPECT" });
      expect(result.exclusionCount).toBeGreaterThanOrEqual(2);

      const plan = await buildPlanPayload(enquiry.id);
      expect(plan.suppliers.map(s=>s.supplierEmail)).toEqual([suppliers[0].email]);
      await expect(freezeOutreachPlan(enquiry.id)).rejects.toThrow();
      expect(await rawDb.supplier.count({where:{organizationId:orgId}})).toBe(1);
      expect(await rawDb.supplierThread.count({where:{enquiryId:enquiry.id}})).toBe(0);
      expect(await rawDb.sourcingMessage.count({where:{enquiryId:enquiry.id}})).toBe(0);
    });
  }, 120_000);
});

it("keeps ordinary sourcing quiet and does not search persistently when no first-party contact is verified",async()=>{
 const orgId=await makeTenant("quiet-no-contact");
 const at=new Date("2026-12-14T06:00:00Z");
 setSourcingClock(at);
 const network=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("No external provider or send allowed"));
 try{await runWithTenant({organizationId:orgId,source:"test"},async()=>{
   await seedPolicy({competitionTarget:2,maxContactsPerLine:3,maxSearchQueries:2,country:"AE",allowFreshSearch:true});
   await db.user.create({data:{organizationId:orgId,email:"owner@quiet-local.test",name:"Local owner",role:"OWNER",passwordHash:"unused-test-only"}});
   const {enquiry,item}=await seedEnquiry();
   const url="https://ordinary-no-contact.test/products/gate-valve";
   const guessed="https://ordinary-guessed-contact.test/products/gate-valve";
   searchSpy.mockImplementation(async queries=>searchResult({
     queries:queries.map(query=>({query,status:"OK",resultCount:2})),
     candidates:[
       {adapter:"PUBLIC_WEB",supplierName:"Valve catalogue without current contact",title:ITEM_DESCRIPTION,
        sourceUrl:url,evidence:{specifications:ITEM_SPECS,...firstParty(url,ITEM_DESCRIPTION+" flanged gate valve",null,at)},retrievedAt:at},
       {adapter:"PUBLIC_WEB",supplierName:"Catalogue with unverified address",title:ITEM_DESCRIPTION,sourceUrl:guessed,
        snippet:"Possible contact sales@ordinary-guessed-contact.test (not independently verified)",
        evidence:{specifications:ITEM_SPECS,...firstParty(guessed,ITEM_DESCRIPTION+" flanged gate valve",null,at)},retrievedAt:at},
     ],
   }));
   await enqueueJob({type:"SOURCING_ENQUIRY",payload:{enquiryId:enquiry.id},idempotencyKey:"native-quiet-research:"+enquiry.id});
   expect(await runNextJob("quiet-ordinary-discovery",{organizationId:orgId,types:["SOURCING_ENQUIRY"]})).toMatchObject({ran:true,outcome:"completed"});
   const initial=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:enquiry.id,enquiryItemId:item.id}});
   expect(initial.status).toBe("DONE");
   const first=JSON.parse(initial.resultJson);
   expect(first).toMatchObject({action:"DISCOVER",qualified:[],ordinaryNoContact:{
     version:1,scope:expect.stringMatching(/^[a-f0-9]{64}$/),checkedAt:at.toISOString(),
   }});
   expect(searchSpy.mock.calls.map(([q])=>q.length)).toEqual([1,1]);
   const plan=await buildPlanPayload(enquiry.id);
   expect(plan.suppliers).toHaveLength(0);
   expect(plan.lines).toHaveLength(0);
   expect(plan.uncovered).toMatchObject([{enquiryItemId:item.id,
     reason:"Argus checked the catalogue and did not verify a current supplier contact. Research leads are saved; this check did not send an RFQ."}]);
   const evidence=await db.sourcingCandidateEvidence.findMany({where:{enquiryId:enquiry.id,enquiryItemId:item.id}});
   expect(evidence.filter(e=>e.qualified)).toHaveLength(0);
   expect(evidence.filter(e=>JSON.parse(e.evidenceJson).reviewLead===true).length).toBeGreaterThan(0);
   const governor=evidence.find(e=>e.supplierName==="sourcing-governor");
   expect(JSON.parse(governor?.evidenceJson??"{}")).toMatchObject({governor:true,reasonClass:"MISSING_CONTACT_EVIDENCE",recoveryOutcome:"NO_QUALIFIED_SUPPLIER"});
   for(let i=1;i<=3;i++){
     setSourcingClock(new Date(at.valueOf()+i*5*60_000));
     await enqueueJob({type:"SOURCING_TICK",payload:{},idempotencyKey:"quiet-ordinary-tick:"+enquiry.id+":"+i});
     expect(await runNextJob("quiet-ordinary-tick",{organizationId:orgId,types:["SOURCING_TICK"]})).toMatchObject({ran:true,outcome:"completed"});
   }
   const after=await db.enquiryItem.findFirstOrThrow({where:{id:item.id}});
   expect(after.clarificationQuestion).toBeNull();
   expect(await db.outboundMessage.count()).toBe(0);
   expect(await db.sourcingMessage.count()).toBe(0);
   expect(await db.supplierThread.count()).toBe(0);
   expect(await db.supplierOffer.count()).toBe(0);
   expect(await db.approval.count()).toBe(0);
   expect(await db.notification.count()).toBe(0);
   expect(network).not.toHaveBeenCalled();
   expect(searchSpy.mock.calls.map(([q])=>q.length)).toEqual([1,1]);
   const quiet=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:enquiry.id,enquiryItemId:item.id}});
   expect(JSON.parse(quiet.resultJson)).toMatchObject({ordinaryNoContact:first.ordinaryNoContact,qualified:[]});
   expect(await db.sourcingCandidateEvidence.count({where:{enquiryId:enquiry.id,enquiryItemId:item.id}})).toBe(evidence.length);

   // The ordinary manual source was revised in the workspace. No operator
   // override to qualification or the recorded exhaustion state is inserted.
   await db.enquiry.update({where:{id:enquiry.id},data:{rawText:ITEM_DESCRIPTION+"; revised required quantity 12 pcs"}});
   await db.enquiryItem.update({where:{id:item.id},data:{quantity:12,quantityToSource:12}});
   const verifiedAt=new Date(at.valueOf()+15*60_000);
   searchSpy.mockImplementation(async(queries,ctx)=>{
     expect(ctx.request.quantity).toBe(12);
     return searchResult({
       queries:queries.map(query=>({query,status:"OK",resultCount:1})),
       candidates:[{adapter:"PUBLIC_WEB",supplierName:"Reopened fixture catalogue",title:ITEM_DESCRIPTION,
         sourceUrl:url,evidence:{specifications:ITEM_SPECS,...firstParty(url,ITEM_DESCRIPTION+" flanged gate valve",
           "sales@ordinary-no-contact.test",verifiedAt)},retrievedAt:verifiedAt}],
     });
   });
   const renewed=await discoverEnquiryLines(enquiry.id);
   expect(renewed.lines[0].qualified).toHaveLength(1);
   expect(searchSpy.mock.calls.length).toBeGreaterThan(2);
   const latest=await db.sourcingDiscoveryLine.findFirstOrThrow({where:{enquiryId:enquiry.id,enquiryItemId:item.id}});
   expect(JSON.parse(latest.resultJson)).toMatchObject({ordinaryNoContact:null,toSource:12,qualified:[{
     supplierName:"Reopened fixture catalogue",
   }]});
   expect(await db.supplierOffer.count()).toBe(0);
   expect(await db.outboundMessage.count()).toBe(0);
   expect(network).not.toHaveBeenCalled();
   console.log("ORDINARY_NO_CONTACT_BOUNDED",JSON.stringify({priorInitialAndRecoveryPhrases:2,repeatTicks:3,
     repeatPhrases:0,changedQuantity:12,reopenedSearch:true,newQualifiedDiscovery:1,ownerPrompts:0,outbound:0}));
 });}finally{network.mockRestore();}
},90000);
