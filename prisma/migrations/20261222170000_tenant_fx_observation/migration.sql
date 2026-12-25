-- The per-tenant key was introduced by 20261130140000_schema_index_alignment.
-- Preserve uniqueness within the tenant while allowing independent quotes at the same timestamp.
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS "ExchangeRate_organizationId_base_quote_fetchedAt_key"
  ON "public"."ExchangeRate" ("organizationId", "base", "quote", "fetchedAt");
DROP INDEX IF EXISTS "public"."ExchangeRate_base_quote_fetchedAt_key";
COMMIT;
