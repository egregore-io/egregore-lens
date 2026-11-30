// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";

vi.mock("@/runtime", () => ({
  useLensRuntimeOptional: () => null,
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi.fn().mockResolvedValue({ available: false, buckets: [] }),
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    sessionId: null,
    activeSessionMeta: null,
    inFlight: false,
    overseerStatus: null,
    pendingMessages: [],
    removeQueuedMessage: vi.fn(),
    sendQueuedMessages: vi.fn(),
    snapshot: null,
    toolCalls: [],
  }),
}));

vi.mock("@/stores/controlRequests/controlRequests", () => ({
  useControlRequests: () => [],
  respondToControlRequest: vi.fn(),
}));

vi.mock("@/stores/workbench/windows", () => ({
  useWindowPort: () => ({
    openSurface: vi.fn(),
  }),
}));

function makeContract(options: {
  chatId?: string;
  sessionId?: string | null;
  presentation?: ChatContract["core"]["identity"]["presentation"];
  profileAvailable?: boolean;
  customAddOns?: ChatContract["addOns"]["custom"];
  queue?: ChatContract["addOns"]["queue"];
} = {}): ChatContract {
  const unavailable = createUnavailableChatAddOns("not available");
  return buildChatContract({
    core: {
      identity: {
        chatId: options.chatId ?? "chat-1",
        scope: "primary",
        sessionId: options.sessionId === undefined ? "session-1" : options.sessionId,
        ...(options.presentation ? { presentation: options.presentation } : {}),
      },
      transcript: {
        hydrationStatus: "idle",
        messages: [],
        projectionMode: "current_surface",
        rows: [],
        snapshot: null,
        toolCalls: [],
        viewport: null,
      },
      composer: {
        mode: "stream",
        placeholder: "Type a message",
        readonly: false,
        submit: vi.fn(),
      },
      lifecycle: {
        activeSessionMeta: null,
        bootError: null,
        inFlight: false,
        ready: true,
        status: "ready",
      },
    },
    addOns: {
      ...unavailable,
      ...(options.profileAvailable
        ? {
            profile: {
              available: true,
              activeModel: {
                provider: "openai",
                reasoningEffort: "medium",
              },
              activeProfile: null,
              apiMode: "stream",
              refreshProfiles: vi.fn(),
              setApiMode: vi.fn(),
              setModel: vi.fn(),
              switchProfile: vi.fn(),
            },
          }
        : {}),
      ...(options.customAddOns ? { custom: options.customAddOns } : {}),
      ...(options.queue ? { queue: options.queue } : {}),
    },
  });
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ComposerInput slim mode capability gating", () => {
  it("does not render ModelChip or ReasoningEffortSelect when profile.available is false", () => {
    const contract = makeContract({ profileAvailable: false });
    const { container } = render(
      <ChatContractProvider contract={contract}>
        <ComposerInput slim />
      </ChatContractProvider>,
    );

    expect(container.querySelector(".lens-composer-slim-row")).not.toBeNull();
    expect(container.querySelector(".lens-composer-model-chip")).toBeNull();
    expect(container.querySelector(".lens-composer-effort")).toBeNull();
  });

  it("renders ModelChip and ReasoningEffortSelect in slim mode when profile.available is true", () => {
    const contract = makeContract({ profileAvailable: true });
    const { container } = render(
      <ChatContractProvider contract={contract}>
        <ComposerInput slim />
      </ChatContractProvider>,
    );

    expect(container.querySelector(".lens-composer-model-chip")).not.toBeNull();
    expect(container.querySelector(".lens-composer-effort")).not.toBeNull();
  });

  it("renders available custom add-ons consistently in slim mode", () => {
    const contract = makeContract({
      presentation: "thread",
      profileAvailable: false,
      customAddOns: [
        {
          id: "live-addon",
          label: "Live Add-On",
          capability: { available: true },
        },
        {
          id: "hidden-addon",
          label: "Hidden Add-On",
          capability: { available: false, reason: "off" },
        },
      ],
    });
    const { container } = render(
      <ChatContractProvider contract={contract}>
        <ComposerInput slim />
      </ChatContractProvider>,
    );

    const liveChip = container.querySelector('[data-addon="live-addon"]');
    expect(liveChip?.textContent).toBe("Live Add-On");
    expect(container.querySelector('[data-addon="hidden-addon"]')).toBeNull();
  });
});

describe("ComposerInput scoped focus and draft events", () => {
  it("isolates targeted lens:composer-set-draft and lens:composer-focus between mounted composers", () => {
    const contractA = makeContract({ chatId: "chat-a", sessionId: "session-a" });
    const contractB = makeContract({ chatId: "chat-b", sessionId: "session-b" });

    render(
      <>
        <ChatContractProvider contract={contractA}>
          <ComposerInput placeholder="Composer A" defaultValue="Initial A" />
        </ChatContractProvider>
        <ChatContractProvider contract={contractB}>
          <ComposerInput placeholder="Composer B" defaultValue="Initial B" />
        </ChatContractProvider>
      </>,
    );

    const inputA = screen.getByPlaceholderText("Composer A") as HTMLTextAreaElement;
    const inputB = screen.getByPlaceholderText("Composer B") as HTMLTextAreaElement;

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: { text: "Targeted for A", sessionId: "session-a" },
        }),
      );
    });

    expect(inputA.value).toBe("Targeted for A");
    expect(inputB.value).toBe("Initial B");
    expect(document.activeElement).toBe(inputA);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: { text: "Targeted for B", chatId: "chat-b" },
        }),
      );
    });

    expect(inputA.value).toBe("Targeted for A");
    expect(inputB.value).toBe("Targeted for B");
    expect(document.activeElement).toBe(inputB);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-focus", {
          detail: { sessionId: "session-a" },
        }),
      );
    });
    expect(document.activeElement).toBe(inputA);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-focus", {
          detail: { chatId: "chat-b" },
        }),
      );
    });
    expect(document.activeElement).toBe(inputB);
  });

  it("preserves backward-compatible handling when event target ids are omitted", () => {
    const contract = makeContract({ chatId: "chat-only", sessionId: "session-only" });
    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput placeholder="Legacy composer" />
      </ChatContractProvider>,
    );

    const input = screen.getByPlaceholderText("Legacy composer") as HTMLTextAreaElement;

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: { text: "Untargeted draft" },
        }),
      );
    });
    expect(input.value).toBe("Untargeted draft");
    expect(document.activeElement).toBe(input);

    input.blur();
    act(() => {
      window.dispatchEvent(new CustomEvent("lens:composer-focus"));
    });
    expect(document.activeElement).toBe(input);
  });
});

describe("DurableQueueRow keyboard inline edit", () => {
  it("saves on Enter, discards on Escape, and ignores IME composing keys", async () => {
    const editQueuedMessage = vi.fn().mockResolvedValue(undefined);
    const contract = makeContract({
      queue: {
        available: true,
        authority: "runtime",
        revision: 3,
        pendingMessages: [
          {
            id: "q-1",
            commandId: "cmd-1",
            content: "Original queued prompt",
            timestamp: 1000,
            state: "queued",
            revision: 3,
          },
        ],
        editQueuedMessage,
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar />
      </ChatContractProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    const editInput = screen.getByRole("textbox", {
      name: "Edit queued message",
    }) as HTMLInputElement;
    fireEvent.change(editInput, { target: { value: "Edited via keyboard" } });

    // IME composition Enter/Escape must not save or discard.
    fireEvent.keyDown(editInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(editInput, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(editInput, { key: "Escape", isComposing: true });
    expect(editQueuedMessage).not.toHaveBeenCalled();
    expect(
      screen.getByRole("textbox", { name: "Edit queued message" }),
    ).toBeTruthy();

    // Non-composing Enter saves and closes inline edit.
    fireEvent.keyDown(editInput, { key: "Enter" });
    await waitFor(() => {
      expect(editQueuedMessage).toHaveBeenCalledTimes(1);
    });
    expect(editQueuedMessage).toHaveBeenCalledWith("q-1", "Edited via keyboard", 3);
    await waitFor(() => {
      expect(
        screen.queryByRole("textbox", { name: "Edit queued message" }),
      ).toBeNull();
    });

    // Escape discards edits without calling editQueuedMessage again.
    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    const secondInput = screen.getByRole("textbox", {
      name: "Edit queued message",
    }) as HTMLInputElement;
    fireEvent.change(secondInput, { target: { value: "Throw away draft" } });
    fireEvent.keyDown(secondInput, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Edit queued message" }),
    ).toBeNull();
    expect(editQueuedMessage).toHaveBeenCalledTimes(1);
  });
});
