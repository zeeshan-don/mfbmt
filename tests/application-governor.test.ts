import { describe, expect, it } from "vitest";
import { JOB_TYPES } from "../src/lib/constants";
import { applicationJobRetryBlock, governApplicationFailure, isApplicationDeliveryHold } from "../src/lib/workflow/applicationGovernor";
describe("application job governor", () => {
  it("uses normal backoff for worker contention without persisting the raw error", () => {
    const result = governApplicationFailure(JOB_TYPES.SYNC_EMAIL, new Error("Email sync already in progress. SECRET_FROM_PROVIDER"));
    expect(result).toMatchObject({kind:"TEMPORARY",retry:true});
    expect(result.message).not.toContain("SECRET");
  });
  it("stops failures that require owner or source correction", () => {
    expect(governApplicationFailure(JOB_TYPES.SYNC_EMAIL,"Mailbox authorisation expired")).toMatchObject({kind:"CONFIGURATION",retry:false});
    expect(governApplicationFailure(JOB_TYPES.EXTRACT_ENQUIRY,"Unsupported file format")).toMatchObject({kind:"INVALID_DATA",retry:false});
  });
  it("holds ambiguous outbound and explicitly uncertain grouped sends", () => {
    const direct = governApplicationFailure(JOB_TYPES.SEND_SUPPLIER_RFQ,new Error("provider timed out"));
    expect(direct).toMatchObject({kind:"DELIVERY_UNCERTAIN",retry:false});
    expect(isApplicationDeliveryHold(direct.message)).toBe(true);
    expect(governApplicationFailure(JOB_TYPES.SOURCING_TICK,"Provider outcome uncertain")).toMatchObject({kind:"DELIVERY_UNCERTAIN",retry:false});
  });
  it("fails closed for new job types even when the error looks transient", () => {
    const failure = governApplicationFailure("NEW_OUTBOUND_TYPE", "temporary 503");
    expect(failure).toMatchObject({kind:"UNSUPPORTED_JOB",retry:false});
    expect(applicationJobRetryBlock(failure.message)).toBe(failure.message);
  });
  it("holds ambiguous owner alert and digest sends without a transport ledger", () => {
    for (const type of [JOB_TYPES.OPS_CHECK, JOB_TYPES.OPS_DIGEST]) {
      const failure = governApplicationFailure(type, "provider timed out");
      expect(failure).toMatchObject({kind:"DELIVERY_UNCERTAIN",retry:false});
      expect(applicationJobRetryBlock(failure.message)).toBe(failure.message);
    }
  });
  it("defaults unknown non-send jobs to their existing bounded retry", () => {
    expect(governApplicationFailure(JOB_TYPES.BUILD_QUOTATION,"Bearer token from provider: SECRET")).toMatchObject({kind:"UNCLASSIFIED",retry:true});
  });
});
