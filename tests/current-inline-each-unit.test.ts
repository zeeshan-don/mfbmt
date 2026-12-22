import { describe, expect, it } from "vitest";
import { extractEnquiry, finalizeItems, parseLineItems } from "../src/lib/ai/extract";
import { scopeRetainedCustomerEmail } from "../src/lib/email/inboundBody";

const current = "Please quote 8 EA of mounting plate type J.";
const oldMail = [
  "On Tue, Dec 8, 2026 at 10:12 AM <example@buyer.invalid> wrote:",
  "",
  "> Please quote 36 SET of archive-only anchor hardware.",
  "> Quote history only.",
].join("\n");
const extractCurrent = async (authored: string)=> {
  const subject = "RE: prior quote";
  const scoped = scopeRetainedCustomerEmail(authored + "\n\n" + oldMail, subject);
  expect(scoped.hasHistoricalBody).toBe(true);
  return extractEnquiry({ text: scoped.body, subject, documents: [] }, { allowAi: false, strictUnits: true });
};

describe("explicit each in an authored inline demand",()=>{
  it("preserves authored 8 EA as 8 pcs and never admits a historical SET order",async()=>{
    const out=await extractCurrent(current);
    expect(out.source).toBe("rule");
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      quantity:8,unit:"pcs",description:"mounting plate type J",
      evidence:expect.arrayContaining([{field:"unit",value:"EA",sourceRef:"Email body",quote:current}]),
    });
    expect(JSON.stringify(out.items)).not.toContain("archive-only anchor hardware");
  });

  it.each(["EA","each","Each"])("preserves the exact trailing written unit %s",literal=>{
    const request="Mounting plate type K - 7 "+literal;
    const [item]=finalizeItems(parseLineItems(request,"Email body"),{strictUnits:true});
    expect(item).toMatchObject({quantity:7,unit:"pcs",description:"Mounting plate type K",
      evidence:expect.arrayContaining([{field:"unit",value:literal,sourceRef:"Email body",quote:request}])});
  });

  it("does not lend either a quoted SET or a parallel authored EA to a row with no unit",async()=>{
    const out=await extractCurrent("Please quote 8 mounting plates.\n3 EA of flat mounting brackets.");
    const plate=out.items.find(i=>i.quantity===8);
    const bracket=out.items.find(i=>i.quantity===3);
    expect(plate).toMatchObject({quantity:8,unit:null});
    expect(bracket).toMatchObject({quantity:3,unit:"pcs"});
    expect(plate?.evidence?.some(e=>e.field==="unit")).toBe(false);
  });


  it("does not obtain EA by joining a count to the next physical line",()=>{
    const rows=finalizeItems(parseLineItems("Please quote 8\nEA mounting plates.","Email body"),{strictUnits:true});
    expect(rows.every(i=>i.unit===null && !i.evidence?.some(e=>e.field==="unit"))).toBe(true);
  });

  it.each(["EA-12","EA.12","EA/12","ZZZ"])("does not promote %s to a unit",token=>{
    const request="Please quote 8 "+token+" mounting plates.";
    const [item]=finalizeItems(parseLineItems(request,"Email body"),{strictUnits:true});
    expect(item).toMatchObject({quantity:8,unit:null});
    expect(item.evidence?.some(e=>e.field==="unit")).toBe(false);
  });
});
