import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveSendMailbox: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("../src/lib/email/mailboxes", () => ({ resolveSendMailbox: mocks.resolveSendMailbox }));
vi.mock("../src/lib/email/send", () => ({ sendEmail: mocks.sendEmail }));

import {
  deliverThroughTransport,
  getRecordedTransportMessages,
  resetRecordedTransportMessages,
} from "../src/lib/unattended/transport";

const input = {
  kind: "CUSTOMER_QUOTE",
  mailboxRole: "SALES",
  to: "buyer@example.test",
  subject: "Quote",
  text: "Approved quote",
} as const;

describe("outbound pinned sender", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ARGUS_TRANSPORT", "recording");
    resetRecordedTransportMessages();
    mocks.resolveSendMailbox.mockResolvedValue({
      mode: "SPLIT",
      ok: true,
      role: "SALES",
      address: "sales-current@example.test",
    });
  });

  afterEach(() => vi.unstubAllEnvs());

  it("does not record a message approved for a different split sender", async () => {
    await expect(deliverThroughTransport({ ...input, from: "sales-prior@example.test" })).resolves.toMatchObject({
      outcome: "FAILED_SAFE",
      error: expect.stringMatching(/sender changed/i),
    });
    expect(getRecordedTransportMessages()).toEqual([]);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("does not attempt provider delivery when a split sender changes", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ARGUS_TRANSPORT", "live");
    await expect(deliverThroughTransport({ ...input, from: "sales-prior@example.test" })).resolves.toMatchObject({
      outcome: "FAILED_SAFE",
    });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("accepts the approved address without treating letter case as a rebind", async () => {
    await expect(deliverThroughTransport({
      ...input,
      from: " SALES-CURRENT@example.test ",
    })).resolves.toMatchObject({ outcome: "SENT" });
    expect(getRecordedTransportMessages()).toMatchObject([{ from: "sales-current@example.test" }]);
  });

  it("continues resolving split mail with no sender pin", async () => {
    await expect(deliverThroughTransport({ ...input, from: null })).resolves.toMatchObject({ outcome: "SENT" });
    expect(getRecordedTransportMessages()).toMatchObject([{ from: "sales-current@example.test" }]);
  });

  it("preserves caller-provided legacy sender behavior", async () => {
    mocks.resolveSendMailbox.mockResolvedValue({ mode: "LEGACY" });
    await expect(deliverThroughTransport({ ...input, from: "legacy@example.test" })).resolves.toMatchObject({
      outcome: "SENT",
    });
    expect(getRecordedTransportMessages()).toMatchObject([{ from: "legacy@example.test" }]);
  });
});
