/**
 * Target safety for the E2E suites.
 *
 * The acceptance suite writes data, so it may not point at production. The
 * smoke suite is read-only and is the only one allowed to default to the
 * production origin.
 *
 * Only hostnames are ever compared or printed; URLs may contain credentials.
 */

const DEFAULT_PRODUCTION_APP_HOSTS = ["systems.zeeshstudios.in"];

export function productionAppHosts(): string[] {
  const configured = (process.env.PRODUCTION_APP_HOSTS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return configured.length > 0 ? configured : DEFAULT_PRODUCTION_APP_HOSTS;
}

function hostnameOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isProductionAppUrl(raw: string): boolean {
  const host = hostnameOf(raw);
  return host !== null && productionAppHosts().includes(host);
}

/**
 * Resolves the write-suite target, refusing a production host even when it was
 * requested explicitly. A blank value means "use the local default".
 */
export function writeSuiteTarget(raw: string | undefined, localDefault: string): string {
  const value = (raw ?? "").trim();
  if (!value) return localDefault;
  const host = hostnameOf(value);
  if (!host) {
    throw new Error(`TARGET_URL is not a valid URL. Use the local E2E server or an isolated staging origin.`);
  }
  if (isProductionAppUrl(value)) {
    throw new Error(
      `Refusing to run the write-capable acceptance suite against production (${host}). ` +
        "Use the local default, an isolated staging origin, or the read-only smoke config instead.",
    );
  }
  return value.replace(/\/+$/, "");
}
