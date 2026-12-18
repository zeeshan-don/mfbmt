import { expect, it } from "vitest";
import { canPrepareReleasedCustomerDraft } from "../src/lib/unattended/orchestrator";
const ready = { ownerApproval: true, paused: false, coverageComplete: true, negotiationPending: false };
it("allows draft preparation only in owner-review mode", () => {
  expect(canPrepareReleasedCustomerDraft(ready)).toBe(true);
  expect(canPrepareReleasedCustomerDraft({...ready,ownerApproval:false})).toBe(false);
});
it("does not prepare a draft while paused, coverage is incomplete, or negotiation remains", () => {
  for (const change of [{paused:true},{coverageComplete:false},{negotiationPending:true}]) {
    expect(canPrepareReleasedCustomerDraft({...ready,...change})).toBe(false);
  }
});
