import { describe, expect, it, vi } from "vitest";
import { setHmrReplaceableForTest } from "@/lib/hmrRegistry";
import {
  chatPaneBindingEquals,
  chatPaneBindingKey,
  chatPaneBindingSurfaceId,
  isChatPaneBinding,
  registerChatPaneBindingResolver,
  resolveChatPaneBinding,
  type ChatPaneBinding,
} from "./chatPaneBinding";

describe("chat pane binding", () => {
  it("builds stable keys without depending on object key order", () => {
    const left: ChatPaneBinding = {
      resolverId: "lens.example.conversation",
      target: {
        nested: { two: 2, one: 1 },
        target: "harbor",
        mode: "session",
      },
    };
    const right: ChatPaneBinding = {
      resolverId: "lens.example.conversation",
      target: {
        mode: "session",
        target: "harbor",
        nested: { one: 1, two: 2 },
      },
    };

    expect(chatPaneBindingKey(left)).toBe(chatPaneBindingKey(right));
    expect(chatPaneBindingEquals(left, right)).toBe(true);
    expect(chatPaneBindingSurfaceId("extension:lens.example:side:right", left))
      .toMatch(/^extension:lens\.example:side:right:chat-[a-z0-9]+$/);
  });

  it("includes resolver id in stable identity", () => {
    const target = { target: "harbor", mode: "session" };

    expect(
      chatPaneBindingEquals(
        { resolverId: "lens.example.one", target },
        { resolverId: "lens.example.two", target },
      ),
    ).toBe(false);
  });

  it("rejects malformed bindings", () => {
    expect(isChatPaneBinding(null)).toBe(false);
    expect(isChatPaneBinding({ resolverId: "", target: {} })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "   ", target: {} })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session" })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: null })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: [] })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: {} })).toBe(true);
  });

  it("rejects invalid and non-durable target values", () => {
    class CustomTarget {
      id = "one";
    }

    expect(isChatPaneBinding({ resolverId: "egregore.session", target: new Date() })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: new CustomTarget() })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: { value: undefined } })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: { value: Symbol("x") } })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: { value: () => "x" } })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: { value: Number.NaN } })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: { value: Infinity } })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: { value: new Map() } })).toBe(false);
    expect(isChatPaneBinding({ resolverId: "egregore.session", target: { value: [1, "two", null] } })).toBe(true);
  });

  it("rejects targets with own symbol-keyed properties", () => {
    const symbolKey = Symbol("hidden");
    const target = { nested: { value: "visible" } };
    Object.defineProperty(target.nested, symbolKey, {
      value: "dropped by json",
      enumerable: true,
    });

    expect(isChatPaneBinding({ resolverId: "egregore.session", target })).toBe(false);
    expect(() => chatPaneBindingKey({ resolverId: "egregore.session", target })).toThrow(/invalid/i);
  });

  it("rejects targets with non-enumerable own string-keyed properties", () => {
    const target = { nested: { value: "visible" } };
    Object.defineProperty(target.nested, "hidden", {
      value: "dropped by json",
      enumerable: false,
    });

    expect(isChatPaneBinding({ resolverId: "egregore.session", target })).toBe(false);
    expect(() => chatPaneBindingKey({ resolverId: "egregore.session", target })).toThrow(/invalid/i);
  });

  it("rejects nested sparse arrays", () => {
    const sparseArray = ["first", , "third"];

    expect(isChatPaneBinding({
      resolverId: "egregore.session",
      target: { value: sparseArray },
    })).toBe(false);
    expect(() =>
      chatPaneBindingKey({
        resolverId: "egregore.session",
        target: { value: sparseArray },
      }),
    ).toThrow(/invalid/i);
  });

  it("rejects nested arrays with symbol-keyed properties", () => {
    const arrayWithSymbol = ["visible"];
    Object.defineProperty(arrayWithSymbol, Symbol("hidden"), {
      value: "dropped by json",
      enumerable: true,
    });

    expect(isChatPaneBinding({
      resolverId: "egregore.session",
      target: { value: arrayWithSymbol },
    })).toBe(false);
    expect(() =>
      chatPaneBindingKey({
        resolverId: "egregore.session",
        target: { value: arrayWithSymbol },
      }),
    ).toThrow(/invalid/i);
  });

  it("rejects nested arrays with string-keyed extra properties", () => {
    const arrayWithExtraProperty = ["visible"] as string[] & { extra?: string };
    arrayWithExtraProperty.extra = "dropped by json";

    expect(isChatPaneBinding({
      resolverId: "egregore.session",
      target: { value: arrayWithExtraProperty },
    })).toBe(false);
    expect(() =>
      chatPaneBindingKey({
        resolverId: "egregore.session",
        target: { value: arrayWithExtraProperty },
      }),
    ).toThrow(/invalid/i);
  });

  it("rejects nested arrays with non-enumerable extra properties", () => {
    const arrayWithHiddenProperty = ["visible"];
    Object.defineProperty(arrayWithHiddenProperty, "hidden", {
      value: "dropped by json",
      enumerable: false,
    });

    expect(isChatPaneBinding({
      resolverId: "egregore.session",
      target: { value: arrayWithHiddenProperty },
    })).toBe(false);
    expect(() =>
      chatPaneBindingKey({
        resolverId: "egregore.session",
        target: { value: arrayWithHiddenProperty },
      }),
    ).toThrow(/invalid/i);
  });

  it("rejects nested arrays with non-enumerable indexed elements", () => {
    const arrayWithHiddenElement = ["visible"];
    Object.defineProperty(arrayWithHiddenElement, "0", {
      value: "dropped by json",
      enumerable: false,
    });

    expect(isChatPaneBinding({
      resolverId: "egregore.session",
      target: { value: arrayWithHiddenElement },
    })).toBe(false);
    expect(() =>
      chatPaneBindingKey({
        resolverId: "egregore.session",
        target: { value: arrayWithHiddenElement },
      }),
    ).toThrow(/invalid/i);
  });

  it("rejects nested arrays with accessor indexed elements", () => {
    const arrayWithAccessorElement = ["visible"];
    Object.defineProperty(arrayWithAccessorElement, "0", {
      get: () => "computed",
      enumerable: true,
    });

    expect(isChatPaneBinding({
      resolverId: "egregore.session",
      target: { value: arrayWithAccessorElement },
    })).toBe(false);
    expect(() =>
      chatPaneBindingKey({
        resolverId: "egregore.session",
        target: { value: arrayWithAccessorElement },
      }),
    ).toThrow(/invalid/i);
  });

  it("rejects cyclic targets", () => {
    const target: Record<string, unknown> = {};
    target.self = target;

    expect(isChatPaneBinding({ resolverId: "egregore.session", target })).toBe(false);
    expect(() => chatPaneBindingKey({ resolverId: "egregore.session", target })).toThrow(/invalid/i);
  });

  it("registers resolver ids globally and fails loud on duplicates", () => {
    const dispose = registerChatPaneBindingResolver({
      id: "lens.test.binding",
      resolve(binding) {
        return {
          binding,
          chatId: chatPaneBindingKey(binding),
          sessionId: "s_test",
          title: "test binding",
        };
      },
    });

    expect(() =>
      registerChatPaneBindingResolver({
        id: "lens.test.binding",
        resolve(binding) {
          return { binding, chatId: "duplicate" };
        },
      }),
    ).toThrow(/already registered/);

    expect(
      resolveChatPaneBinding({
        resolverId: "lens.test.binding",
        target: { id: "one" },
      })?.sessionId,
    ).toBe("s_test");

    dispose();
    expect(
      resolveChatPaneBinding({
        resolverId: "lens.test.binding",
        target: { id: "one" },
      }),
    ).toBeNull();
  });

  it("replaces (not throws) on duplicate registration under HMR — the dev re-activation path", () => {
    setHmrReplaceableForTest(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      registerChatPaneBindingResolver({
        id: "lens.test.hmr",
        resolve(binding) {
          return { binding, chatId: "before-hmr" };
        },
      });
      // HMR re-runs plugin activation: same id registers again. The registry must
      // replace — a hard throw here kills the plugin until a manual reload.
      const dispose = registerChatPaneBindingResolver({
        id: "lens.test.hmr",
        resolve(binding) {
          return { binding, chatId: "after-hmr" };
        },
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("lens.test.hmr"));
      expect(
        resolveChatPaneBinding({
          resolverId: "lens.test.hmr",
          target: { id: "x" },
        })?.chatId,
      ).toBe("after-hmr");
      dispose();
    } finally {
      warn.mockRestore();
      setHmrReplaceableForTest(false);
    }
  });

  it("registry disposer removes only its own resolver", () => {
    const first = {
      id: "lens.test.disposer",
      resolve(binding: ChatPaneBinding) {
        return { binding, chatId: "first" };
      },
    };
    const second = {
      id: "lens.test.disposer",
      resolve(binding: ChatPaneBinding) {
        return { binding, chatId: "second" };
      },
    };

    const disposeFirst = registerChatPaneBindingResolver(first);
    disposeFirst();
    const disposeSecond = registerChatPaneBindingResolver(second);

    disposeFirst();
    expect(resolveChatPaneBinding({ resolverId: "lens.test.disposer", target: {} })?.chatId).toBe("second");

    disposeSecond();
  });

  it("accepts durable bindingRef and metadata", () => {
    expect(isChatPaneBinding({
      resolverId: "lens.nexus.conversation",
      target: { mode: "thread", target: "egregore-lens" },
      bindingRef: {
        scope: { kind: "lens.main", id: "main" },
        subject: {
          kind: "lens.plugins.nexus.thread",
          id: "egregore-lens",
          label: "#egregore-lens",
        },
        title: "#egregore-lens",
      },
      metadata: { mode: "thread", origin: "hovercard" },
    })).toBe(true);
  });

  it("rejects malformed bindingRef nodes", () => {
    expect(isChatPaneBinding({
      resolverId: "lens.nexus.conversation",
      target: { mode: "thread", target: "egregore-lens" },
      bindingRef: { subject: { kind: "", id: "egregore-lens" } },
    })).toBe(false);

    expect(isChatPaneBinding({
      resolverId: "lens.nexus.conversation",
      target: { mode: "thread", target: "egregore-lens" },
      bindingRef: { subject: { kind: "lens.plugins.nexus.thread", id: "" } },
    })).toBe(false);
  });

  it("keeps identity based on resolver id and target only", () => {
    const left: ChatPaneBinding = {
      resolverId: "lens.nexus.conversation",
      target: { mode: "thread", target: "egregore-lens" },
      bindingRef: {
        subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens" },
        title: "#egregore-lens",
      },
    };
    const right: ChatPaneBinding = {
      resolverId: "lens.nexus.conversation",
      target: { mode: "thread", target: "egregore-lens" },
      bindingRef: {
        subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens" },
        title: "Renamed thread",
      },
      metadata: { staleLabel: true },
    };

    expect(chatPaneBindingEquals(left, right)).toBe(true);
    expect(chatPaneBindingKey(left)).toBe(chatPaneBindingKey(right));
  });

  it("rejects non-durable metadata", () => {
    expect(isChatPaneBinding({
      resolverId: "lens.nexus.conversation",
      target: { mode: "thread", target: "egregore-lens" },
      metadata: { when: new Date() },
    })).toBe(false);
  });
});
