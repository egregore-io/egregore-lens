// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  recentRendererEvents,
  rendererLoggingBuildEnabled,
  shouldCaptureConsoleMessage,
  logRendererEvent,
} from "./rendererLog";

describe("rendererLog", () => {
  it("renderer log env gate can disable dev capture for performance tests", () => {
    expect(rendererLoggingBuildEnabled({ DEV: false })).toBe(false);
    expect(rendererLoggingBuildEnabled({ DEV: false, VITE_LENS_PRESERVE_LOGGING: "1" })).toBe(true);
    expect(rendererLoggingBuildEnabled({ DEV: true })).toBe(true);
    expect(rendererLoggingBuildEnabled({ DEV: true, VITE_LENS_RENDERER_LOGS: "0" })).toBe(false);
    expect(rendererLoggingBuildEnabled({ DEV: true, VITE_LENS_DEV_LOGS: "off" })).toBe(false);
    expect(
      rendererLoggingBuildEnabled({
        DEV: false,
        VITE_LENS_PRESERVE_LOGGING: "1",
        VITE_LENS_RENDERER_LOGS: "0",
      }),
    ).toBe(false);
  });

  it("skips console messages that are already persisted by structured sources", () => {
    expect(shouldCaptureConsoleMessage("[lens:data] 10:02 recv/agui", "debug")).toBe(false);
    expect(shouldCaptureConsoleMessage("[lens:ix] 10:02 click", "info")).toBe(false);
    expect(shouldCaptureConsoleMessage("[lens-workspace] hydrate:start", "warn")).toBe(false);
    expect(shouldCaptureConsoleMessage("[profiles] saved current profile", "info")).toBe(true);
  });

  it("records explicit renderer events into the ring", () => {
    logRendererEvent("WARN", "lens.layout", "slot lock forced closed", {
      session_id: "s1",
      details: { region: "bottom" },
    });

    const last = recentRendererEvents(1)[0];
    expect(last).toBeDefined();
    expect(last!.level).toBe("WARN");
    expect(last!.component).toBe("lens.layout");
    expect(last!.message).toBe("slot lock forced closed");
    expect(last!.session_id).toBe("s1");
  });
});
