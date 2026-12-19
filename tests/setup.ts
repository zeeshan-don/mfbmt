// Keep this default identical to tests/global-setup.ts. A mismatch migrates
// one PostgreSQL instance and then runs the suite against another.
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5443/mfbmt_test?schema=public";
(process.env as Record<string, string>).NODE_ENV = "test";
process.env.AUTH_SECRET = "test-secret-value-not-for-production";
process.env.CREDENTIAL_ENCRYPTION_KEY = "test-encryption-key-not-for-production";
process.env.DEMO_MODE = "false";
process.env.SEED_DEMO_DATA = "false";
process.env.AI_PROVIDER = "none";
process.env.AI_API_KEY = "";
process.env.AI_GOVERNOR_ENABLED = "false";
process.env.AI_GOVERNOR_OPENAI_API_KEY = "";
process.env.WEB_SEARCH_PROVIDER = "none";
process.env.EMAIL_INTAKE_PROVIDER = "none";
process.env.EXCHANGE_RATE_PROVIDER = "none";
process.env.STORAGE_ROOT = "./storage-test";
process.env.STORAGE_DRIVER = "local";
process.env.APP_URL = "http://localhost:3000";
process.env.OCR_PROVIDER = "none";
process.env.AI_FOR_UNKNOWN_SENDERS = "false";
process.env.WHATSAPP_VERIFY_TOKEN = "test-verify-token";
process.env.QSTASH_CURRENT_SIGNING_KEY = "test-current-signing-key";
process.env.QSTASH_NEXT_SIGNING_KEY = "test-next-signing-key";
process.env.META_APP_SECRET = "test-app-secret";
process.env.META_APP_ID = "test-app-id";
process.env.INBOUND_EMAIL_SECRET = "test-inbound-secret";
process.env.INBOUND_EMAIL_ORGANIZATION_SLUG = "mfbmt";
