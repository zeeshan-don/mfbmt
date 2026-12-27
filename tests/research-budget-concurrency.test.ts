import { afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { rawDb } from "../src/lib/db-base";
import {
  ensureDiscoveryMeteringRun, reserveResearchOperation,
  settleResearchReservation,
} from "../src/lib/sourcing/research/costs";

const RUN = randomUUID().slice(0, 8);
const organizations: string[] = [];

async function makeRun(organizationId: string, suffix: string) {
  const enquiry = await rawDb.enquiry.create({
    data: {
      organizationId,
      publicRef: `ENQ-BUDGET-${RUN}-${suffix}`,
      channel: "MANUAL",
      rawText: "Research budget concurrency fixture",
      status: "SOURCING",
    },
  });
  const item = await rawDb.enquiryItem.create({
    data: {
      organizationId,
      enquiryId: enquiry.id,
      description: "Daniel controller CPU board",
      quantity: 1,
      quantityToSource: 1,
      unit: "EACH",
      missingFields: "[]",
    },
  });
  return rawDb.researchRun.create({
    data: {
      organizationId,
      enquiryId: enquiry.id,
      enquiryItemId: item.id,
      mode: "DEEP",
      status: "SEARCHING",
      stage: "SEARCHING",
      planJson: "{}",
      limitsJson: "{}",
      budgetAed: 25,
    },
  });
}

async function makeOrganization(label: string) {
  const id = `org_research_budget_${RUN}_${label}`;
  await rawDb.organization.create({
    data: { id, slug: `research-budget-${RUN}-${label}`, name: `Research budget ${label}`, status: "ACTIVE" },
  });
  organizations.push(id);
  return id;
}

afterAll(async () => {
  await rawDb.organization.deleteMany({ where: { id: { in: organizations } } });
  await rawDb.$disconnect();
});

describe("research provider budget reservations", () => {
  it("tracks priced native MFBMT discovery despite numerical limits, not separate research, unattached runs or unpriced calls", async () => {
    const organizationId="org_mfbmt";
    vi.stubEnv("ARGUS_MFBMT_UNCAPPED_ORGANIZATION_ID",organizationId);vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",undefined);
    try {
      const deep=await makeRun(organizationId,"native-only"),meter=await ensureDiscoveryMeteringRun(organizationId,deep.enquiryId!);
      await rawDb.researchBudgetPolicy.create({data:{organizationId,perRunAed:1,dailyAed:1,monthlyAed:1,unpricedRequestCeiling:0}});
      await rawDb.providerRateCard.create({data:{organizationId,provider:"fixture-price",service:"SEARCH",model:"*",billingUnit:"REQUEST",unitPrice:15,currency:"AED",effectiveAt:new Date(Date.now()-60000),sourceNote:"Scoped test rate"}});
      const reserve=(runId:string,operationKey:string,provider="fixture-price")=>reserveResearchOperation({context:{runId,operationKey,service:"SEARCH"},provider,components:[{billingUnit:"REQUEST",units:1}]});
      expect((await reserve(meter,"no-case")).allowed).toBe(false);
      await rawDb.appSetting.create({data:{organizationId,key:"procurement.case.v2:"+deep.enquiryId,value:"{}"}});
      expect((await reserve(deep.id,"separate-research")).allowed).toBe(false);
      expect((await reserve(meter,"unknown","fixture-no-rate")).allowed).toBe(false);
      const priced=await reserve(meter,"metered-once");expect(priced).toMatchObject({allowed:true,monetaryCovered:true,reservedCostAed:15});
      if(!priced.allowed)throw Error("Expected priced reservation");
      expect(await reserve(meter,"metered-once")).toMatchObject({allowed:true,reservationId:priced.reservationId,reservedCostAed:15});
      await settleResearchReservation({reservationId:priced.reservationId,responseReceived:true,actualComponents:[{billingUnit:"REQUEST",units:1}]});
      expect(await reserve(meter,"metered-once")).toMatchObject({allowed:true,replayed:true,reservedCostAed:0});
      const settled=await rawDb.researchCostReservation.findUniqueOrThrow({where:{id:priced.reservationId}});expect(Number(settled.actualCostAed)).toBe(15);
      expect(await rawDb.researchCostReservation.count({where:{runId:meter}})).toBe(1);
    } finally {vi.unstubAllEnvs();}
  });
  it("tracks ordinary native discovery across monetary caps without changing separate research",async()=>{
    const organizationId=await makeOrganization("monthly-reporting");
    vi.stubEnv("ARGUS_NATIVE_SPEND_TRACK_ONLY","1");vi.stubEnv("ARGUS_RESPONSES_OUTREACH_GRANT",undefined);vi.stubEnv("ARGUS_CONTROLLED_MAIL_ROUTE",undefined);vi.stubEnv("ARGUS_NATIVE_CAP_ORGANIZATION_IDS","org_ogs");
    try{
      const deep=await makeRun(organizationId,"ordinary-native"),meter=await ensureDiscoveryMeteringRun(organizationId,deep.enquiryId!);
      await rawDb.researchBudgetPolicy.create({data:{organizationId,perRunAed:25,dailyAed:30,monthlyAed:1,unpricedRequestCeiling:0}});
      await rawDb.providerRateCard.create({data:{organizationId,provider:"fixture-price",service:"SEARCH",model:"*",billingUnit:"REQUEST",unitPrice:15,currency:"AED",effectiveAt:new Date(Date.now()-60000),sourceNote:"Scoped test rate"}});
      const reserve=(runId:string,operationKey:string)=>reserveResearchOperation({context:{runId,operationKey,service:"SEARCH"},provider:"fixture-price",components:[{billingUnit:"REQUEST",units:1}]});
      expect((await reserve(deep.id,"separate")).allowed).toBe(false);
      expect(await reserve(meter,"unbound")).toMatchObject({allowed:false,budgetKind:"MONTHLY"});
      await rawDb.appSetting.create({data:{organizationId,key:"procurement.case.v2:"+deep.enquiryId,value:"{}"}});
      expect(await reserve(meter,"bound")).toMatchObject({allowed:true,monetaryCovered:true,reservedCostAed:15});
      expect(await reserve(meter,"over-run")).toMatchObject({allowed:true,monetaryCovered:true,reservedCostAed:15});
      expect(await reserve(meter,"over-day")).toMatchObject({allowed:true,monetaryCovered:true,reservedCostAed:15});
      expect(await reserve(deep.id,"separate-still-capped")).toMatchObject({allowed:false,budgetKind:"DAILY"});
    }finally{vi.unstubAllEnvs()}
  });
  it("allows only one of two simultaneous workers to reserve the same organization daily balance", async () => {
    const organizationId = await makeOrganization("daily-race");
    await rawDb.researchBudgetPolicy.create({
      data: { organizationId, perRunAed: 25, dailyAed: 25, monthlyAed: 25, unpricedRequestCeiling: 10 },
    });
    await rawDb.providerRateCard.create({
      data: {
        organizationId,
        provider: "test-search",
        service: "SEARCH",
        model: "*",
        billingUnit: "REQUEST",
        unitPrice: 15,
        currency: "AED",
        effectiveAt: new Date(Date.now() - 60_000),
        sourceNote: "Test-only AED rate card",
      },
    });
    const [first, second] = await Promise.all([makeRun(organizationId, "a"), makeRun(organizationId, "b")]);

    const outcomes = await Promise.all([
      reserveResearchOperation({
        context: { runId: first.id, operationKey: "worker-a", service: "SEARCH" },
        provider: "test-search",
        components: [{ billingUnit: "REQUEST", units: 1 }],
      }),
      reserveResearchOperation({
        context: { runId: second.id, operationKey: "worker-b", service: "SEARCH" },
        provider: "test-search",
        components: [{ billingUnit: "REQUEST", units: 1 }],
      }),
    ]);

    expect(outcomes.filter((outcome) => outcome.allowed)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.allowed)[0]).toMatchObject({ budgetKind: "DAILY" });
    const rows = await rawDb.researchCostReservation.findMany({ where: { organizationId } });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].reservedCostAed)).toBe(15);
  });

  it("settles actual AI usage separately and releases unused reserved spend", async () => {
    const organizationId = await makeOrganization("ai-release");
    await rawDb.researchBudgetPolicy.create({
      data: { organizationId, perRunAed: 25, dailyAed: 100, monthlyAed: 100, unpricedRequestCeiling: 10 },
    });
    await rawDb.providerRateCard.createMany({
      data: [
        {
          organizationId,
          provider: "test-ai",
          service: "AI_TEXT",
          model: "test-model",
          billingUnit: "INPUT_TOKEN",
          unitPrice: 0.1,
          currency: "AED",
          effectiveAt: new Date(Date.now() - 60_000),
          sourceNote: "Test-only input rate",
        },
        {
          organizationId,
          provider: "test-ai",
          service: "AI_TEXT",
          model: "test-model",
          billingUnit: "OUTPUT_TOKEN",
          unitPrice: 0.1,
          currency: "AED",
          effectiveAt: new Date(Date.now() - 60_000),
          sourceNote: "Test-only output rate",
        },
      ],
    });
    const run = await makeRun(organizationId, "ai");
    const reservation = await reserveResearchOperation({
      context: { runId: run.id, operationKey: "ai-call", service: "AI_TEXT" },
      provider: "test-ai",
      model: "test-model",
      components: [
        { billingUnit: "INPUT_TOKEN", units: 10 },
        { billingUnit: "OUTPUT_TOKEN", units: 10 },
      ],
    });
    expect(reservation).toMatchObject({ allowed: true, monetaryCovered: true, reservedCostAed: 2 });
    if (!reservation.allowed) throw new Error("Expected AI reservation");
    await settleResearchReservation({
      reservationId: reservation.reservationId,
      responseReceived: true,
      actualComponents: [
        { billingUnit: "INPUT_TOKEN", units: 5 },
        { billingUnit: "OUTPUT_TOKEN", units: 3 },
      ],
      usage: { inputTokens: 5, outputTokens: 3 },
    });
    const refreshed = await rawDb.researchRun.findUniqueOrThrow({ where: { id: run.id } });
    const ledger = await rawDb.researchCostReservation.findUniqueOrThrow({
      where: { runId_operationKey: { runId: run.id, operationKey: "ai-call" } },
    });
    expect(ledger.status).toBe("SETTLED");
    expect(Number(ledger.reservedCostAed)).toBe(0);
    expect(Number(ledger.actualCostAed)).toBe(0.8);
    expect(Number(refreshed.reservedCostAed)).toBe(0);
    expect(Number(refreshed.estimatedCostAed)).toBe(2);
    expect(Number(refreshed.actualCostAed)).toBe(0.8);
  });

  it("uses a strict request ceiling rather than a false monetary claim when rate cards are missing", async () => {
    const organizationId = await makeOrganization("unpriced");
    await rawDb.researchBudgetPolicy.create({
      data: { organizationId, perRunAed: 25, dailyAed: 100, monthlyAed: 100, unpricedRequestCeiling: 1 },
    });
    const run = await makeRun(organizationId, "unpriced");
    const first = await reserveResearchOperation({
      context: { runId: run.id, operationKey: "unpriced-a", service: "SEARCH" },
      provider: "unknown-price-provider",
      components: [{ billingUnit: "REQUEST", units: 1 }],
    });
    const second = await reserveResearchOperation({
      context: { runId: run.id, operationKey: "unpriced-b", service: "SEARCH" },
      provider: "unknown-price-provider",
      components: [{ billingUnit: "REQUEST", units: 1 }],
    });
    expect(first).toMatchObject({ allowed: true, monetaryCovered: false });
    expect(second).toMatchObject({ allowed: false, budgetKind: "UNPRICED_CEILING" });
  });
});
