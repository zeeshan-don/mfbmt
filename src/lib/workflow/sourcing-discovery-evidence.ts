import { db } from "../db";

type Evidence = { enquiryItemId: string; name: string; url: string | null; outcome: string | null; missingCompoundSize: boolean; check: string | null; site: string | null; email: string | null; form: string | null; phone: string | null; reviewEmail: string | null; contactUrl: string | null };

export async function publicSourcingEvidence(organizationId: string, enquiryId: string) {
  const rows = await db.$queryRaw<Evidence[]>`
    SELECT i.id AS "enquiryItemId", hit.name, hit.url, hit.outcome, hit."missingCompoundSize", hit."check", hit.site, hit.email, hit.form, hit.phone, hit."reviewEmail", hit."contactUrl"
    FROM "EnquiryItem" i CROSS JOIN LATERAL (
      (SELECT distinct_host.name, distinct_host.url, distinct_host.outcome, distinct_host."missingCompoundSize",
              distinct_host."check", distinct_host.site, distinct_host.email, distinct_host.form, distinct_host.phone, distinct_host."reviewEmail", distinct_host."contactUrl"
       FROM (SELECT DISTINCT ON (source_host.host) e."supplierName" AS name, e."evidenceJson"::jsonb->>'sourceUrl' AS url, NULL::text AS outcome,
              COALESCE(e.reason LIKE 'Catalogue lead; run and branch sizes%', false) AS "missingCompoundSize",
              COALESCE(e."evidenceJson"::jsonb->>'contactCheckStatus', e."evidenceJson"::jsonb#>>'{contactProvenance,contactCheckStatus}') AS "check", COALESCE(e."evidenceJson"::jsonb->>'siteStatus', e."evidenceJson"::jsonb#>>'{contactProvenance,siteStatus}') AS "site", COALESCE(e."evidenceJson"::jsonb->>'hasPublicEmail', e."evidenceJson"::jsonb#>>'{contactProvenance,hasPublicEmail}', CASE WHEN e."evidenceJson"::jsonb->>'contactStatus' = 'VERIFIED_EMAIL' THEN 'true' END) AS "email", COALESCE(e."evidenceJson"::jsonb->>'hasContactForm', e."evidenceJson"::jsonb#>>'{contactProvenance,hasContactForm}', CASE WHEN e."evidenceJson"::jsonb->>'contactStatus' = 'CONTACT_FORM_ONLY' THEN 'true' END) AS "form", COALESCE(e."evidenceJson"::jsonb->>'hasPublicPhone', e."evidenceJson"::jsonb#>>'{contactProvenance,hasPublicPhone}') AS "phone", COALESCE(e."evidenceJson"::jsonb->>'hasPublishedEmail', e."evidenceJson"::jsonb->>'publishedReviewEmail', e."evidenceJson"::jsonb#>>'{contactProvenance,hasPublishedEmail}') AS "reviewEmail",
              COALESCE(e."evidenceJson"::jsonb#>>'{contactProvenance,officialContactUrl}', e."evidenceJson"::jsonb->>'officialContactUrl') AS "contactUrl"
       , e."createdAt" AS created_at, e.id AS evidence_id
       FROM "SourcingCandidateEvidence" e CROSS JOIN LATERAL (
         SELECT regexp_replace(lower(substring(e."evidenceJson"::jsonb->>'sourceUrl' FROM '(?i)^https?://([a-z0-9.-]+)(?::[0-9]+)?(?:[/?#]|$)')), '^(www[0-9]*[.])|[.]$', '', 'g') AS host
       ) AS source_host
       WHERE source_host.host IS NOT NULL AND e."organizationId" = i."organizationId" AND e."enquiryId" = i."enquiryId" AND e."enquiryItemId" = i.id
         AND e.source IN ('SEARCH','SEARCH_CACHE') AND NOT e.qualified AND e."supplierName" <> 'search-provider'
         AND e."evidenceJson"::jsonb->>'reviewLead' = 'true'
         AND COALESCE(e.reason, '') !~* 'mismatch|conflict|blocked supplier|do.not.contact|excluded'
       ORDER BY source_host.host, e."createdAt" DESC, e.id DESC) AS distinct_host
       ORDER BY distinct_host.created_at DESC, distinct_host.evidence_id DESC LIMIT 5)
      UNION ALL
      (SELECT '', NULL::text, COALESCE(e."evidenceJson"::jsonb->>'status','FAILED'), false, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text
       FROM "SourcingCandidateEvidence" e
       WHERE e."organizationId" = i."organizationId" AND e."enquiryId" = i."enquiryId" AND e."enquiryItemId" = i.id
         AND e.source = 'SEARCH' AND e."supplierName" = 'search-provider'
       ORDER BY e."createdAt" DESC, e.id DESC LIMIT 1)
    ) AS hit
    WHERE i."organizationId" = ${organizationId} AND i."enquiryId" = ${enquiryId} AND i."retiredAt" IS NULL
  `;
  return rows;
}
