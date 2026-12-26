#!/usr/bin/env tsx
import { assertIsolatedDatabaseUrl } from "./safety";

// Deliberately no database client or historical execution fixture.
try {
  assertIsolatedDatabaseUrl(process.env.DATABASE_URL ?? "", "research workflow fixture");
  throw new Error("Historical research execution is retired. Use the native procurement acceptance tests.");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
