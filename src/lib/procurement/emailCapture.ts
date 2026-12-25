import { retainProcurementCopy } from "./retainedProcurementCopy";

export type ProcurementEmailDirection = "OUTBOUND" | "INBOUND";

export type ProcurementEmailInput = {
  provider: "GMAIL" | "MICROSOFT365" | "ZOHO_MAIL" | "APPROVED_COPY";
  externalMessageId: string;
  direction: ProcurementEmailDirection;
  from: string;
  fromName?: string | null;
  to: string;
  subject?: string | null;
  body: string;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  receivedAt?: Date;
  /** Only the opted-in Graph collector supplies provider evidence. Never populated from an approved-copy body. */
  providerOriginal?: {connectionId:string;nativeId:string;rawBody:string;bodyType:string;cc:string[];bcc:string[];hasAttachments:boolean|null};
  /** Claimed links on a forwarded copy are not procurement or delivery authority. */
  enquiryId?: string | null;
  enquiryItemId?: string | null;
  supplierId?: string | null;
  buyerId?: string | null;
  buyerEmail?: string | null;
  supplierReplyId?: string | null;
  supplierQuoteId?: string | null;
};

export type ProcurementEmailCaptureResult = {
  ok: boolean;
  duplicate: boolean;
  messageId: string;
  status: "LINKED" | "NEEDS_REVIEW" | "DUPLICATE" | "IGNORED" | "SOURCE_ONLY" | "CONFLICT";
  enquiryId?: string | null;
  supplierId?: string | null;
  supplierQuoteId?: string | null;
  buyerOfferId?: string | null;
  reason?: string;
};

/** Preserve the exact procured-mail copy. Never start a second procurement engine. */
export const captureProcurementEmail = retainProcurementCopy;

/** Links a supplier reply row after the existing inbound reply path has run. */
export async function recordSupplierReplyEmail(input: {
  provider: "GMAIL" | "MICROSOFT365" | "ZOHO_MAIL";
  externalMessageId: string;
  from: string;
  fromName?: string | null;
  to: string;
  subject?: string | null;
  body: string;
  providerThreadId?: string | null;
  internetMessageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  receivedAt?: Date;
  supplierId?: string | null;
  supplierQuoteId?: string | null;
  supplierReplyId: string;
}) {
  return captureProcurementEmail({
    ...input,
    direction: "INBOUND",
    buyerId: null,
    buyerEmail: null,
  });
}
