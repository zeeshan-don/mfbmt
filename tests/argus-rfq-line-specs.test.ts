import { expect, it } from "vitest";
import { rfqLineDescription } from "../src/lib/unattended/rfqSpecs";
it("adds extracted size from a separate workbook column without treating the pressure class as a size", () => {
  expect(rfqLineDescription({description:"BLD FLG, CL 150, RF, ASTM A350 LF2 CL1",size:"3"})).toContain("Size 3");
});
it("retains both ordered ends and schedule without repeating existing equivalents", () => {
  const item = {size:"6",schedule:"S-40",extractedJson:JSON.stringify({otherSpecs:{secondarySize:"4"}})};
  expect(rfqLineDescription({...item,description:"Concentric reducer"})).toBe("Concentric reducer (Size 6 × 4 (end 1 × end 2); S-40)");
  expect(rfqLineDescription({...item,description:'6" x 4" Concentric reducer SCH 40'})).toBe('6" x 4" Concentric reducer SCH 40');
});
it("retains structured end values without inventing missing data", () => {
  expect(rfqLineDescription({description:"Reducing tee",industrialSpecJson:JSON.stringify({attributes:{size:"8",secondarySize:"4"}})})).toContain("8 × 4");
  expect(rfqLineDescription({description:"Tee",industrialSpecJson:"broken",schedule:"not stated"})).toBe("Tee");
});
