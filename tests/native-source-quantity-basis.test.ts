import {describe,expect,it} from "vitest";
import {sourceExactCommercialQuantity} from "../src/lib/procurement/sourceFirstCoverage";
const row=(quantity:number,unit:string|null,quantityText:string)=>({quantity,unit,extractedJson:JSON.stringify({quantityText})});
describe("native exact commercial quantity basis",()=>{
 it("accepts exact bounded integer and dimensional decimals, including comma grouping",()=>{
  expect(sourceExactCommercialQuantity(row(10,"PCS","10"))).toBe(true);
  expect(sourceExactCommercialQuantity(row(421.61,"M","421.61"))).toBe(true);
  expect(sourceExactCommercialQuantity(row(1234.5678,"M","1,234.5678"))).toBe(true);
 });
 it("does not silently round source wording, nonintegral pieces or unsupported precision",()=>{
  expect(sourceExactCommercialQuantity(row(421.61,"M","421.61000000000007"))).toBe(false);
  expect(sourceExactCommercialQuantity(row(1.23456,"M","1.23456"))).toBe(false);
  expect(sourceExactCommercialQuantity(row(2.5,"PCS","2.5"))).toBe(false);
  expect(sourceExactCommercialQuantity(row(2,null,"2"))).toBe(false);
  expect(sourceExactCommercialQuantity(row(10,"PCS","1e1"))).toBe(false);
  expect(sourceExactCommercialQuantity(row(10,"PCS","11"))).toBe(false);
 });
});