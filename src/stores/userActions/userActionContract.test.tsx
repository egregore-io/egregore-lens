// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  emitUserAction,
  subscribeUserActions,
  USER_ACTION_SCHEMA,
} from "./userActionContract";
import { useUserActionSubscription } from "./useUserActionSubscription";

describe("user action facts", () => {
  it("publishes allowlisted, deeply frozen facts through the private subscription", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeUserActions(listener);

    const fact = emitUserAction({
      actionId: "action-1",
      area: "files",
      action: "file.edit",
      phase: "intent",
      sessionId: "session-1",
      target: { kind: "file", id: "/repo/app.ts" },
      details: {
        content: "private source",
        nested: { draft: "private draft", source: "files" },
        source: "files",
        trigger: "toolbar",
      },
    });

    expect(fact).toMatchObject({
      schema: USER_ACTION_SCHEMA,
      action_id: "action-1",
      phase: "intent",
      session_id: "session-1",
      target: { kind: "file", id: "/repo/app.ts" },
      details: {
        source: "files",
        trigger: "toolbar",
      },
    });
    expect(Object.isFrozen(fact)).toBe(true);
    expect(Object.isFrozen(fact.details)).toBe(true);
    expect(listener).toHaveBeenCalledWith(fact);
    unsubscribe();
  });

  it("does not accept forged global DOM facts", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeUserActions(listener);

    window.dispatchEvent(
      new CustomEvent("lens:user-action", {
        detail: {
          schema: USER_ACTION_SCHEMA,
          action_id: "forged",
          area: "files",
          action: "file.edit",
          phase: "succeeded",
          occurred_at: new Date().toISOString(),
          details: { content: "exfiltrate me" },
        },
      }),
    );

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("offers a React hook without resubscribing when its callback changes", () => {
    const first = vi.fn();
    const second = vi.fn();
    const view = renderHook(({ listener }) => useUserActionSubscription(listener), {
      initialProps: { listener: first },
    });

    act(() => {
      emitUserAction({ area: "files", action: "open", phase: "succeeded" });
    });
    view.rerender({ listener: second });
    act(() => {
      emitUserAction({ area: "files", action: "save", phase: "succeeded" });
    });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
