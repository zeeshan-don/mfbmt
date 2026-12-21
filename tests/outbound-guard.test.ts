import { describe, expect, it } from "vitest";
import { outboundRecipientDecision, parseAllowlist, parseOutboundMode } from "../src/lib/email/outbound-guard";
import { env, productionConfigProblems } from "../src/lib/env";

describe("E2E outbound recipient guard", () => {
  it("is inert when switched off, so production sending is unchanged", () => {
    expect(outboundRecipientDecision("buyer@real-supplier.com", "off", "")).toEqual({ allowed: true });
    expect(outboundRecipientDecision("buyer@real-supplier.com", undefined, undefined)).toEqual({ allowed: true });
  });

  it("denies every recipient when the allowlist is empty", () => {
    const decision = outboundRecipientDecision("e2e-supplier-a@example.test", "deny", "");
    expect(decision.allowed).toBe(false);
  });

  it.each([
    ["buyer@example.test", "buyer@example.test"],
    ["supplier@example.test", "@example.test"],
  ])("keeps deny mode closed irrespective of configured recipients", (recipient, allowlist) => {
    expect(outboundRecipientDecision(recipient, " DENY ", allowlist).allowed).toBe(false);
  });

  it("allows an exact allowlisted address only", () => {
    const allowlist = "e2e-supplier-a@example.test, e2e-customer@example.test";
    expect(outboundRecipientDecision("e2e-supplier-a@example.test", "allowlist", allowlist).allowed).toBe(true);
    expect(outboundRecipientDecision("E2E-Supplier-A@example.test", "allowlist", allowlist).allowed).toBe(true);
    expect(outboundRecipientDecision("real-supplier@example.com", "allowlist", allowlist).allowed).toBe(false);
  });

  it("supports a domain suffix entry without matching lookalike domains", () => {
    const allowlist = "@example.test";
    expect(outboundRecipientDecision("any-supplier@example.test", "allowlist", allowlist).allowed).toBe(true);
    expect(outboundRecipientDecision("supplier@notexample.test", "allowlist", allowlist).allowed).toBe(false);
    expect(outboundRecipientDecision("supplier@example.test.evil.com", "allowlist", allowlist).allowed).toBe(false);
  });

  it("fails closed on an unrecognised mode instead of sending", () => {
    const decision = outboundRecipientDecision("e2e-supplier-a@example.test", "denny", "e2e-supplier-a@example.test");
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toContain("not a recognised value");
  });

  it("is inert for a production deployment that never opts in", () => {
    const problems = productionConfigProblems({ ...env, NODE_ENV: "production", E2E_OUTBOUND_MODE: "off" } as typeof env);
    expect(problems.filter((problem) => problem.variable.startsWith("E2E_OUTBOUND"))).toEqual([]);
    // Normal production addresses are unaffected when the guard is off.
    expect(outboundRecipientDecision("purchasing@real-supplier.com", "off", "")).toEqual({ allowed: true });
  });

  it("blocks a production deployment that tries to enable the test allowlist", () => {
    for (const mode of ["deny", "allowlist"]) {
      const problems = productionConfigProblems({ ...env, NODE_ENV: "production", E2E_OUTBOUND_MODE: mode } as typeof env);
      expect(problems.map((problem) => problem.variable)).toContain("E2E_OUTBOUND_MODE");
    }
  });

  it("parses configuration defensively", () => {
    expect(parseOutboundMode(" ALLOWLIST ")).toBe("allowlist");
    expect(parseOutboundMode("")).toBe("off");
    expect(parseOutboundMode("nope")).toBe("invalid");
    expect(parseAllowlist(" a@b.test ,, c@d.test ")).toEqual(["a@b.test", "c@d.test"]);
  });
});
