// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recentDmMessages, useDmPreview } from "./dmPreview";
import type { NexusUi } from "./runtime";

afterEach(cleanup);

function fakeUi(invoke: (...args: unknown[]) => Promise<unknown>) {
  let revisions: Record<string, number> = {};
  const listeners = new Set<() => void>();
  const ui = {
    store: {
      getSnapshot: () => ({ conversationRevisions: revisions }),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    ctx: { backend: { invoke: vi.fn(invoke) } },
  } as unknown as NexusUi;
  const bump = (key: string) => {
    revisions = { ...revisions, [key]: (revisions[key] ?? 0) + 1 };
    for (const listener of listeners) listener();
  };
  return { ui, bump };
}

describe("DM previews", () => {
  it("keeps the newest readable messages, oldest first, without blanks or repeats", () => {
    expect(
      recentDmMessages([
        { messageId: "a", from: "principal", when: 1, body: "one" },
        { messageId: "b", from: "designer", when: 3, body: "  " },
        { messageId: "c", from: "designer", when: 4, body: "four" },
        { messageId: "c", from: "designer", when: 4, body: "four" },
        { messageId: "d", from: "principal", when: 2, body: "two" },
        { from: 7, when: 9, body: "bad" },
      ]).map((m) => m.body),
    ).toEqual(["two", "four"]);
  });

  it("reads dm_history for the agent on its Gateway and re-reads when a DM lands", async () => {
    const { ui, bump } = fakeUi(async () => ({ entries: [{ messageId: "x", from: "designer", when: 5, body: "hi" }] }));
    const { result } = renderHook(() => useDmPreview(ui, { name: "designer", enabled: true, gatewayUrl: "http://gw" }));
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(ui.ctx.backend.invoke).toHaveBeenCalledWith("dm_history", { name: "designer", limit: 6, expectedGatewayUrl: "http://gw" }, { read: true });
    act(() => bump("dm:other"));
    expect(ui.ctx.backend.invoke).toHaveBeenCalledTimes(1);
    act(() => bump("dm:designer"));
    await waitFor(() => expect(ui.ctx.backend.invoke).toHaveBeenCalledTimes(2));
  });

  it("starts B from loading, never A's rows, and keeps rows across a new-DM re-read", async () => {
    let release: ((v: unknown) => void) | null = null;
    const { ui, bump } = fakeUi(async (_verb, args) => {
      const name = (args as { name: string }).name;
      if (name === "b") return new Promise((resolve) => (release = resolve));
      return { entries: [{ messageId: "a1", from: "a", when: 1, body: "from A" }] };
    });
    const { result, rerender } = renderHook(({ name }) => useDmPreview(ui, { name, enabled: true, gatewayUrl: "http://gw" }), {
      initialProps: { name: "a" },
    });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    act(() => bump("dm:a"));
    expect(result.current.state).toBe("ready");
    rerender({ name: "b" });
    expect(result.current.state).toBe("loading");
    await act(async () => release?.({ entries: [] }));
    await waitFor(() => expect(result.current).toEqual({ state: "ready", messages: [] }));
  });

  it("is unavailable, not a placeholder, when it cannot read", async () => {
    const { ui } = fakeUi(async () => {
      throw new Error("refused");
    });
    const off = renderHook(() => useDmPreview(ui, { name: "designer", enabled: false, gatewayUrl: "http://gw" }));
    expect(off.result.current.state).toBe("unavailable");
    expect(ui.ctx.backend.invoke).not.toHaveBeenCalled();
    const on = renderHook(() => useDmPreview(ui, { name: "designer", enabled: true, gatewayUrl: "http://gw" }));
    await waitFor(() => expect(on.result.current.state).toBe("unavailable"));
  });

  it("reuses cached DM preview on A -> B -> A return switch with zero extra dm_history RPCs", async () => {
    const { ui, bump } = fakeUi(async (_verb, args) => {
      const name = (args as { name: string }).name;
      return { entries: [{ messageId: `${name}-1`, from: name, when: 10, body: `hello from ${name}` }] };
    });
    const { result, rerender } = renderHook(
      ({ name }) => useDmPreview(ui, { name, enabled: true, gatewayUrl: "http://gw" }),
      { initialProps: { name: "a" } },
    );
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(ui.ctx.backend.invoke).toHaveBeenCalledTimes(1);

    rerender({ name: "b" });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(ui.ctx.backend.invoke).toHaveBeenCalledTimes(2);

    // Return to A with unchanged revision -> instant ready from cache, 0 extra RPCs.
    rerender({ name: "a" });
    expect(result.current).toEqual({
      state: "ready",
      messages: [expect.objectContaining({ body: "hello from a" })],
    });
    expect(ui.ctx.backend.invoke).toHaveBeenCalledTimes(2);

    // A push revision bump invalidates and re-reads once.
    act(() => bump("dm:a"));
    await waitFor(() => expect(ui.ctx.backend.invoke).toHaveBeenCalledTimes(3));
  });
});
