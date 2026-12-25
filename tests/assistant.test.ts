import { describe, expect, it } from "vitest";

import { assistantPlanSchema } from "@/lib/assistant/plan";
import {
  ASSISTANT_TOOLS,
  assistantTool,
  assistantToolCatalog,
  requiresConfirmation,
  validateToolArguments,
} from "@/lib/assistant/tools";

describe("assistant tool registry", () => {
  it("has unique, documented tools with only the allowed categories", () => {
    const names = ASSISTANT_TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of ASSISTANT_TOOLS) {
      expect(tool.name).toMatch(/^[a-z][a-zA-Z]*\.[a-zA-Z]+$/);
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(20);
      expect(["READ", "WRITE", "CONSEQUENTIAL"]).toContain(tool.category);
    }
  });

  it("requires a confirmation preview for every consequential tool", () => {
    for (const tool of ASSISTANT_TOOLS.filter(requiresConfirmation)) {
      expect(tool.category).toBe("CONSEQUENTIAL");
      expect(typeof tool.preview).toBe("function");
    }
  });

  it("does not expose raw SQL, shell or secret-reading tools", () => {
    for (const tool of ASSISTANT_TOOLS) {
      expect(tool.name).not.toMatch(/sql|shell|secret|password|token/i);
      expect(tool.description).not.toMatch(/raw sql|shell command/i);
    }
  });

  it("looks tools up by exact name and refuses unknown names", () => {
    expect(assistantTool("enquiries.search")?.category).toBe("READ");
    expect(assistantTool("enquiries.deleteEverything")).toBeNull();
  });

  it("publishes a catalog without executable functions", () => {
    const catalog = assistantToolCatalog();
    expect(catalog).toHaveLength(ASSISTANT_TOOLS.length);
    for (const entry of catalog) {
      expect(entry).not.toHaveProperty("execute");
      expect(entry).toHaveProperty("requiresConfirmation");
    }
    expect(catalog.find((entry) => entry.name === "quotations.release")).toBeUndefined();
    expect(catalog.find((entry) => entry.name === "inventory.transfer")?.requiresConfirmation).toBe(true);
    expect(catalog.find((entry) => entry.name === "enquiries.search")?.requiresConfirmation).toBe(false);
  });
});

describe("assistant argument validation", () => {
  const search = assistantTool("enquiries.search")!;

  it("rejects a missing required argument", () => {
    const tool = assistantTool("enquiries.get")!;
    expect(validateToolArguments(tool, {})).toEqual({
      ok: false,
      error: '"reference" is required.',
    });
  });

  it("rejects unknown arguments and wrong types", () => {
    expect(validateToolArguments(search, { tenantId: "other" })).toEqual({
      ok: false,
      error: 'Unknown argument "tenantId".',
    });
    expect(validateToolArguments(search, { limit: "many" })).toMatchObject({ ok: false });
    expect(validateToolArguments(search, { limit: true })).toMatchObject({ ok: false });
  });

  it("rejects values outside an explicit enum", () => {
    expect(validateToolArguments(search, { status: "EVERYTHING" })).toEqual({
      ok: false,
      error:
        '"status" must be one of: NEW, EXTRACTING, NEEDS_REVIEW, READY, SOURCING, AWAITING_APPROVAL, APPROVED, QUOTED, CLOSED, REJECTED, IGNORED.',
    });
  });

  it("trims text and coerces numeric JSON strings without inferring other fields", () => {
    const validated = validateToolArguments(search, {
      query: "  MS 8.8  ",
      limit: "12",
      status: "READY",
    });
    expect(validated).toEqual({
      ok: true,
      args: { query: "MS 8.8", limit: 12, status: "READY" },
    });
  });
});

describe("assistant planner schema", () => {
  it("defaults a final reply with no actions", () => {
    expect(assistantPlanSchema.parse({ message: "Nothing needs attention." })).toEqual({
      message: "Nothing needs attention.",
      actions: [],
      done: false,
    });
  });

  it("accepts a bounded plan and rejects more than six actions", () => {
    const action = { tool: "enquiries.search", args: { status: "NEW" } };
    const parsed = assistantPlanSchema.parse({ actions: [action, action], done: true });
    expect(parsed.actions).toHaveLength(2);
    expect(
      assistantPlanSchema.safeParse({ actions: Array.from({ length: 7 }, () => action) }).success,
    ).toBe(false);
  });

  it("rejects an action without a tool name", () => {
    expect(assistantPlanSchema.safeParse({ actions: [{ args: {} }] }).success).toBe(false);
  });
});
