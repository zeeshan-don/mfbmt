/**
 * Commercial identity policy for the current delegated inbox readers only.
 *
 * Receipt, conversation and message identifiers may establish which mailbox
 * has a message and which request it matches. They cannot establish who used
 * the external mailbox. This interface intentionally accepts no address,
 * headers, mail body, supplier-book status or caller-supplied verdict. There
 * is no positive verifier in these transports.
 */
const WITHOUT_SENDER_ATTESTATION = {
  GMAIL: "GMAIL_MESSAGE_API_NO_TRUSTED_SENDER_ATTESTATION",
  MICROSOFT365: "GRAPH_MAIL_READ_NO_TRUSTED_SENDER_ATTESTATION",
} as const;

export type SupplierSenderAttestationBlocker =
  (typeof WITHOUT_SENDER_ATTESTATION)[keyof typeof WITHOUT_SENDER_ATTESTATION]
  | "NO_APPROVED_SENDER_ATTESTATION_ADAPTER";

export type SupplierSenderAttestation = Readonly<{
  status: "NOT_VERIFIED";
  blocker: SupplierSenderAttestationBlocker;
}>;

export function supplierSenderAttestationForMailboxReader(provider: unknown): SupplierSenderAttestation {
  return {
    status: "NOT_VERIFIED",
    blocker: provider === "GMAIL" || provider === "MICROSOFT365"
      ? WITHOUT_SENDER_ATTESTATION[provider]
      : "NO_APPROVED_SENDER_ATTESTATION_ADAPTER",
  };
}
