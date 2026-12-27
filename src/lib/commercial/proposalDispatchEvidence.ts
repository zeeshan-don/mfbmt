import {partnerAuthorityState,type FirmClient} from "../procurement/signedOfferAuthority";
import type { Prisma } from "@prisma/client";
import {withOrdinaryWorkbookRead} from "../procurement/ordinaryWorkbookSource";
import { loadNativeProposalScope, provisionalOfferReason } from "../unattended/nativeProposalScope";

type EvidenceClient = FirmClient & Pick<Prisma.TransactionClient, "supplierOffer" | "sourcingOfferVersion" | "sourcingMessage" | "enquiryItem">;
type QuoteLine = { supplierOfferId: string | null; procureQuantity: number };

export function procurementOfferIds(lines: readonly QuoteLine[]) {
  // A leftover sourcing link must not hold a fully in-stock quotation line.
  return lines.filter(line => line.procureQuantity > 0).map(line => line.supplierOfferId);
}

/** Recheck recorded line provenance, rather than using the latest plan or any
 * proposal sharing the enquiry. Existing unlinked/manual offers, stock-only
 * lines and independent company-round evidence retain their usual gates. */
export async function commercialProposalBlock(
  client: EvidenceClient,
  input: { organizationId: string; enquiryId: string; ownerWorkflow: boolean; offerIds: readonly (string | null)[];quoteId?:string },
): Promise<string | null> {
  return withOrdinaryWorkbookRead(client,c=>commercialProposalBlockInner(c,input));
}
async function commercialProposalBlockInner(client:EvidenceClient,input:{organizationId:string;enquiryId:string;ownerWorkflow:boolean;offerIds:readonly (string|null)[];quoteId?:string}):Promise<string|null>{
  const ids = [...new Set(input.offerIds.filter((id): id is string => Boolean(id)))];
  if (!ids.length) return null;
  const offers = await client.supplierOffer.findMany({
    where: { organizationId: input.organizationId, id: { in: ids }, sourcingOfferVersionId: { not: null } },
    select: { enquiryItemId: true, sourcingOfferVersionId: true },
  });
  if (!offers.length) return null;
  const keys = new Map(offers.flatMap(offer => offer.sourcingOfferVersionId
    ? [[offer.sourcingOfferVersionId, offer.enquiryItemId] as const] : []));
  const versions = await client.sourcingOfferVersion.findMany({
    where: { organizationId: input.organizationId, enquiryId: input.enquiryId, id: { in: [...keys.keys()] }, batchId: null },

  });
  const linked = versions.filter(version => keys.get(version.id) === version.enquiryItemId);
  if (!linked.length) return null;
  const isProposal = await loadNativeProposalScope(client, input.enquiryId, input.ownerWorkflow);
  for(const v of linked){const source=await partnerAuthorityState(client,v,input.quoteId);if(source==="BLOCKED"||(source!=="VERIFIED"&&isProposal(v.threadId,v.enquiryItemId)))return provisionalOfferReason;}return null;
}
