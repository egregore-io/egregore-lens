// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { dataLoggingBuildEnabled, logData, recentData, traceData } from "./dataLog";
import { setLogging } from "./devLogging";

// vitest runs with import.meta.env.DEV === true, so logging is active by default.
// Each test re-enables to undo any prior setLogging(false).
beforeEach(() => {
  setLogging(true);
});

describe("logData", () => {
  it("records a moving datum with direction, channel, corr and seq", () => {
    logData("agui:TEXT_MESSAGE_CONTENT", "recv", { delta: "hi" }, {
      corr: "sess-1",
      seq: 7,
    });
    const last = recentData(1)[0];
    expect(last).toBeDefined();
    expect(last!.dir).toBe("recv");
    expect(last!.channel).toBe("agui:TEXT_MESSAGE_CONTENT");
    expect(last!.corr).toBe("sess-1");
    expect(last!.seq).toBe(7);
    expect(last!.payload).toEqual({ delta: "hi" });
    expect(typeof last!.t).toBe("number");
    expect(typeof last!.mono).toBe("number");
    expect(last!.at).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}$/);
  });

  it("traces one correlation id end-to-end in capture order", () => {
    logData("send", "send", { text: "q" }, { corr: "trace-me" });
    logData("agui:RUN_STARTED", "recv", {}, { corr: "other" });
    logData("agui:TEXT_MESSAGE_CONTENT", "recv", { delta: "a" }, { corr: "trace-me" });
    logData("pact", "hydrate", { rows: 3 }, { corr: "trace-me" });

    const trace = traceData("trace-me");
    expect(trace.map((e) => e.dir)).toEqual(["send", "recv", "hydrate"]);
  });

  it("only resolves a thunk payload when logging is enabled", () => {
    const build = vi.fn(() => ({ heavy: true }));
    logData("send", "send", build);
    expect(build).toHaveBeenCalledTimes(1);

    setLogging(false);
    logData("send", "send", build);
    expect(build).toHaveBeenCalledTimes(1); // not called again — short-circuited
  });

  it("drops nothing into the ring while disabled", () => {
    setLogging(false);
    const before = recentData(1)[0];
    logData("send", "drop", { ignored: true }, { corr: "disabled" });
    const after = recentData(1)[0];
    expect(after).toBe(before); // ring unchanged
    expect(traceData("disabled")).toHaveLength(0);
  });

  it("data log env gate can disable dev persistence and capture for performance tests", () => {
    expect(dataLoggingBuildEnabled({ DEV: false })).toBe(false);
    expect(dataLoggingBuildEnabled({ DEV: false, VITE_LENS_PRESERVE_LOGGING: "1" })).toBe(true);
    expect(dataLoggingBuildEnabled({ DEV: true })).toBe(true);
    expect(dataLoggingBuildEnabled({ DEV: true, VITE_LENS_DATA_LOGS: "off" })).toBe(false);
    expect(dataLoggingBuildEnabled({ DEV: true, VITE_LENS_DEV_LOGS: "false" })).toBe(false);
    expect(
      dataLoggingBuildEnabled({
        DEV: false,
        VITE_LENS_PRESERVE_LOGGING: "1",
        VITE_LENS_DEV_LOGS: "false",
      }),
    ).toBe(false);
  });
});
