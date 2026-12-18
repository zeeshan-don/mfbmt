import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { sha256 } from "../crypto";
import { rawDb } from "../db-base";
import { currentTenant, getTenantContext } from "../tenant";

type WorkKind = "PROVIDER_SEARCH" | "QUICK_PAGE" | "PUBLIC_PAGE" | "RESEARCH_PAGE" | "PAGE_AI" | "QUERY_AI" | "COMPARE_AI" | "PRICE_HISTORY_REVIEW";
type SharedResult<T> = { value: T; reused: boolean };

export const DISCOVERY_TTL_MS = 48 * 60 * 60 * 1_000;
export const PAGE_TTL_MS = 24 * 60 * 60 * 1_000;
const LEASE_MS = 90_000;
const MAX_WAIT_MS = 120_000;
const LEASE_KIND = "SOURCING_LEASE";

export function sourcingWorkKey(kind: WorkKind, request: unknown): string {
  return sha256(JSON.stringify(["sourcing-v1", kind, request]));
}

/** Ignore fragments, which are never sent in HTTP, and keep all query parameters. */
export function supplierResourceKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url;
  }
}

/**
 * Share only reusable evidence, never an enquiry, commercial decision or budget
 * reservation. Use the existing tenant-scoped cache as a durable lease across
 * workers. The original fetch runs outside the database transaction.
 */
export async function reuseSourcingWork<T>(
  kind: WorkKind,
  request: unknown,
  work: () => Promise<T>,
  retentionMs: (value: T) => number,
): Promise<SharedResult<T>> {
  const runLocally = async (): Promise<SharedResult<T>> => ({ value: await work(), reused: false });
  // Adapter unit tests without an explicit tenant use disposable provider mocks.
  if (process.env.NODE_ENV === "test" && !getTenantContext()) return runLocally();
  const tenant = await currentTenant().catch(() => null);
  if (!tenant) return runLocally();

  const organizationId = tenant.organizationId;
  const cacheKey = sourcingWorkKey(kind, request);
  const owner = randomUUID();
  const deadline = Date.now() + MAX_WAIT_MS;
  const lease = { organizationId, cacheKey, kind: LEASE_KIND, payloadJson: owner };
  for (;;) {
    let acquired: number;
    try {
      const row = await rawDb.searchCache.findUnique({
        where: { organizationId_cacheKey: { organizationId, cacheKey } },
        select: { kind: true, payloadJson: true, expiresAt: true },
      });
      if (row && row.expiresAt.getTime() > Date.now() && row.kind === kind) {
        return { value: JSON.parse(row.payloadJson) as T, reused: true };
      }
      acquired = row && row.expiresAt.getTime() > Date.now() ? 0 : await rawDb.$executeRaw`
        INSERT INTO "SearchCache" ("id", "organizationId", "cacheKey", "kind", "payloadJson", "fetchedAt", "expiresAt")
        VALUES (${owner}, ${organizationId}, ${cacheKey}, ${LEASE_KIND}, ${owner},
                CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + ${LEASE_MS} * interval '1 millisecond')
        ON CONFLICT ("organizationId", "cacheKey") DO UPDATE
        SET "kind" = EXCLUDED."kind", "payloadJson" = EXCLUDED."payloadJson",
            "fetchedAt" = EXCLUDED."fetchedAt", "expiresAt" = EXCLUDED."expiresAt"
        WHERE "SearchCache"."expiresAt" <= CURRENT_TIMESTAMP
      `;
    } catch {
      // Storage trouble must not hide supplier results. The normal provider
      // budget check still runs inside work on this path.
      return runLocally();
    }

    if (acquired) break;
    if (Date.now() >= deadline) return runLocally();
    await wait(300 + Math.floor(Math.random() * 200));
  }

  const heartbeat = setInterval(() => {
    void rawDb.searchCache.updateMany({
      where: lease,
      data: { expiresAt: new Date(Date.now() + LEASE_MS) },
    }).catch(() => undefined);
  }, LEASE_MS / 3);
  heartbeat.unref();
  let published = false;
  try {
    const value = await work();
    const ttl = retentionMs(value);
    if (ttl > 0) {
      const update = await rawDb.searchCache.updateMany({
        where: lease,
        data: { kind, payloadJson: JSON.stringify(value), fetchedAt: new Date(), expiresAt: new Date(Date.now() + ttl) },
      }).catch(() => null);
      published = update?.count === 1;
    }
    return { value, reused: false };
  } finally {
    clearInterval(heartbeat);
    // The owner check also fences a stale worker after its lease was reclaimed.
    if (!published) await rawDb.searchCache.deleteMany({ where: lease }).catch(() => undefined);
  }
}
