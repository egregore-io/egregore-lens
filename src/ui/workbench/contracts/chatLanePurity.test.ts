/**
 * Session-lane purity gate — contract C10 invariants I1–I3.
 * Spec: docs/contracts/session-lane-purity.md
 */
import { describe, expect, it } from "vitest";
import { buildChatContract, createUnavailableChatAddOns } from ".";
import { deriveLanePurity } from "./chatLanePurity";
import type { ChatContract, ChatPresentation } from "./types";
import type { ChatMessage } from "@/lib/types";

function message(partial: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: partial.id ?? "m-1",
    role: partial.role ?? "assistant",
    content: partial.content ?? "hello",
    timestamp: partial.timestamp ?? 1,
    ...partial,
  };
}

function contract(input: {
  presentation?: ChatPresentation;
  messages?: ChatMessage[];
  customAddOnIds?: string[];
}): ChatContract {
  const addOns = createUnavailableChatAddOns("test");
  addOns.custom = (input.customAddOnIds ?? []).map((id) => ({
    id,
    label: id,
    capability: { available: false, reason: "test" },
  }));
  return {
    core: {
      identity: {
        chatId: "chat-under-test",
        scope: "primary",
        sessionId: "session-1",
        ...(input.presentation ? { presentation: input.presentation } : {}),
      },
      transcript: {
        hydrationStatus: "idle",
        projectionMode: "current_surface",
        viewport: null,
        messages: input.messages ?? [],
        rows: (input.messages ?? []).map((m) => ({
          ...m,
          kind: "message" as const,
        })),
        toolCalls: [],
        snapshot: null,
      },
      composer: {
        mode: "stream",
        readonly: true,
        submit() {},
      },
      lifecycle: {
        status: "ready",
        ready: true,
        inFlight: false,
        bootError: null,
        activeSessionMeta: null,
      },
    },
    addOns,
  };
}

describe("session-lane purity (C10)", () => {
  it("I1 (amended, Earl D5 2026-07-05): conversation lanes MAY carry per-row plugin renderKinds", () => {
    // Row decoration is registry-gated (C3) — a session turn carrying
    // <nexus> blocks upgrades its OWN row without adding lane chrome.
    const built = buildChatContract(
      contract({
        messages: [message({ renderKind: "some_plugin_kind" })],
      }),
    );
    expect(deriveLanePurity(built).pluginRowKinds).toEqual([
      "some_plugin_kind",
    ]);
  });

  it("I1: absent presentation defaults to conversation and is checked", () => {
    const purity = deriveLanePurity(
      contract({ messages: [message({ renderKind: "some_plugin_kind" })] }),
    );
    expect(purity.presentation).toBe("conversation");
    expect(purity.pluginRowKinds).toEqual(["some_plugin_kind"]);
  });

  it("I1: built-in renderKinds are always legal in conversation lanes", () => {
    const built = buildChatContract(
      contract({
        messages: [
          message({ renderKind: "assistant_message" }),
          message({ id: "m-2", renderKind: "provider_reasoning" }),
          message({ id: "m-3", renderKind: "notification" }),
          message({ id: "m-4" }),
        ],
      }),
    );
    expect(deriveLanePurity(built).pluginRowKinds).toEqual([]);
  });

  it("I2: conversation presentation with a custom add-on hard-errors at build", () => {
    expect(() =>
      buildChatContract(contract({ customAddOnIds: ["plugin.widget"] })),
    ).toThrowError(/session-lane-purity.*plugin\.widget/s);
  });

  it("I3: thread presentation may carry plugin rows and custom add-ons", () => {
    const built = buildChatContract(
      contract({
        presentation: "thread",
        messages: [message({ renderKind: "some_plugin_kind" })],
        customAddOnIds: ["plugin.widget"],
      }),
    );
    const purity = deriveLanePurity(built);
    expect(purity.presentation).toBe("thread");
    expect(purity.pluginRowKinds).toEqual(["some_plugin_kind"]);
    expect(purity.customAddOns).toEqual(["plugin.widget"]);
  });
});
