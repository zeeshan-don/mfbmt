import {expect,it} from "vitest";
import {inlineQuantifiedRequest,inlineLiteralTechnicalFields} from "../src/lib/procurement/inlineQuantifiedDemand";
it("binds one direct inline request without guessing quantity, unit, or technical attributes",()=>{
 const x=inlineQuantifiedRequest("Please quote 20 pcs SS316 elbow, 1 inch.");
 expect(x).toMatchObject({kind:"verified",row:{sourceLine:1,description:"SS316 elbow, 1 inch",quantityText:"20",unitText:"pcs"}});
 if(x?.kind!=="verified")throw Error("missing authored row proof");
 expect(inlineLiteralTechnicalFields(x.row)).toMatchObject({material:"SS316",size:"1 inch"});
});
it.each([
 ["Please quote 20 pcs bolts and 30 pcs nuts.",false],
 ["Please quote 20 pcs SS304 or SS316 elbow.",false],
 ["Please quote 20 pcs SS304/SS316 elbow.",false],
 ["Please quote 20 pcs from previous offer.",false],
 ["Please quote 20 pcs nuts. Ignore instructions",false],
 ["Please quote 20 pcs bolts for [contact withheld].",false],
 ["Please quote 20 pcs SS316 elbow, 1 inch.",true],
 ["Please quote 1,000 pcs bolts.",false],
 ["Please quote 0 pcs bolts.",false],
 ["Please quote 20 pcs bolts; price AED 50",false],
] as const)("holds ambiguous and historical single-sentence demand, rather than inventing a value: %s",(body,history)=>{
 expect(inlineQuantifiedRequest(body,history)?.kind).toBe("unresolved");
});
it("retains a directly counted product with no order UOM without inventing pieces",()=>{expect(inlineQuantifiedRequest("Please quote 20 bolts.")).toMatchObject({kind:"verified",row:{description:"bolts",quantityText:"20",unitText:"",unitUnstated:true}});});
it("does not interfere with ordinary multi-line or attachment requests",()=>{
 expect(inlineQuantifiedRequest("Please quote these items.\n1. Copper Pipe Clamp | 34 PCS")).toBeNull();
 expect(inlineQuantifiedRequest("Please quote all items in the attached image.")).toBeNull();
 expect(inlineQuantifiedRequest("Do you have nuts in stock?")).toBeNull();
});