// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EXPERIMENTAL_SETTINGS,
  writeExperimentalSettings,
} from "@/stores/workbench/appChrome/experimentalSettings";
import { useDesignRun } from "./useDesignRun";
import { sampleRun } from "./designRunTestRun";

const run = vi.fn(async () => ({ manifest: sampleRun, root: "/w/nexus-mockups", warning: null }));
const runtime = { comments: { review: { run } } };
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => runtime }));

afterEach(() => {
  cleanup();
  writeExperimentalSettings(DEFAULT_EXPERIMENTAL_SETTINGS);
  window.localStorage.clear();
  run.mockClear();
});

describe("useDesignRun reader switch (8.1 rollback)", () => {
  it("reads the run when on, falls back to legacy review when off, and reads it again when back on", async () => {
    const { result } = renderHook(() => useDesignRun("/w/nexus-mockups/design-run.json"));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    act(() => writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, designRuns: false }));
    await waitFor(() => expect(result.current.status).toBe("legacy"));
    const calls = run.mock.calls.length;
    act(() => writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, designRuns: true }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(run.mock.calls.length).toBeGreaterThan(calls);
  });

  it("never shows another path's legacy result for a new path", async () => {
    const { result, rerender } = renderHook(({ p }) => useDesignRun(p), { initialProps: { p: null as string | null } });
    await waitFor(() => expect(result.current.status).toBe("legacy"));
    rerender({ p: "/w/nexus-mockups/design-run.json" });
    expect(result.current.status).toBe("probing");
    await waitFor(() => expect(result.current.status).toBe("ready"));
  });
});
