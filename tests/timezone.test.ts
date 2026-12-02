import { describe, expect, it } from "vitest";
import { formatDateTime, formatTime } from "../src/lib/format";
import { isSupportedTimezone, resolveTimezone } from "../src/lib/timezones";

describe("business time zone display", () => {
  const utcHeartbeat = "2026-12-02T15:50:23.824Z";

  it("renders the same UTC instant in UAE and India time", () => {
    expect(formatTime(utcHeartbeat, "Asia/Dubai")).toBe("19:50");
    expect(formatTime(utcHeartbeat, "Asia/Kolkata")).toBe("21:20");
    expect(formatDateTime(utcHeartbeat, "Asia/Kolkata")).toContain("21:20");
  });

  it("accepts only the supported zones and falls back to UAE", () => {
    expect(isSupportedTimezone("Asia/Dubai")).toBe(true);
    expect(isSupportedTimezone("Asia/Kolkata")).toBe(true);
    expect(isSupportedTimezone("UTC")).toBe(false);
    expect(resolveTimezone("Mars/Olympus")).toBe("Asia/Dubai");
  });
});
