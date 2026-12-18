import { expect, it } from "vitest";
import { awaitingEligibleSuppliers } from "../src/lib/unattended/planning";

it("keeps a plan with no supplier baskets open after 47 DISCOVER outcomes", () => {
  expect(awaitingEligibleSuppliers(47, 0, 0)).toBe(true);
  expect(awaitingEligibleSuppliers(0, 37, 0)).toBe(true);
});

it("does not block a plan covered by stock or one with eligible leads", () => {
  expect(awaitingEligibleSuppliers(0, 0, 0)).toBe(false);
  expect(awaitingEligibleSuppliers(47, 0, 2)).toBe(false);
});
