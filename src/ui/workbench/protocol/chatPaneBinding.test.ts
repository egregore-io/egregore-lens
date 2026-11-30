import { afterEach, describe, expect, it, vi } from "vitest";
import { setHmrReplaceableForTest } from "@/lib/hmrRegistry";
import {
  chatPaneBindingEquals,
  chatPaneBindingKey,
  chatPaneBindingSurfaceId,
  createChatPaneBindingResolverLifetime,
  getChatPaneBindingResolverRegistration,
  isChatPaneBinding,
  registerChatPaneBindingResolver,
  registerOwnedChatPaneBindingResolver,
  resolveChatPaneBinding,
  type ChatPaneBinding,
  type ChatPaneBindingResolverLifetime,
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

describe("chat pane binding resolver ownership and lifetime (C13 §1)", () => {
  const lifetimes: ChatPaneBindingResolverLifetime[] = [];
  const disposers: Array<() => void> = [];
  /** A host lifetime; `ready` unless told otherwise. */
  function lifetime(pluginId: string, activation: object = {}, ready = true) {
    const created = createChatPaneBindingResolverLifetime(pluginId, activation);
    if (ready) created.markReady();
    lifetimes.push(created);
    return created;
  }
  function resolverFor(id: string, chatId = id) {
    return {
      id,
      resolve: vi.fn((binding: ChatPaneBinding) => ({ binding, chatId })),
    };
  }
  function track(dispose: () => void): () => void {
    disposers.push(dispose);
    return dispose;
  }
  const bound = (resolverId: string): ChatPaneBinding => ({ resolverId, target: { id: "x" } });
  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    for (const created of lifetimes.splice(0)) created.revoke();
  });

  it("stamps a plugin registration with the lifetime's plugin id and activation, without calling resolve", () => {
    const activation = {};
    const resolver = resolverFor("lens.alpha.conversation");
    track(registerOwnedChatPaneBindingResolver(lifetime("lens.alpha", activation), resolver));

    const registration = getChatPaneBindingResolverRegistration("lens.alpha.conversation");
    expect(registration).toEqual({
      id: "lens.alpha.conversation",
      owner: { pluginId: "lens.alpha", activation },
      ready: true,
    });
    expect(registration?.owner?.activation).toBe(activation);
    expect(Object.isFrozen(registration)).toBe(true);
    expect(Object.isFrozen(registration?.owner)).toBe(true);
    expect(resolver.resolve).not.toHaveBeenCalled();

    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))?.chatId).toBe(
      "lens.alpha.conversation",
    );
    expect(resolver.resolve).toHaveBeenCalledOnce();
  });

  it("admits a registration while activating but serves no backing until ready", () => {
    const activating = lifetime("lens.alpha", {}, false);
    const resolver = resolverFor("lens.alpha.conversation");
    track(registerOwnedChatPaneBindingResolver(activating, resolver));

    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.ready).toBe(false);
    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))).toBeNull();
    expect(resolver.resolve).not.toHaveBeenCalled();

    activating.markReady();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.ready).toBe(true);
    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))?.chatId).toBe(
      "lens.alpha.conversation",
    );
  });

  it("ignores owner fields the caller puts on the resolver", () => {
    const resolver = {
      ...resolverFor("lens.alpha.conversation"),
      owner: { pluginId: "lens.beta", activation: {} },
      pluginId: "lens.beta",
    };
    const activation = {};
    track(registerOwnedChatPaneBindingResolver(lifetime("lens.alpha", activation), resolver));

    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner).toEqual({
      pluginId: "lens.alpha",
      activation,
    });
  });

  it("refuses a lifetime the registry did not create", () => {
    const forged = {
      owner: Object.freeze({ pluginId: "lens.alpha", activation: {} }),
      markReady() {},
      revoke() {},
    };
    expect(() =>
      registerOwnedChatPaneBindingResolver(forged, resolverFor("lens.alpha.conversation")),
    ).toThrow(/not issued by the host/);
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();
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
      registerOwnedChatPaneBindingResolver(lifetime("lens.alpha"), resolver),
    ).toThrow(/\[plugin-gate\] lens\.alpha: chat pane binding resolver .* must be "lens\.alpha\.<name>"/);
    expect(getChatPaneBindingResolverRegistration(id)).toBeNull();
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it("fails loud on a duplicate id while the first is live and keeps the first registration", () => {
    const first = resolverFor("lens.alpha.conversation", "first");
    const activation = {};
    track(registerOwnedChatPaneBindingResolver(lifetime("lens.alpha", activation), first));

    expect(() =>
      registerOwnedChatPaneBindingResolver(
        lifetime("lens.alpha"),
        resolverFor("lens.alpha.conversation", "second"),
      ),
    ).toThrow(/already registered/);
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
      .toBe(activation);
    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))?.chatId).toBe("first");
  });

  it("fails loud when a plugin id collides with a built-in registration", () => {
    track(registerChatPaneBindingResolver(resolverFor("lens.alpha.conversation", "core")));
    expect(() =>
      registerOwnedChatPaneBindingResolver(
        lifetime("lens.alpha"),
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
    const disposeFirst = registerOwnedChatPaneBindingResolver(lifetime("lens.alpha", first), resolver);
    disposeFirst();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();

    const disposeSecond = track(
      registerOwnedChatPaneBindingResolver(lifetime("lens.alpha", second), resolver),
    );
    disposeFirst();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
      .toBe(second);

    disposeSecond();
    disposeSecond();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();

    track(registerOwnedChatPaneBindingResolver(lifetime("lens.alpha", third), resolver));
    disposeFirst();
    disposeSecond();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
      .toBe(third);
    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))?.chatId).toBe(
      "lens.alpha.conversation",
    );
  });

  it("revoke closes admission and use at once and removes only that lifetime's entries", () => {
    const old = lifetime("lens.alpha");
    const other = lifetime("lens.beta");
    const leaked = resolverFor("lens.alpha.conversation", "old");
    const disposeOld = registerOwnedChatPaneBindingResolver(old, leaked);
    track(registerOwnedChatPaneBindingResolver(other, resolverFor("lens.beta.conversation")));
    track(registerChatPaneBindingResolver(resolverFor("egregore.session", "core")));

    old.revoke();
    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))).toBeNull();
    expect(leaked.resolve).not.toHaveBeenCalled();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();
    expect(() =>
      registerOwnedChatPaneBindingResolver(old, resolverFor("lens.alpha.late")),
    ).toThrow(/\[plugin-gate\] lens\.alpha: .*retired activation/);
    old.markReady();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();
    expect(getChatPaneBindingResolverRegistration("lens.beta.conversation")?.ready).toBe(true);
    expect(resolveChatPaneBinding(bound("egregore.session"))?.chatId).toBe("core");

    // The same id is free for a successor without HMR; stale cleanups miss it.
    const next = {};
    track(
      registerOwnedChatPaneBindingResolver(
        lifetime("lens.alpha", next),
        resolverFor("lens.alpha.conversation", "new"),
      ),
    );
    disposeOld();
    old.revoke();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
      .toBe(next);
    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))?.chatId).toBe("new");
  });

  it("drops a backing whose resolve call revoked its lifetime or replaced its registration", () => {
    const retiring = lifetime("lens.alpha");
    track(
      registerOwnedChatPaneBindingResolver(retiring, {
        id: "lens.alpha.conversation",
        resolve(binding: ChatPaneBinding) {
          retiring.revoke();
          return { binding, chatId: "stale" };
        },
      }),
    );
    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))).toBeNull();

    const live = lifetime("lens.beta");
    let dispose: () => void = () => undefined;
    dispose = track(
      registerOwnedChatPaneBindingResolver(live, {
        id: "lens.beta.conversation",
        resolve(binding: ChatPaneBinding) {
          dispose();
          track(
            registerOwnedChatPaneBindingResolver(live, resolverFor("lens.beta.conversation", "successor")),
          );
          return { binding, chatId: "replaced" };
        },
      }),
    );
    expect(resolveChatPaneBinding(bound("lens.beta.conversation"))).toBeNull();
    expect(resolveChatPaneBinding(bound("lens.beta.conversation"))?.chatId).toBe("successor");
  });

  it("reads id and resolve once each, checks admission after reading them, and never re-reads them", () => {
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
    track(registerOwnedChatPaneBindingResolver(lifetime("lens.alpha"), changing));
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).not.toBeNull();
    expect(getChatPaneBindingResolverRegistration("lens.beta.conversation")).toBeNull();
    expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))?.chatId).toBe("captured");
    expect(idReads).toBe(1);
    expect(resolveReads).toBe(1);

    // A getter that revokes the lifetime while it is read is refused.
    const retiringLifetime = lifetime("lens.alpha");
    let retiringReads = 0;
    const retiring = {
      get id() {
        retiringReads += 1;
        retiringLifetime.revoke();
        return "lens.alpha.other";
      },
      resolve,
    };
    expect(() => registerOwnedChatPaneBindingResolver(retiringLifetime, retiring)).toThrow(
      /retired activation/,
    );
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
    expect(() => registerOwnedChatPaneBindingResolver(lifetime("lens.alpha"), throwing)).toThrow(
      /\[plugin-gate\] lens\.alpha: chat pane binding resolver could not be read/,
    );
    expect(() =>
      registerOwnedChatPaneBindingResolver(lifetime("lens.alpha"), {
        id: "lens.alpha.conversation",
        resolve: "not a function",
      }),
    ).toThrow(/resolve must be a function/);
    expect(() => registerOwnedChatPaneBindingResolver(lifetime("lens.alpha"), null)).toThrow(
      /\[plugin-gate\] lens\.alpha/,
    );
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();
  });

  it("under HMR replaces only the same plugin's registration", () => {
    setHmrReplaceableForTest(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      track(registerChatPaneBindingResolver(resolverFor("lens.alpha.core", "core")));
      const before = lifetime("lens.alpha");
      track(
        registerOwnedChatPaneBindingResolver(
          before,
          resolverFor("lens.alpha.conversation", "before-hmr"),
        ),
      );
      const next = {};
      track(
        registerOwnedChatPaneBindingResolver(
          lifetime("lens.alpha", next),
          resolverFor("lens.alpha.conversation", "after-hmr"),
        ),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("lens.alpha.conversation"));
      expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")?.owner?.activation)
        .toBe(next);
      expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))?.chatId).toBe("after-hmr");
      // Revoking the replaced lifetime cannot remove its replacement.
      before.revoke();
      expect(resolveChatPaneBinding(bound("lens.alpha.conversation"))?.chatId).toBe("after-hmr");

      expect(() =>
        registerOwnedChatPaneBindingResolver(lifetime("lens.alpha"), resolverFor("lens.alpha.core")),
      ).toThrow(/already registered/);
      expect(getChatPaneBindingResolverRegistration("lens.alpha.core")?.owner).toBeNull();
    } finally {
      warn.mockRestore();
      setHmrReplaceableForTest(false);
    }
  });

  it("keeps built-in registration unowned, unfenced, always ready and fail-loud", () => {
    const builtIn = resolverFor("egregore.session", "builtin");
    track(registerChatPaneBindingResolver(builtIn));
    expect(getChatPaneBindingResolverRegistration("egregore.session")).toEqual({
      id: "egregore.session",
      owner: null,
      ready: true,
    });
    expect(() => registerChatPaneBindingResolver(resolverFor("egregore.session"))).toThrow(
      /already registered/,
    );
    expect(resolveChatPaneBinding(bound("egregore.session"))?.chatId).toBe("builtin");
  });

  it("built-in disposers are idempotent and never remove a successor using the same resolver object", () => {
    const resolver = resolverFor("egregore.agent", "builtin");
    const disposeFirst = registerChatPaneBindingResolver(resolver);
    disposeFirst();
    track(registerChatPaneBindingResolver(resolver));
    disposeFirst();
    expect(resolveChatPaneBinding(bound("egregore.agent"))?.chatId).toBe("builtin");
  });

  it("leaves an unknown restored resolver mounted unresolved: shape, identity and null resolution unchanged", () => {
    const retired = lifetime("lens.gamma");
    registerOwnedChatPaneBindingResolver(retired, resolverFor("lens.gamma.conversation"));
    retired.revoke();
    track(
      registerOwnedChatPaneBindingResolver(
        lifetime("lens.alpha"),
        resolverFor("lens.alpha.conversation"),
      ),
    );
    for (const resolverId of [
      "lens.beta.conversation",
      "lens.alpha.unregistered",
      "lens.gamma.conversation",
      "not-namespaced",
    ]) {
      const restored: ChatPaneBinding = { resolverId, target: { mode: "session", id: "a" } };
      expect(isChatPaneBinding(restored)).toBe(true);
      expect(chatPaneBindingKey(restored)).toBe(`${resolverId}:{"id":"a","mode":"session"}`);
      expect(getChatPaneBindingResolverRegistration(resolverId)).toBeNull();
      expect(resolveChatPaneBinding(restored)).toBeNull();
    }
  });

  it("applies owned resolver normalizeTarget only while its lifetime is ready", () => {
    const owned = lifetime("lens.alpha", {}, false);
    track(
      registerOwnedChatPaneBindingResolver(owned, {
        id: "lens.alpha.conversation",
        normalizeTarget(target: Readonly<Record<string, unknown>>) {
          if (target.mode === "session" && typeof target.agentId === "string" && typeof target.sessionId === "string") {
            return { mode: "session", agentId: target.agentId, sessionId: target.sessionId };
          }
          return target;
        },
        resolve: () => null,
      }),
    );
    const legacy: ChatPaneBinding = {
      resolverId: "lens.alpha.conversation",
      target: { mode: "session", target: "alpha", agentId: "a_alpha", sessionId: "s_1" },
    };
    const canonical: ChatPaneBinding = {
      resolverId: "lens.alpha.conversation",
      target: { mode: "session", agentId: "a_alpha", sessionId: "s_1" },
    };
    // Before markReady(), plugin normalizeTarget must not run.
    expect(chatPaneBindingEquals(legacy, canonical)).toBe(false);
    owned.markReady();
    expect(chatPaneBindingEquals(legacy, canonical)).toBe(true);
    // After revoke(), resolver is removed and unnormalized key returns.
    owned.revoke();
    expect(chatPaneBindingEquals(legacy, canonical)).toBe(false);
  });
});
