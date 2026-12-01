import { expect, test } from "@playwright/test";

/**
 * Read-only production smoke checks. Nothing here writes, signs in or touches
 * the database. Add assertions only if the request is a safe GET.
 */
test.describe("read-only deployment smoke", () => {
  test("login page renders without an application error", async ({ request }) => {
    const response = await request.get("/login");
    expect(response.status()).toBe(200);
    const body = await response.text();
    expect(body).not.toContain("Application error");
    expect(body).not.toMatch(/Digest:\s*\d+/);
  });

  test("dashboard route answers without a server error", async ({ request }) => {
    // Unauthenticated visitors are redirected; the failure mode we guard
    // against is a 500 from a broken query on the dashboard route.
    const response = await request.get("/", { maxRedirects: 0 });
    expect(response.status()).toBeLessThan(400);
    const body = await response.text();
    expect(body).not.toContain("Application error");
    expect(body).not.toMatch(/Digest:\s*\d+/);
  });

  test("health endpoint reports database reachability", async ({ request }) => {
    const response = await request.get("/api/health");
    expect([200, 503]).toContain(response.status());
    const body = (await response.json()) as { status: string; checks?: Record<string, string> };
    expect(["ok", "degraded", "unhealthy"]).toContain(body.status);
    expect(body.checks?.database).toBe("reachable");
    // Never leak credentials through a health payload.
    expect(JSON.stringify(body)).not.toMatch(/postgres(ql)?:\/\//i);
  });
});
