import { describe, expect, it } from "vitest";
import { formatDuration } from "./duration";

describe("formatDuration", () => {
  it("formats elapsed second counters with zero minutes", () => {
    expect(formatDuration(0)).toBe("0m 0s");
    expect(formatDuration(5)).toBe("0m 5s");
    expect(formatDuration(65)).toBe("1m 5s");
  });

  it("can compact under-minute durations for receipts", () => {
    expect(formatDuration(45, { underMinute: "seconds" })).toBe("45s");
    expect(formatDuration(90, { underMinute: "seconds" })).toBe("1m 30s");
  });

  it("formats millisecond durations with sub-second copy", () => {
    expect(
      formatDuration(999, {
        inputUnit: "milliseconds",
        subSecondLabel: "<1s",
        underMinute: "seconds",
      }),
    ).toBe("<1s");
    expect(
      formatDuration(61_000, {
        inputUnit: "milliseconds",
        underMinute: "seconds",
      }),
    ).toBe("1m 1s");
  });

  it("formats waits of an hour or more in hours and minutes", () => {
    expect(formatDuration(3599, { underMinute: "seconds" })).toBe("59m 59s");
    expect(formatDuration(3600, { underMinute: "seconds" })).toBe("1h 0m");
    expect(formatDuration(3665, { underMinute: "seconds" })).toBe("1h 1m");
    expect(
      formatDuration(77_724_000, {
        inputUnit: "milliseconds",
        underMinute: "seconds",
      }),
    ).toBe("21h 35m");
  });
});
