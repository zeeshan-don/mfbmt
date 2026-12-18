import { beforeEach, describe, expect, it, vi } from "vitest";
import { discoverEnquiryLines } from "../src/lib/unattended/discovery";

const mock = vi.hoisted(() => ({
  policy: vi.fn(), enquiry: vi.fn(), records: vi.fn(), upsert: vi.fn(), update: vi.fn(),
  updateMany: vi.fn(), event: vi.fn(), excluded: vi.fn(),
}));
vi.mock("../src/lib/db", () => ({ db: {
  sourcingPolicy: { findFirst: mock.policy },
  enquiry: { findUnique: mock.enquiry },
  enquiryItem: { findMany: mock.records },
  sourcingDiscoveryLine: { upsert: mock.upsert, update: mock.update, updateMany: mock.updateMany },
  sourcingEvent: { create: mock.event },
  excludedContact: { findMany: mock.excluded },
} }));

const items = ["unselected", "selected", "outside", "unselected-outside"].map((id, index) => ({
  id, lineNo: index + 1, description: id, reviewStatus: "NEEDS_CLARIFICATION",
  missingFields: '["quantity"]', quantity: null, unit: "pcs",
}));

beforeEach(() => {
  vi.resetAllMocks();
  mock.policy.mockResolvedValue({ maxItemsPerEnquiry: 2 });
  mock.enquiry.mockResolvedValue({ id: "enquiry", items });
  mock.records.mockResolvedValue([{ id: "selected" }]);
  mock.excluded.mockResolvedValue([]);
});

describe("scoped unattended discovery", () => {
  it("touches only the chosen eligible line and never bypasses the original cap", async () => {
    const result = await discoverEnquiryLines("enquiry", {
      lineIds: ["selected", "outside", "selected", "not-this-enquiry"], maxItemsOverride: 10,
    });
    expect(result.lines.map((line) => line.enquiryItemId)).toEqual(["selected"]);
    expect(result.unprocessed.map((line) => line.enquiryItemId)).toEqual(["outside"]);
    expect(mock.records).toHaveBeenCalledWith(expect.objectContaining({
      where: { enquiryId: "enquiry", retiredAt: null, id: { in: ["selected"] } },
    }));
    expect(mock.upsert).toHaveBeenCalledOnce();
    expect(mock.update).toHaveBeenCalledOnce();
    expect(mock.updateMany).not.toHaveBeenCalled();
    expect(mock.upsert.mock.calls[0][0].create.enquiryItemId).toBe("selected");
    expect(mock.update.mock.calls[0][0].where.enquiryId_enquiryItemId.enquiryItemId).toBe("selected");
  });

  it("does not create or change records or events when the selection is empty or unmatched", async () => {
    for (const lineIds of [[], ["elsewhere"]]) {
      expect(await discoverEnquiryLines("enquiry", { lineIds })).toEqual({
        lines: [], capBound: false, unprocessed: [],
      });
    }
    expect(mock.upsert).not.toHaveBeenCalled();
    expect(mock.update).not.toHaveBeenCalled();
    expect(mock.updateMany).not.toHaveBeenCalled();
    expect(mock.event).not.toHaveBeenCalled();
  });
});
