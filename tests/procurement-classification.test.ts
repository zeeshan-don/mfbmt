import { describe, expect, it } from "vitest";
import { inferCategoryFromDescription } from "../src/lib/catalog/categories";
import { isProcurementBlocking } from "../src/lib/catalog/industrialSpec";

describe("procurement classification regressions", () => {
  it("routes threaded pipe plugs to Pipe Fittings", () => {
    expect(inferCategoryFromDescription("PLUG, RH, MNPT, ASME B16.11")?.name).toBe("Pipe Fittings");
  });

  it("routes plan blind and spacer ring to Flanges", () => {
    expect(inferCategoryFromDescription("PLAN-BLND & SPCR-RNG, ASME B16.48")?.name).toBe("Flanges");
  });

  it("does not require schedule for Class 3000 socket-weld forged fittings", () => {
    expect(
      isProcurementBlocking("Fittings", "Schedule", "EL-90, LR, CL 3000, SW END, ASME B16.11"),
    ).toBe(false);
  });

  it("does not block procurement on any single industrial attribute (long lists)", () => {
    expect(
      isProcurementBlocking("Fittings", "Schedule", "EL-90, LR, SCH 40, BW, ASME B16.11"),
    ).toBe(false);
  });
});
