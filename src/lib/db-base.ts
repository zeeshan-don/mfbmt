import "./load-env";
import { PrismaClient } from "@prisma/client";

/**
 * Unscoped Prisma client.
 *
 * Use this only where the tenant is not yet known or where a system operation
 * legitimately spans tenants: sign-in/session lookup, webhook routing by
 * provider phone-number id, OAuth state resolution, the worker claiming a job,
 * and provisioning scripts. Tenant-facing code must use `db` from ./db so the
 * organization filter is applied automatically.
 */
/**
 * Bounded connection waits.
 *
 * The production database is a Neon endpoint that can be suspended when idle,
 * so the first connection after a quiet period has to wake the compute. Without
 * an explicit cap a stalled TCP/TLS handshake waits on the driver's own default
 * and the request never settles: the page streams its loading skeleton and the
 * suspended boundary is never resolved. A finite connect timeout turns that
 * into a real, retryable error the app can show.
 *
 * Only applied when the operator has not set them, and never to a non-URL value.
 */
export function withConnectionTimeouts(url: string | undefined): string | undefined {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.has("connect_timeout")) parsed.searchParams.set("connect_timeout", "10");
    if (!parsed.searchParams.has("pool_timeout")) parsed.searchParams.set("pool_timeout", "20");
    return parsed.toString();
  } catch {
    return url;
  }
}

const globalForPrisma = globalThis as unknown as { prismaRaw?: PrismaClient };

export const rawDb =
  globalForPrisma.prismaRaw ??
  new PrismaClient({
    datasourceUrl: withConnectionTimeouts(process.env.DATABASE_URL),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    // Commercial lifecycle writes (receipt, dispatch, invoice, payment, closure)
    // recompute order status inside one interactive transaction. Over a pooled
    // remote database that reads/writes can exceed Prisma's 5s default, which
    // surfaced as P2028 and a 500 on goods receipt.
    transactionOptions: { maxWait: 10_000, timeout: 20_000 },
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prismaRaw = rawDb;
