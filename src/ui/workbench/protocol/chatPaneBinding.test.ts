import { afterEach, describe, expect, it, vi } from "vitest";
import { setHmrReplaceableForTest } from "@/lib/hmrRegistry";
import {
  chatPaneBindingEquals,
  chatPaneBindingKey,
  chatPaneBindingSurfaceId,
  getChatPaneBindingResolverRegistration,
  isChatPaneBinding,
  registerChatPaneBindingResolver,
  registerOwnedChatPaneBindingResolver,
  resolveChatPaneBinding,
  type ChatPaneBinding,
} from "./chatPaneBinding";

describe("chat pane binding", () => {
  it("builds stable keys without depending on object key order", () => {
    const left: ChatPaneBinding = {
      resolverId: "lens.example.conversation",
      target: {
        nested: { two: 2, one: 1 },
        target: "hugo",
        mode: "session",
      },
    };
    const right: ChatPaneBinding = {
      resolverId: "lens.example.conversation",
      target: {
        mode: "session",
        target: "hugo",
        nested: { one: 1, two: 2 },
      },
    };

    expect(chatPaneBindingKey(left)).toBe(chatPaneBindingKey(right));
    expect(chatPaneBindingEquals(left, right)).toBe(true);
    expect(chatPaneBindingSurfaceId("extension:lens.example:side:right", left))
      .toMatch(/^extension:lens\.example:side:right:chat-[a-z0-9]+$/);
  });

  it("includes resolver id in stable identity", () => {
    const target = { target: "hugo", mode: "session" };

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

describe("chat pane binding resolver ownership (C13 §1)", () => {
  function grant(pluginId: string, activation: object = {}, isCurrent = () => true) {
    return { pluginId, activation, isCurrent };
  }
  function resolverFor(id: string, chatId = id) {
    return {
      id,
      resolve: vi.fn((binding: ChatPaneBinding) => ({ binding, chatId })),
    };
  }
  const disposers: Array<() => void> = [];
  function track(dispose: () => void): () => void {
    disposers.push(dispose);
    return dispose;
  }
  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
  });

  it("stamps a plugin registration with the host's plugin id and activation, without calling resolve", () => {
    const activation = {};
    const resolver = resolverFor("lens.alpha.conversation");
    track(registerOwnedChatPaneBindingResolver(grant("lens.alpha", activation), resolver));

    const registration = getChatPaneBindingResolverRegistration("lens.alpha.conversation");
    expect(registration).toEqual({
      id: "lens.alpha.conversation",
      owner: { pluginId: "lens.alpha", activation },
    });
    expect(registration?.owner?.activation).toBe(activation);
    expect(Object.isFrozen(registration)).toBe(true);
    expect(Object.isFrozen(registration?.owner)).toBe(true);
    expect(resolver.resolve).not.toHaveBeenCalled();

    expect(
      resolveChatPaneBinding({ resolverId: "lens.alpha.conversation", target: { id: "x" } })
        ?.chatId,
    ).toBe("lens.alpha.conversation");
    expect(resolver.resolve).toHaveBeenCalledOnce();
  });

  it("ignores owner fields the caller puts on the resolver", () => {
    const resolver = {
      ...resolverFor("lens.alpha.conversation"),
      owner: { pluginId: "lens.beta", activation: {} },
      pluginId: "lens.beta",
    };
    const activation = {};
    track(registerOwnedChatPaneBindingResolver(grant("lens.alpha", activation), resolver));

    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner).toEqual({
      pluginId: "lens.alpha",
      activation,
    });
  });

  it.each([
    ["another plugin's namespace", "lens.beta.conversation"],
    ["a nested plugin id's namespace", "lens.alpha.beta.conversation"],
    ["the bare plugin id", "lens.alpha"],
    ["a plugin id that only shares a prefix", "lens.alphabet.conversation"],
    ["an empty name", "lens.alpha."],
    ["a built-in id", "egregore.session"],
  ])("refuses a plugin resolver id in %s", (_label, id) => {
    const resolver = resolverFor(id);
    expect(() =>
      registerOwnedChatPaneBindingResolver(grant("lens.alpha"), resolver),
    ).toThrow(/\[plugin-gate\] lens\.alpha: chat pane binding resolver .* must be "lens\.alpha\.<name>"/);
    expect(getChatPaneBindingResolverRegistration(id)).toBeNull();
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it("fails loud on a duplicate id and keeps the first registration", () => {
    const first = resolverFor("lens.alpha.conversation", "first");
    const activation = {};
    track(registerOwnedChatPaneBindingResolver(grant("lens.alpha", activation), first));

    expect(() =>
      registerOwnedChatPaneBindingResolver(
        grant("lens.alpha"),
        resolverFor("lens.alpha.conversation", "second"),
      ),
    ).toThrow(/already registered/);
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
      .toBe(activation);
    expect(
      resolveChatPaneBinding({ resolverId: "lens.alpha.conversation", target: {} })?.chatId,
    ).toBe("first");
  });

  it("fails loud when a plugin id collides with a built-in registration", () => {
    track(registerChatPaneBindingResolver(resolverFor("lens.alpha.conversation", "core")));
    expect(() =>
      registerOwnedChatPaneBindingResolver(
        grant("lens.alpha"),
        resolverFor("lens.alpha.conversation", "plugin"),
      ),
    ).toThrow(/already registered/);
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner).toBeNull();
  });

  it("never lets a stale or repeated disposer remove a successor, even for the same resolver object", () => {
    const resolver = resolverFor("lens.alpha.conversation");
    const first = {};
    const second = {};
    const third = {};
    const disposeFirst = registerOwnedChatPaneBindingResolver(grant("lens.alpha", first), resolver);
    disposeFirst();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();

    const disposeSecond = track(
      registerOwnedChatPaneBindingResolver(grant("lens.alpha", second), resolver),
    );
    disposeFirst();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
      .toBe(second);

    disposeSecond();
    disposeSecond();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();

    track(registerOwnedChatPaneBindingResolver(grant("lens.alpha", third), resolver));
    disposeFirst();
    disposeSecond();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
      .toBe(third);
    expect(
      resolveChatPaneBinding({ resolverId: "lens.alpha.conversation", target: {} })?.chatId,
    ).toBe("lens.alpha.conversation");
  });

  it("refuses a registration whose activation is no longer current", () => {
    const resolver = resolverFor("lens.alpha.conversation");
    expect(() =>
      registerOwnedChatPaneBindingResolver(grant("lens.alpha", {}, () => false), resolver),
    ).toThrow(/\[plugin-gate\] lens\.alpha: .*retired activation/);
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();
  });

  it("reads id and resolve once each, checks the activation after reading them, and never re-reads them", () => {
    let current = true;
    let idReads = 0;
    let resolveReads = 0;
    const resolve = vi.fn((binding: ChatPaneBinding) => ({ binding, chatId: "captured" }));
    const changing = {
      get id() {
        idReads += 1;
        return idReads === 1 ? "lens.alpha.conversation" : "lens.beta.conversation";
      },
      get resolve() {
        resolveReads += 1;
        return resolveReads === 1 ? resolve : () => ({ binding: {} as ChatPaneBinding, chatId: "swapped" });
      },
    };
    track(
      registerOwnedChatPaneBindingResolver(
        grant("lens.alpha", {}, () => current),
        changing,
      ),
    );
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).not.toBeNull();
    expect(getChatPaneBindingResolverRegistration("lens.beta.conversation")).toBeNull();
    expect(
      resolveChatPaneBinding({ resolverId: "lens.alpha.conversation", target: {} })?.chatId,
    ).toBe("captured");
    expect(idReads).toBe(1);
    expect(resolveReads).toBe(1);

    // A getter that retires the activation while it is read is refused.
    let retiringReads = 0;
    const retiring = {
      get id() {
        retiringReads += 1;
        current = false;
        return "lens.alpha.other";
      },
      resolve,
    };
    expect(() =>
      registerOwnedChatPaneBindingResolver(grant("lens.alpha", {}, () => current), retiring),
    ).toThrow(/retired activation/);
    expect(retiringReads).toBe(1);
    expect(getChatPaneBindingResolverRegistration("lens.alpha.other")).toBeNull();
  });

  it("refuses a resolver whose fields cannot be read or have the wrong type", () => {
    const throwing = {
      get id(): string {
        throw new Error("boom");
      },
      resolve: () => null,
    };
    expect(() => registerOwnedChatPaneBindingResolver(grant("lens.alpha"), throwing)).toThrow(
      /\[plugin-gate\] lens\.alpha: chat pane binding resolver could not be read/,
    );
    expect(() =>
      registerOwnedChatPaneBindingResolver(grant("lens.alpha"), {
        id: "lens.alpha.conversation",
        resolve: "not a function",
      }),
    ).toThrow(/resolve must be a function/);
    expect(() => registerOwnedChatPaneBindingResolver(grant("lens.alpha"), null)).toThrow(
      /\[plugin-gate\] lens\.alpha/,
    );
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();
  });

  it("under HMR replaces only the same plugin's registration", () => {
    setHmrReplaceableForTest(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      track(registerChatPaneBindingResolver(resolverFor("lens.alpha.core", "core")));
      track(
        registerOwnedChatPaneBindingResolver(
          grant("lens.alpha"),
          resolverFor("lens.alpha.conversation", "before-hmr"),
        ),
      );
      const next = {};
      track(
        registerOwnedChatPaneBindingResolver(
          grant("lens.alpha", next),
          resolverFor("lens.alpha.conversation", "after-hmr"),
        ),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("lens.alpha.conversation"));
      expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
        .toBe(next);
      expect(
        resolveChatPaneBinding({ resolverId: "lens.alpha.conversation", target: {} })?.chatId,
      ).toBe("after-hmr");

      expect(() =>
        registerOwnedChatPaneBindingResolver(grant("lens.alpha"), resolverFor("lens.alpha.core")),
      ).toThrow(/already registered/);
      expect(getChatPaneBindingResolverRegistration("lens.alpha.core")?.owner).toBeNull();
    } finally {
      warn.mockRestore();
      setHmrReplaceableForTest(false);
    }
  });

  it("keeps built-in registration unowned, unfenced and fail-loud", () => {
    const builtIn = resolverFor("egregore.session", "builtin");
    track(registerChatPaneBindingResolver(builtIn));
    expect(getChatPaneBindingResolverRegistration("egregore.session")).toEqual({
      id: "egregore.session",
      owner: null,
    });
    expect(() => registerChatPaneBindingResolver(resolverFor("egregore.session"))).toThrow(
      /already registered/,
    );
    expect(
      resolveChatPaneBinding({ resolverId: "egregore.session", target: {} })?.chatId,
    ).toBe("builtin");
  });

  it("built-in disposers are idempotent and never remove a successor using the same resolver object", () => {
    const resolver = resolverFor("egregore.agent", "builtin");
    const disposeFirst = registerChatPaneBindingResolver(resolver);
    disposeFirst();
    track(registerChatPaneBindingResolver(resolver));
    disposeFirst();
    expect(
      resolveChatPaneBinding({ resolverId: "egregore.agent", target: {} })?.chatId,
    ).toBe("builtin");
  });

  it("leaves an unknown restored resolver mounted unresolved: shape, identity and null resolution unchanged", () => {
    track(
      registerOwnedChatPaneBindingResolver(
        grant("lens.alpha"),
        resolverFor("lens.alpha.conversation"),
      ),
    );
    for (const resolverId of [
      "lens.beta.conversation",
      "lens.alpha.unregistered",
      "not-namespaced",
    ]) {
      const restored: ChatPaneBinding = { resolverId, target: { mode: "session", id: "a" } };
      expect(isChatPaneBinding(restored)).toBe(true);
      expect(chatPaneBindingKey(restored)).toBe(`${resolverId}:{"id":"a","mode":"session"}`);
      expect(getChatPaneBindingResolverRegistration(resolverId)).toBeNull();
      expect(resolveChatPaneBinding(restored)).toBeNull();
    }
  });
});
