// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginStorage } from "../plugin-api";
import { RecordingGapNotice } from "./RecordingGapNotice";

function context(kv = new Map<string, unknown>()) {
  const storage: PluginStorage = {
    has: (key) => kv.has(key),
    get: <T,>(key: string, fallback?: T): T | undefined => kv.has(key) ? kv.get(key) as T : fallback,
    set: vi.fn(async (key, value) => { kv.set(key, value); }),
    delete: async (key) => { kv.delete(key); },
    keys: () => [...kv.keys()],
    clear: async () => { kv.clear(); },
  };
  return { storage, fail: vi.fn() } satisfies Pick<PluginContext, "storage" | "fail">;
}

const lane = { gateway: "http://gateway", agentId: "agent-A", sessionId: "session-A" };
const defaults = { active: true, lane, gaps: ["gap-A"] };
beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("RecordingGapNotice", () => {
  it("expires at eight seconds and does not replay on rerender or fresh storage facade", async () => {
    const kv = new Map<string, unknown>();
    const ctx = context(kv);
    const view = render(<RecordingGapNotice ctx={ctx} {...defaults} />);
    expect(screen.getByRole("status").textContent).toContain("Some earlier output may be missing");
    await act(() => vi.advanceTimersByTimeAsync(7_999));
    expect(screen.getByRole("status")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.queryByRole("status")).toBeNull();
    view.rerender(<RecordingGapNotice ctx={ctx} {...defaults} gaps={["gap-A"]} />);
    expect(screen.queryByRole("status")).toBeNull();
    view.unmount();
    render(<RecordingGapNotice ctx={context(kv)} {...defaults} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(kv.size).toBe(1);
  });

  it("can be dismissed before expiry without replay on remount", () => {
    const ctx = context();
    const view = render(<RecordingGapNotice ctx={ctx} {...defaults} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss history gap notice" }));
    expect(screen.queryByRole("status")).toBeNull();
    view.unmount();
    render(<RecordingGapNotice ctx={ctx} {...defaults} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("notifies for distinct gaps and exact gateway, agent and session lanes", () => {
    const ctx = context();
    const view = render(<RecordingGapNotice ctx={ctx} {...defaults} />);
    const dismiss = () => fireEvent.click(screen.getByRole("button", { name: "Dismiss history gap notice" }));
    dismiss();
    view.rerender(<RecordingGapNotice ctx={ctx} {...defaults} gaps={["gap-A", "gap-B"]} />);
    dismiss();
    for (const other of [
      { ...lane, gateway: "http://other" }, { ...lane, agentId: "agent-B" }, { ...lane, sessionId: "session-B" },
    ]) {
      view.rerender(<RecordingGapNotice ctx={ctx} {...defaults} lane={other} />);
      dismiss();
    }
    expect(ctx.storage.set).toHaveBeenCalledTimes(5);
  });

  it("does not consume inactive or unresolved notices", () => {
    const ctx = context();
    const view = render(<RecordingGapNotice ctx={ctx} {...defaults} active={false} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(ctx.storage.set).not.toHaveBeenCalled();
    view.rerender(<RecordingGapNotice ctx={ctx} {...defaults} lane={null} />);
    expect(ctx.storage.set).not.toHaveBeenCalled();
    view.rerender(<RecordingGapNotice ctx={ctx} {...defaults} lane={{ ...lane, gateway: "" }} />);
    expect(ctx.storage.set).not.toHaveBeenCalled();
    view.rerender(<RecordingGapNotice ctx={ctx} {...defaults} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(ctx.storage.set).toHaveBeenCalledOnce();
  });

  it("does not duplicate or lose the notice under StrictMode and simultaneous panes", async () => {
    const ctx = context();
    // Delay persistence to prove that concurrent panes do not depend on the write finishing.
    let persist!: () => void;
    vi.mocked(ctx.storage.set).mockImplementation(() => new Promise<void>((resolve) => { persist = resolve; }));
    render(<StrictMode>
      <RecordingGapNotice ctx={ctx} {...defaults} />
      <RecordingGapNotice ctx={ctx} {...defaults} />
    </StrictMode>);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(ctx.storage.set).toHaveBeenCalledOnce();
    await act(async () => persist());
    await act(() => vi.advanceTimersByTimeAsync(8_000));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("reports a rejected write once, expires, and retries only with a fresh storage facade", async () => {
    const kv = new Map<string, unknown>();
    const ctx = context(kv);
    const failure = new Error("storage unavailable");
    vi.mocked(ctx.storage.set).mockRejectedValue(failure);
    const view = render(<StrictMode><RecordingGapNotice ctx={ctx} {...defaults} /></StrictMode>);
    await act(async () => {});
    expect(ctx.fail).toHaveBeenCalledExactlyOnceWith("nexus.recording_gap_notice", failure);
    expect(screen.getByRole("status")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(8_000));
    expect(screen.queryByRole("status")).toBeNull();
    view.unmount();
    render(<RecordingGapNotice ctx={context(kv)} {...defaults} />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("does not consume a new gap supplied while inactive", () => {
    const ctx = context();
    const view = render(<RecordingGapNotice ctx={ctx} {...defaults} />);
    view.rerender(<RecordingGapNotice ctx={ctx} {...defaults} active={false} gaps={["gap-B"]} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(ctx.storage.set).toHaveBeenCalledOnce();
    view.rerender(<RecordingGapNotice ctx={ctx} {...defaults} gaps={["gap-B"]} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(ctx.storage.set).toHaveBeenCalledTimes(2);
  });
});
