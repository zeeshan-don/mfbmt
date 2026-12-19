// Demo seeding and the Playwright webserver must resolve stored object keys
// against the same isolated local storage. Never inherit a deployed adapter.
export const E2E_STORAGE_ENV = {
  STORAGE_DRIVER: "local",
  STORAGE_ROOT: "./tmp-verify/e2e-storage",
} as const;
