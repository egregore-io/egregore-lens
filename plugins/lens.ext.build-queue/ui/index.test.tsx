// @vitest-environment jsdom
import type { PluginContext } from "@lens/plugin";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Runs } from "./index";

afterEach(() => { cleanup(); vi.useRealTimers(); });

it("projects only the compact label and stops refreshing it when the run list opens", async () => {
  vi.useFakeTimers();
  const invoke = vi.fn().mockResolvedValueOnce({ chip: {
    kind: "build_run", label: "Build PASSED · 23/23 · @ abcd1234", openCommand: "not for display",
  } }).mockResolvedValue({ runs: [], truncated: false });
  const backend = { invoke } as unknown as PluginContext["backend"];
  const view = render(<Runs compact ticket="T-1" backend={backend} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(invoke.mock.calls).toEqual([["chip", { ticket: "T-1" }, { read: true }]]);
  expect(view.container.textContent).toBe("Build PASSED · 23/23 · @ abcd1234");
  view.rerender(<Runs key="full" ticket="T-1" backend={backend} />);
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(screen.getByText("No recent builds linked to T-1.")).toBeTruthy();
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["chip", "runs", "runs"]);
});

it("shows nothing without a build and ignores the old ticket's late response", async () => {
  let resolve!: (value: unknown) => void;
  const invoke = vi.fn().mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce({ chip: null });
  const backend = { invoke } as unknown as PluginContext["backend"];
  const row = (ticket: string) => <Runs compact key={ticket} ticket={ticket} backend={backend} />;
  const view = render(row("T-1"));
  view.rerender(row("T-2"));
  await act(async () => resolve({ chip: { kind: "build_run", label: "Build FAILED" } }));
  expect(view.container.innerHTML).toBe("");
});
