// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  getSpecialChatRowRenderer,
  isSpecialChatRenderKind,
} from "@/ui/features/chat/rendering/chatRenderRegistry";
import { HarnessNoticeTurn, NEXUS_HARNESS_NOTICE_KIND } from "./harnessNotice";
import plugin from "./index";
import type { PluginContext } from "./plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn(async () => ({ groups: [] })) }),
}));

function fakeCtx(): PluginContext {
  const kv = new Map<string, unknown>();
  return {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    surfaces: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    commands: { bind: vi.fn() },
    projectIntegrations: { bind: vi.fn() },
    nav: { openSurface: vi.fn() },
    plugins: { bind: vi.fn(async () => {}) },
    backend: { invoke: vi.fn(async () => ({})) },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T,>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: { on: vi.fn(() => vi.fn()) },
    terminal: { open: vi.fn(), registerProvider: vi.fn(() => vi.fn()) },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
}

function noticeRenderer() {
  return getSpecialChatRowRenderer({
    content: "",
    renderKind: NEXUS_HARNESS_NOTICE_KIND,
    role: "user",
  });
}

afterEach(() => {
  plugin.deactivate?.();
});

describe("harness notice renderer registration", () => {
  it("registers on activation and disposes on deactivation", () => {
    expect(isSpecialChatRenderKind(NEXUS_HARNESS_NOTICE_KIND)).toBe(false);
    plugin.activate(fakeCtx());
    expect(noticeRenderer()).toBe(HarnessNoticeTurn);
    plugin.deactivate?.();
    expect(isSpecialChatRenderKind(NEXUS_HARNESS_NOTICE_KIND)).toBe(false);
  });

  it("re-registers once on reactivation and leaves nothing behind", () => {
    plugin.activate(fakeCtx());
    plugin.activate(fakeCtx());
    expect(noticeRenderer()).toBe(HarnessNoticeTurn);
    plugin.deactivate?.();
    expect(isSpecialChatRenderKind(NEXUS_HARNESS_NOTICE_KIND)).toBe(false);
    plugin.activate(fakeCtx());
    expect(noticeRenderer()).toBe(HarnessNoticeTurn);
  });
});
