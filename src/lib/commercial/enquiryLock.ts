import type { Prisma } from "@prisma/client";
import { requireTenantId } from "../tenant";

/** Shared ordering point for offer pinning, approval, and the durable commercial send claim. */
export async function lockCommercialEnquiry(
  tx: Prisma.TransactionClient,
  enquiryId: string,
): Promise<void> {
  const organizationId = await requireTenantId();
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Enquiry"
    WHERE "id" = ${enquiryId} AND "organizationId" = ${organizationId}
    FOR NO KEY UPDATE
  `;
  if (!rows[0]) throw new Error("Commercial enquiry not found.");
}
