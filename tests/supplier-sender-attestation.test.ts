import { describe, expect, it } from "vitest";
import { supplierSenderAttestationForMailboxReader } from "../src/lib/email/supplierSenderAttestation";

describe("sender authority for the current delegated mailbox adapters", () => {
  it.each([
    ["GMAIL", "GMAIL_MESSAGE_API_NO_TRUSTED_SENDER_ATTESTATION"],
    ["MICROSOFT365", "GRAPH_MAIL_READ_NO_TRUSTED_SENDER_ATTESTATION"],
  ])("%s has no positive commercial sender attestation", (provider, blocker) => {
    expect(supplierSenderAttestationForMailboxReader(provider)).toEqual({
      status: "NOT_VERIFIED",
      blocker,
    });
  });

  it.each([undefined, null, "OTHER", "gmail", { provider:"MICROSOFT365" }])(
    "never opts in unknown or untyped provider input: %j",
    provider => {
      expect(supplierSenderAttestationForMailboxReader(provider)).toEqual({
        status: "NOT_VERIFIED",
        blocker: "NO_APPROVED_SENDER_ATTESTATION_ADAPTER",
      });
    },
  );
});
