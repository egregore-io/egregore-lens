import { describe, expect, it } from "vitest";
import { formatRelativeTime } from "./relativeTime";

describe("formatRelativeTime", () => {
  const now = Date.UTC(2026, 0, 10, 12, 0, 0);

  it("formats compact now, minute, hour, and day labels", () => {
    expect(formatRelativeTime(now - 30_000, { now })).toBe("now");
    expect(formatRelativeTime(now - 2 * 60_000, { now })).toBe("2m");
    expect(formatRelativeTime(now - 3 * 3_600_000, { now })).toBe("3h");
    expect(formatRelativeTime(now - 4 * 86_400_000, { now })).toBe("4d");
  });

  it("uses a locale date fallback after the configured day window", () => {
    const timestamp = now - 8 * 86_400_000;

    expect(formatRelativeTime(timestamp, { now, dateFallbackAfterDays: 7 })).toBe(
      new Date(timestamp).toLocaleDateString(),
    );
  });

  it("lets callers preserve existing invalid and missing fallbacks", () => {
    expect(
      formatRelativeTime("not-a-date", {
        invalidFallback: (value) => String(value),
        now,
      }),
    ).toBe("not-a-date");
    expect(
      formatRelativeTime(0, {
        missingFallback: "--",
        now,
        treatZeroAsMissing: true,
      }),
    ).toBe("--");
  });
});
