import { describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "./chat-plane";
import {
  createChatPaneBindingResolverLifetime,
  getChatPaneBindingResolverRegistration,
  resolveChatPaneBinding,
  type ChatPaneBinding,
} from "@/ui/workbench/protocol";

describe("plugin chat plane resolver registration (C13 §1)", () => {
  const resolver = (id: string) => ({
    id,
    resolve: vi.fn((binding: ChatPaneBinding) => ({ binding, chatId: id })),
  });

  it("stamps the host lifetime's owner; arguments the caller adds cannot forge it", () => {
    const activation = {};
    const lifetime = createChatPaneBindingResolverLifetime("lens.alpha", activation);
    lifetime.markReady();
    const plane = createChatPlaneContract(lifetime);
    const register = plane.registerResolver as (...args: unknown[]) => () => void;
    const forged = createChatPaneBindingResolverLifetime("lens.beta", {});
    forged.markReady();
    const target = resolver("lens.alpha.conversation");
    const dispose = register(target, forged);
    try {
      expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toEqual({
        id: "lens.alpha.conversation",
        owner: { pluginId: "lens.alpha", activation },
        ready: true,
      });
      expect(target.resolve).not.toHaveBeenCalled();
    } finally {
      dispose();
      lifetime.revoke();
      forged.revoke();
    }
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();
  });

  it("refuses an id outside the owner's namespace and a revoked lifetime", () => {
    const lifetime = createChatPaneBindingResolverLifetime("lens.alpha", {});
    const plane = createChatPlaneContract(lifetime);
    expect(() => plane.registerResolver(resolver("lens.beta.conversation"))).toThrow(
      /must be "lens\.alpha\.<name>"/,
    );
    lifetime.revoke();
    expect(() => plane.registerResolver(resolver("lens.alpha.conversation"))).toThrow(
      /retired activation/,
    );
    expect(getChatPaneBindingResolverRegistration("lens.beta.conversation")).toBeNull();
    expect(getChatPaneBindingResolverRegistration("lens.alpha.conversation")).toBeNull();
  });

  it("gives the plugin no handle on the lifetime: the plane exposes only its two members", () => {
    const lifetime = createChatPaneBindingResolverLifetime("lens.alpha", {});
    try {
      expect(Object.keys(createChatPlaneContract(lifetime)).sort()).toEqual([
        "buildConversation",
        "registerResolver",
      ]);
    } finally {
      lifetime.revoke();
    }
  });

  it("keeps the unowned (core) plane on the built-in path", () => {
    const dispose = createChatPlaneContract().registerResolver(resolver("egregore.session"));
    try {
      expect(getChatPaneBindingResolverRegistration("egregore.session")).toEqual({
        id: "egregore.session",
        owner: null,
        ready: true,
      });
      expect(
        resolveChatPaneBinding({ resolverId: "egregore.session", target: {} })?.chatId,
      ).toBe("egregore.session");
    } finally {
      dispose();
    }
  });
});

describe("plugin chat plane steering and durable queue doors", () => {
  it("preserves exact-lane unavailable telemetry instead of omitting its ownership", () => {
    const telemetry = {
      context: { state: "Unavailable" },
      usage: { state: "Not reported", windows: [] },
    };
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "plugin:status", scope: "primary" },
      transcript: { messages: [], rows: [] },
      composer: { submit() {} },
      addOns: { telemetry },
    });
    expect(contract.addOns.telemetry).toEqual(telemetry);
  });
  it("carries an ordinary-submit policy separately from explicit steering", async () => {
    const steer = vi.fn();
    const submit = vi.fn();
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "plugin:boundary", scope: "primary" },
      transcript: { messages: [], rows: [] },
      composer: { submit, steer, inFlight: true, defaultSubmitMode: "submit" },
    });
    expect(contract.core.composer.defaultSubmitMode).toBe("submit");
    await contract.core.composer.steer!({ text: "explicit" });
    expect(steer).toHaveBeenCalledExactlyOnceWith({ text: "explicit" });
    expect(submit).not.toHaveBeenCalled();
  });
  it("prepares one exact submit envelope before forwarding it", async () => {
    const submit = vi.fn();
    const prepareSubmit = vi.fn((input: { text: string }) => ({
      ...input,
      clientMessageId: "client-exact-1",
    }));
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "plugin:configured", scope: "primary" },
      transcript: { messages: [], rows: [] },
      composer: {
        prepareSubmit,
        submit,
      },
    });

    await contract.core.composer.submit({ text: "configured once" });

    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(prepareSubmit).toHaveBeenCalledWith({ text: "configured once" });
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith({
      text: "configured once",
      clientMessageId: "client-exact-1",
    });
  });

  it("forwards plugin steer and queue capabilities into the chat contract", async () => {
    const submit = vi.fn();
    const steer = vi.fn();
    const removeQueuedMessage = vi.fn();
    const sendQueuedMessages = vi.fn();
    const plane = createChatPlaneContract();

    const contract = plane.buildConversation({
      identity: { chatId: "plugin:lane", scope: "primary" },
      transcript: { messages: [], rows: [] },
      composer: { submit, steer, inFlight: true },
      addOns: {
        queue: {
          pendingMessages: [{ id: "cmd_1", content: "later", timestamp: 1 }],
          removeQueuedMessage,
          sendQueuedMessages,
        },
      },
    });

    await contract.core.composer.steer?.({ text: "redirect" });
    expect(steer).toHaveBeenCalledWith({ text: "redirect" });
    expect(contract.addOns.queue.available).toBe(true);
    if (!contract.addOns.queue.available) throw new Error("queue unavailable");
    expect(contract.addOns.queue.pendingMessages[0]?.id).toBe("cmd_1");
  });

  it("forwards runtime-owned durable history pagination", async () => {
    const loadBefore = vi.fn();
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "plugin:lane", scope: "primary" },
      transcript: {
        messages: [],
        rows: [],
        pagination: { hasBefore: true, loadingBefore: false, loadBefore },
      },
      composer: { submit() {} },
    });

    await contract.core.transcript.pagination?.loadBefore();
    expect(contract.core.transcript.pagination).toMatchObject({
      hasBefore: true,
      loadingBefore: false,
    });
    expect(loadBefore).toHaveBeenCalledTimes(1);
  });

  it("wires composer.stop through only when the surface provides it (LP11)", async () => {
    // The visible session Stop must reach the surface's interrupt path —
    // and a surface that provides no stop (thread/DM) must expose NONE,
    // not a silent no-op that eats the click.
    const stop = vi.fn();
    const plane = createChatPlaneContract();
    const withStop = plane.buildConversation({
      identity: { chatId: "plugin:lane", scope: "primary" },
      transcript: { messages: [], rows: [] },
      composer: { submit() {}, stop },
    });
    await withStop.core.composer.stop?.();
    expect(stop).toHaveBeenCalledTimes(1);

    const withoutStop = plane.buildConversation({
      identity: { chatId: "plugin:lane", scope: "primary" },
      transcript: { messages: [], rows: [] },
      composer: { submit() {} },
    });
    expect(withoutStop.core.composer.stop).toBeUndefined();
  });
});
