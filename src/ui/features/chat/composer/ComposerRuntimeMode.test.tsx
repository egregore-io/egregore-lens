// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInput } from "./ComposerInput";

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi.fn().mockResolvedValue({ available: false, buckets: [] }),
  }),
}));

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly report: ResizeObserverCallback) {}
      // A browser tells the size once, right after it was asked to watch.
      observe(target: Element) {
        queueMicrotask(() => act(() => this.report(
          [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as unknown as ResizeObserver)));
      }
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const TRANSPORT_LEAK_RE = /\b(?:pty|tmux|raw|acp|app-?server|opencode-plugin)\b/i;

function mount(runtimeMode?: "headed" | "headless") {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "agent-session", scope: "primary", presentation: "conversation" },
    transcript: { rows: [], messages: [] },
    composer: { inFlight: false, submit() {}, ...(runtimeMode ? { runtimeMode } : {}) },
  });
  return render(
    <ChatContractProvider contract={contract}>
      <ComposerInput />
    </ChatContractProvider>,
  );
}

describe("ComposerInput runtimeMode indicator", () => {
  it.each([
    ["headed", "Headed", "lucide-monitor"],
    ["headless", "Headless", "lucide-cpu"],
  ] as const)("renders %s indicator with %s accessible name and tooltip only", async (mode, expectedLabel, iconClass) => {
    const view = mount(mode);
    const indicator = screen.getByRole("img", { name: expectedLabel });
    expect(indicator.classList.contains("lens-composer-runtime-mode")).toBe(true);
    expect(indicator.getAttribute("data-runtime-mode")).toBe(mode);
    expect(indicator.getAttribute("title")).toBeNull();
    expect(indicator.querySelector(`svg.${iconClass}`)).not.toBeNull();

    const spacer = view.container.querySelector(".lens-composer-chrome > .u-flex-1")!;
    const send = view.container.querySelector(".lens-composer-send-slot")!;
    expect(spacer.compareDocumentPosition(indicator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(indicator.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    act(() => indicator.focus());
    const tooltip = await screen.findByRole("tooltip", { hidden: true }, { timeout: 2000 });
    expect(tooltip.textContent).toBe(expectedLabel);
    expect(view.container.textContent ?? "").not.toMatch(TRANSPORT_LEAK_RE);
    expect(tooltip.textContent ?? "").not.toMatch(TRANSPORT_LEAK_RE);
  });

  it("opens the tooltip on hover without showing transport details", async () => {
    mount("headless");
    const indicator = screen.getByRole("img", { name: "Headless" });
    fireEvent.pointerMove(indicator);
    const tooltip = await screen.findByRole("tooltip", { hidden: true }, { timeout: 2000 });
    expect(tooltip.textContent).toBe("Headless");
    expect(tooltip.textContent ?? "").not.toMatch(TRANSPORT_LEAK_RE);
  });

  // story 2: the slim variant retired; a narrow composer folds the
  // runtime mode into More instead of dropping it.
  it("a narrow composer keeps the runtime mode, folded into More", async () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(
        () => ({ width: 360, height: 40, top: 0, left: 0, right: 360, bottom: 40, x: 0, y: 0, toJSON() {} }) as DOMRect,
      );
    try {
      const view = mount("headed");
      await act(async () => undefined);
      expect(view.container.querySelector(".lens-composer-chrome [data-runtime-mode]")).toBeNull();
      fireEvent.pointerDown(screen.getByRole("button", { name: "More session controls" }), {
        button: 0,
        ctrlKey: false,
      });
      expect(screen.getByTestId("composer-overflow-runtime-mode").textContent).toContain("Headed");
    } finally {
      rect.mockRestore();
    }
  });

  it("renders no indicator when runtimeMode is omitted or invalid", () => {
    const view = mount(undefined);
    expect(view.container.querySelector(".lens-composer-runtime-mode")).toBeNull();
    expect(screen.queryByRole("img", { name: "Headed" })).toBeNull();
    expect(screen.queryByRole("img", { name: "Headless" })).toBeNull();

    const invalid = createChatPlaneContract().buildConversation({
      identity: { chatId: "agent-session", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit() {}, runtimeMode: "acp" as unknown as "headless" },
    });
    expect(invalid.core.composer.runtimeMode).toBeUndefined();
  });
});
