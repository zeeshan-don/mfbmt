import { afterEach, beforeEach } from "vitest";
import { env } from "../src/lib/env";

// Only for suites that replace every transport they exercise. The offline
// integration runner must still preload its independent socket fence.
export function useExactMockOutboundRecipients(...recipients: string[]) {
  const exactFixtureRecipient = /^(?:[a-z0-9][a-z0-9._+-]*@example\.test|120255501[0-9]{2})$/;
  if (recipients.length === 0 || recipients.some((recipient) => !exactFixtureRecipient.test(recipient))) {
    throw new Error("Mocked transport suites must name exact reserved fixture recipients");
  }
  const allowlist = recipients.join(",");
  let previous: Pick<typeof env, "E2E_OUTBOUND_MODE" | "E2E_OUTBOUND_ALLOWLIST"> | undefined;
  beforeEach(() => {
    if (process.env.NODE_ENV !== "test") throw new Error("Fixture recipient scope is test-only");
    previous = { E2E_OUTBOUND_MODE: env.E2E_OUTBOUND_MODE, E2E_OUTBOUND_ALLOWLIST: env.E2E_OUTBOUND_ALLOWLIST };
    Object.assign(env, { E2E_OUTBOUND_MODE: "allowlist", E2E_OUTBOUND_ALLOWLIST: allowlist });
  });
  afterEach(() => {
    if (previous) Object.assign(env, previous);
    previous = undefined;
  });
}
