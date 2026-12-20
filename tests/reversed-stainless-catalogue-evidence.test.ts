import {describe, expect, it} from "vitest";
import {missingPublicCapability} from "../src/lib/unattended/publicCapability";
const item={description:"Spiral wound gasket with graphite filler",material:"SS316L"};
describe("exact reversed stainless grade notation",()=>{
 it.each(["316L SS","316L stainless steel","SS 316L","stainless steel 316L"])("accepts a stated grade and material: %s", material=>{
   expect(missingPublicCapability(item,{},material+" spiral wound gasket")).toBeNull();
 });
 it.each(["316 SS","316L","SS","316L SS and 304L SS","1316L SS","x316L SS","316L SSgrade"])("does not infer exact material from %s",material=>{
   expect(missingPublicCapability(item,{},material+" spiral wound gasket")).toMatch(/material/);
 });
});