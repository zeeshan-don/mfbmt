import {expect,it} from "vitest";
import {confirmedPurchaseFastener} from "../src/lib/procurement/partnerPurchase";
import {parseFastenerSpec} from "../src/lib/fasteners/spec";
import {evaluateFastenerReadiness} from "../src/lib/fasteners/requirements";

it("keeps incomplete fastener demand researchable but requires actual source-confirmed material and class before buying",()=>{
 const request="THREADED ROD M8 3 METER LENGTH ZINC PLATED",declared=parseFastenerSpec({description:request});
 expect(evaluateFastenerReadiness(declared)).toMatchObject({canQuote:true,purchaseBlocked:true});
 const raw=JSON.stringify(declared);
 expect(confirmedPurchaseFastener(raw,request)).toBe(false);
 expect(confirmedPurchaseFastener(raw,"THREADED ROD M8 3 METER LENGTH ZINC PLATED mild steel grade 4.8")).toBe(true);
 expect(confirmedPurchaseFastener(raw,"THREADED ROD M16 3 METER LENGTH ZINC PLATED mild steel grade 4.8")).toBe(false);
 expect(confirmedPurchaseFastener("broken source record",request)).toBe(false);
 expect(confirmedPurchaseFastener(null,"Unrelated valve")).toBe(true);
 expect(JSON.parse(raw)).toEqual(declared);
});
