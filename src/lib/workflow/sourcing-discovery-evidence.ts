import { db } from "../db";

type Evidence = { enquiryItemId: string; name: string; url: string | null; outcome: string | null; missingCompoundSize: boolean };

export async function publicSourcingEvidence(organizationId: string, enquiryId: string) {
  const rows = await db.$queryRaw<Evidence[]>`
    SELECT i.id AS "enquiryItemId", hit.name, hit.url, hit.outcome, hit."missingCompoundSize"
    FROM "EnquiryItem" i CROSS JOIN LATERAL (
      (SELECT e."supplierName" AS name, e."evidenceJson"::jsonb->>'sourceUrl' AS url, NULL::text AS outcome,
              COALESCE(e.reason LIKE 'Catalogue lead; run and branch sizes%', false) AS "missingCompoundSize"
       FROM "SourcingCandidateEvidence" e
       WHERE e."organizationId" = i."organizationId" AND e."enquiryId" = i."enquiryId" AND e."enquiryItemId" = i.id
         AND e.source IN ('SEARCH','SEARCH_CACHE') AND NOT e.qualified AND e."supplierName" <> 'search-provider'
         AND e."evidenceJson"::jsonb->>'reviewLead' = 'true'
         AND COALESCE(e.reason, '') !~* 'mismatch|conflict|blocked supplier|do.not.contact|excluded'
       ORDER BY e."createdAt" DESC, e.id DESC LIMIT 5)
      UNION ALL
      (SELECT '', NULL::text, COALESCE(e."evidenceJson"::jsonb->>'status','FAILED'), false
       FROM "SourcingCandidateEvidence" e
       WHERE e."organizationId" = i."organizationId" AND e."enquiryId" = i."enquiryId" AND e."enquiryItemId" = i.id
         AND e.source = 'SEARCH' AND e."supplierName" = 'search-provider'
       ORDER BY e."createdAt" DESC, e.id DESC LIMIT 1)
    ) AS hit
    WHERE i."organizationId" = ${organizationId} AND i."enquiryId" = ${enquiryId} AND i."retiredAt" IS NULL
  `;
  return rows;
}
