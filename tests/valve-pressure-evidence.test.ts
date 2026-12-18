import { describe, expect, it } from "vitest";
import { compareValvePressureEvidence as evidence } from "../src/lib/sourcing/valvePressureEvidence";
describe("valve pressure evidence", () => {
  const request = "GATE FLG 150LBS API 600 ASTM A351 CF3M";
  it("rejects an explicitly wrong standalone valve class", () => {
    expect(evidence({requestedDescription:request,offeredEvidence:"Forged gate valve, Class 600"})).toBe("MISMATCH");
  });
  it("accepts explicitly matching valve class, including typed workbook values", () => {
    expect(evidence({requestedDescription:"Gate valve, API 600",requestedPressure:"600 LBS",offeredEvidence:"Gate valve ASME B16.34 CL. 600"})).toBe("MATCH");
  });
  it("never equates a missing/mixed class, psi, weight or material numbers", () => {
    for (const offeredEvidence of ["Gate valve Class 150 or 600","Gate valve Class 150 and Class 600","Gate valve Class 150–600","Gate valve API 600 ASTM A351", "Gate valve 600 psi","Gate valve Class 600 psi","Gate valve; fitted pipe flange Class 600", "Gate valve shipping weight 600 lbs", "Gate valve 600 lb per valve","Pipe fittings ASTM A600"]) {
      expect(evidence({requestedDescription:request,offeredEvidence})).toBe("UNCONFIRMED");
    }
  });
  it("does not infer class in other product contexts or conflicting source fields", () => {
    expect(evidence({requestedDescription:"Flange 150LBS",requestedPressure:"150",offeredEvidence:"Gate valve Class 600"})).toBe("UNCONFIRMED");
    expect(evidence({requestedDescription:request,requestedPressure:"600",offeredEvidence:"Gate valve Class 600"})).toBe("UNCONFIRMED");
  });
});
