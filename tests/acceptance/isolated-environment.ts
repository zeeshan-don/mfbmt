export function assertIsolatedTestEnvironment() {
  const url = process.env.DATABASE_URL ?? "";
  const parsed = new URL(url);
  if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) {
    throw new Error("Refusing to run acceptance against a non-local database.");
  }
  if (!/e2e/i.test(parsed.pathname) && !/test/i.test(parsed.pathname)) {
    throw new Error("Refusing to run acceptance: database name must be an isolated test/e2e database.");
  }
  if (process.env.NODE_ENV !== "test" || process.env.ARGUS_TRANSPORT !== "recording" || !process.env.NODE_OPTIONS?.includes("integration-net-fence")) {
    throw new Error("The isolated test environment, recording transport and network fence are all required for acceptance runs.");
  }
}
