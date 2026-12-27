// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { ChatPanel } from "../ChatPanel";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { describeDesigns, showWaiting } from "@/testing/composerDesigns";
import { ComposerInput } from "./ComposerInput";
import { ChatComposerOwnerProvider } from "./composerRouting";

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
  surfaceId?: string;
  scope?: ChatContract["core"]["identity"]["scope"];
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
        scope: options.scope ?? "primary",
        sessionId: options.sessionId === undefined ? "session-1" : options.sessionId,
        ...(options.surfaceId ? { surfaceId: options.surfaceId } : {}),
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

// story 2: one composer for every chat; the slim variant retired with
// the floating window, so its capability gating is held by the one composer.
describe("ComposerInput capability gating", () => {
  it("does not render ModelChip or ReasoningEffortSelect when profile.available is false", () => {
    const contract = makeContract({ profileAvailable: false });
    const { container } = render(
      <ChatContractProvider contract={contract}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    expect(container.querySelector(".lens-composer-chrome")).not.toBeNull();
    expect(container.querySelector(".lens-composer-model-chip")).toBeNull();
    expect(container.querySelector(".lens-composer-effort")).toBeNull();
  });

  it("renders ModelChip and ReasoningEffortSelect when profile.available is true", () => {
    const contract = makeContract({ profileAvailable: true });
    const { container } = render(
      <ChatContractProvider contract={contract}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    expect(container.querySelector(".lens-composer-model-chip")).not.toBeNull();
    expect(container.querySelector(".lens-composer-effort")).not.toBeNull();
  });

  it("renders available custom add-ons consistently", () => {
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
        <ComposerInput />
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

  it("isolates same-session main and split panes by originating composerInstanceId and single-owner routing", () => {
    const mainContract = makeContract({
      chatId: "chat-main",
      surfaceId: "chat-main",
      sessionId: "session-shared",
      scope: "primary",
    });
    const splitContract = makeContract({
      chatId: "chat-split",
      surfaceId: "chat-split",
      sessionId: "session-shared",
      scope: "secondary",
    });

    render(
      <>
        <ChatComposerOwnerProvider ownerId="owner-main">
          <ChatContractProvider contract={mainContract}>
            <ComposerInput placeholder="Main composer" defaultValue="Main initial" />
          </ChatContractProvider>
        </ChatComposerOwnerProvider>
        <ChatComposerOwnerProvider ownerId="owner-split">
          <ChatContractProvider contract={splitContract}>
            <ComposerInput placeholder="Split composer" defaultValue="Split independent draft" />
          </ChatContractProvider>
        </ChatComposerOwnerProvider>
      </>,
    );

    const mainInput = screen.getByPlaceholderText("Main composer") as HTMLTextAreaElement;
    const splitInput = screen.getByPlaceholderText("Split composer") as HTMLTextAreaElement;

    // Explicit originating composerInstanceId routes ONLY to main pane; split keeps its own draft & never steals focus.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: {
            text: "Edit on main",
            sessionId: "session-shared",
            composerInstanceId: "owner-main",
            targetRequired: true,
          },
        }),
      );
    });

    expect(mainInput.value).toBe("Edit on main");
    expect(splitInput.value).toBe("Split independent draft");
    expect(document.activeElement).toBe(mainInput);

    // Even a session-only event without composerInstanceId picks ONE owner (main primary) and never clobbers split.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: {
            text: "Session-only draft",
            sessionId: "session-shared",
          },
        }),
      );
    });

    expect(mainInput.value).toBe("Session-only draft");
    expect(splitInput.value).toBe("Split independent draft");
    expect(document.activeElement).toBe(mainInput);

    // Explicitly targeting split routes ONLY to split and leaves main untouched.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: {
            text: "Edit on split",
            sessionId: "session-shared",
            composerInstanceId: "owner-split",
            targetRequired: true,
          },
        }),
      );
    });

    expect(mainInput.value).toBe("Session-only draft");
    expect(splitInput.value).toBe("Edit on split");
    expect(document.activeElement).toBe(splitInput);
  });

  it("routes only to the visible maximized pane when an underlying pane shares the same sessionId and surfaceId", () => {
    const sharedContract = makeContract({
      chatId: "chat-pane-1",
      surfaceId: "chat-pane-1",
      sessionId: "session-max",
      scope: "primary",
    });

    // Simulate real TiledLayout DOM: underlying pane remains mounted inside
    // .lens-tiled-content while .lens-tile-maximized-layer covers it with a second copy
    // sharing the exact same surfaceId, chatId, and sessionId.
    render(
      <div className="lens-tiled-content">
        <div className="lens-tiled-content-row">
          <div className="lens-tiled-main">
            <ChatComposerOwnerProvider ownerId="owner-underlying">
              <ChatContractProvider contract={sharedContract}>
                <ComposerInput placeholder="Underlying composer" defaultValue="Underlying draft" />
              </ChatContractProvider>
            </ChatComposerOwnerProvider>
          </div>
        </div>
        <div className="lens-tile-maximized-layer">
          <ChatComposerOwnerProvider ownerId="owner-maximized">
            <ChatContractProvider contract={sharedContract}>
              <ComposerInput placeholder="Maximized composer" defaultValue="Maximized draft" />
            </ChatContractProvider>
          </ChatComposerOwnerProvider>
        </div>
      </div>,
    );

    const underlyingInput = screen.getByPlaceholderText("Underlying composer") as HTMLTextAreaElement;
    const maximizedInput = screen.getByPlaceholderText("Maximized composer") as HTMLTextAreaElement;

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: {
            text: "Draft for maximized",
            sessionId: "session-max",
            surfaceId: "chat-pane-1",
          },
        }),
      );
    });

    expect(underlyingInput.value).toBe("Underlying draft");
    expect(maximizedInput.value).toBe("Draft for maximized");
    expect(document.activeElement).toBe(maximizedInput);

    // Also verify explicit hidden/display:none underlying pane is never targeted.
    cleanup();
    render(
      <>
        <div hidden>
          <ChatComposerOwnerProvider ownerId="owner-hidden">
            <ChatContractProvider contract={sharedContract}>
              <ComposerInput placeholder="Hidden composer" defaultValue="Hidden draft" />
            </ChatContractProvider>
          </ChatComposerOwnerProvider>
        </div>
        <div>
          <ChatComposerOwnerProvider ownerId="owner-visible">
            <ChatContractProvider contract={sharedContract}>
              <ComposerInput placeholder="Visible composer" defaultValue="Visible draft" />
            </ChatContractProvider>
          </ChatComposerOwnerProvider>
        </div>
      </>,
    );

    const hiddenInput = screen.getByPlaceholderText("Hidden composer") as HTMLTextAreaElement;
    const visibleInput = screen.getByPlaceholderText("Visible composer") as HTMLTextAreaElement;

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-focus", {
          detail: { sessionId: "session-max", surfaceId: "chat-pane-1" },
        }),
      );
    });
    expect(document.activeElement).toBe(visibleInput);
    expect(hiddenInput.value).toBe("Hidden draft");
  });

  it("revalidates ownership and visibility inside deferred requestAnimationFrame before focusing", () => {
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      queuedFrames.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      queuedFrames.delete(id);
    });

    const contractSessionA = makeContract({
      chatId: "chat-1",
      surfaceId: "chat-1",
      sessionId: "session-A",
    });
    const contractSessionB = makeContract({
      chatId: "chat-1",
      surfaceId: "chat-1",
      sessionId: "session-B",
    });

    const { rerender } = render(
      <div data-testid="pane-wrapper">
        <ChatComposerOwnerProvider ownerId="owner-1">
          <ChatContractProvider contract={contractSessionA}>
            <ComposerInput placeholder="Deferred composer" />
          </ChatContractProvider>
        </ChatComposerOwnerProvider>
      </div>,
    );

    const otherButton = document.createElement("button");
    document.body.appendChild(otherButton);
    otherButton.focus();

    try {
      // 1. Schedule deferred focus while pane owns session-A, then switch pane to session-B before rAF fires.
      act(() => {
        window.dispatchEvent(
          new CustomEvent("lens:composer-focus", {
            detail: {
              sessionId: "session-A",
              composerInstanceId: "owner-1",
              targetRequired: true,
            },
          }),
        );
      });
      expect(queuedFrames.size).toBeGreaterThan(0);

      rerender(
        <div data-testid="pane-wrapper">
          <ChatComposerOwnerProvider ownerId="owner-1">
            <ChatContractProvider contract={contractSessionB}>
              <ComposerInput placeholder="Deferred composer" />
            </ChatContractProvider>
          </ChatComposerOwnerProvider>
        </div>,
      );

      act(() => {
        for (const [id, cb] of Array.from(queuedFrames.entries())) {
          queuedFrames.delete(id);
          cb(0);
        }
      });

      expect(document.activeElement).toBe(otherButton);

      // 2. Schedule deferred focus while visible, then hide the pane before rAF fires.
      act(() => {
        window.dispatchEvent(
          new CustomEvent("lens:composer-focus", {
            detail: {
              sessionId: "session-B",
              composerInstanceId: "owner-1",
              targetRequired: true,
            },
          }),
        );
      });
      screen.getByTestId("pane-wrapper").setAttribute("hidden", "");

      act(() => {
        for (const [id, cb] of Array.from(queuedFrames.entries())) {
          queuedFrames.delete(id);
          cb(0);
        }
      });

      expect(document.activeElement).toBe(otherButton);
    } finally {
      otherButton.remove();
    }
  });

  it("never broadcasts when targetRequired is true and target identifiers are missing", () => {
    const contract = makeContract({ chatId: "chat-only", sessionId: "session-only" });
    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput placeholder="Guarded composer" defaultValue="Keep me" />
      </ChatContractProvider>,
    );

    const input = screen.getByPlaceholderText("Guarded composer") as HTMLTextAreaElement;

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: { text: "Lost target draft", targetRequired: true },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("lens:composer-focus", {
          detail: { targetRequired: true },
        }),
      );
    });

    expect(input.value).toBe("Keep me");
    expect(document.activeElement).not.toBe(input);
  });

  it("routes Edit clicked inside one mounted ChatPanel only to that ChatPanel's ComposerInput in a same-session split", async () => {
    const userMessage = {
      id: "u1",
      kind: "message" as const,
      role: "user" as const,
      content: "Edit on main",
      timestamp: 100,
    };
    const editMessage = vi.fn(
      (
        _ordinal: number,
        _messageId: string,
        content: string,
        options?: { composerInstanceId?: string },
      ) => {
        window.dispatchEvent(
          new CustomEvent("lens:composer-set-draft", {
            detail: {
              text: content,
              sessionId: "session-shared",
              targetRequired: true,
              ...(options?.composerInstanceId
                ? { composerInstanceId: options.composerInstanceId }
                : {}),
            },
          }),
        );
      },
    );
    const unavailable = createUnavailableChatAddOns("not available");
    const makePanelContract = (chatId: string, scope: "primary" | "secondary"): ChatContract =>
      buildChatContract({
        core: {
          identity: {
            chatId,
            surfaceId: chatId,
            scope,
            sessionId: "session-shared",
          },
          transcript: {
            hydrationStatus: "idle",
            messages: [userMessage],
            projectionMode: "current_surface",
            rows: [userMessage],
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
          history: {
            available: true,
            branchFromMessage: vi.fn(),
            editMessage,
            listRewindSnapshots: vi.fn().mockResolvedValue([]),
            rewindTo: vi.fn(),
          },
        },
      });

    render(
      <>
        <ChatPanel
          contract={makePanelContract("chat-main", "primary")}
          surfaceId="chat-main"
          composer={<ComposerInput placeholder="Main panel input" defaultValue="Main before" />}
        />
        <ChatPanel
          contract={makePanelContract("chat-split", "secondary")}
          surfaceId="chat-split"
          composer={<ComposerInput placeholder="Split panel input" defaultValue="Split before" />}
        />
      </>,
    );

    const editButtons = screen.getAllByRole("button", { name: "Edit message" });
    expect(editButtons).toHaveLength(2);
    const mainInput = screen.getByPlaceholderText("Main panel input") as HTMLTextAreaElement;
    const splitInput = screen.getByPlaceholderText("Split panel input") as HTMLTextAreaElement;

    fireEvent.click(editButtons[0]!);

    await waitFor(() => {
      expect(editMessage).toHaveBeenCalledTimes(1);
    });
    expect(editMessage).toHaveBeenCalledWith(1, "u1", "Edit on main", {
      composerInstanceId: mainInput.dataset.composerInstanceId,
    });
    expect(mainInput.value).toBe("Edit on main");
    expect(splitInput.value).toBe("Split before");
    expect(document.activeElement).toBe(mainInput);
  });
});

describeDesigns("DurableQueueRow keyboard inline edit", () => {
  it("focuses the inline input on Edit, saves on Enter, discards on Escape, restores focus, and ignores IME composing keys", async () => {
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
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    showWaiting();

    const editButton = screen.getByRole("button", { name: "Edit queued message" });
    editButton.focus();
    fireEvent.click(editButton);
    const editInput = screen.getByRole("textbox", {
      name: "Edit queued message",
    }) as HTMLInputElement;
    expect(document.activeElement).toBe(editInput);
    fireEvent.change(editInput, { target: { value: "Edited via keyboard" } });

    // IME composition Enter/Escape must not save or discard.
    fireEvent.keyDown(editInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(editInput, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(editInput, { key: "Escape", isComposing: true });
    expect(editQueuedMessage).not.toHaveBeenCalled();
    expect(
      screen.getByRole("textbox", { name: "Edit queued message" }),
    ).toBeTruthy();

    // Non-composing Enter saves, closes inline edit, and restores focus to Edit button.
    fireEvent.keyDown(editInput, { key: "Enter" });
    await waitFor(() => {
      expect(editQueuedMessage).toHaveBeenCalledTimes(1);
    });
    expect(editQueuedMessage).toHaveBeenCalledWith("q-1", "Edited via keyboard", 3);
    await waitFor(() => {
      expect(
        screen.queryByRole("textbox", { name: "Edit queued message" }),
      ).toBeNull();
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Edit queued message" }),
      );
    });

    // Escape discards edits without calling editQueuedMessage again and restores focus to Edit button.
    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    const secondInput = screen.getByRole("textbox", {
      name: "Edit queued message",
    }) as HTMLInputElement;
    expect(document.activeElement).toBe(secondInput);
    fireEvent.change(secondInput, { target: { value: "Throw away draft" } });
    fireEvent.keyDown(secondInput, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Edit queued message" }),
    ).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edit queued message" }),
    );
    expect(editQueuedMessage).toHaveBeenCalledTimes(1);
  });
});

describe("ComposerInput busy-lane queue capability gating", () => {
  it("disables Send with an honest non-queue label and blocks Enter when busy without queue, steer, or submit-by-default", () => {
    const submit = vi.fn();
    const unavailable = createUnavailableChatAddOns("secondary pane has no queue");
    const busyNoQueue = buildChatContract({
      core: {
        identity: {
          chatId: "egregore.session:s-busy",
          scope: "secondary",
          sessionId: "s-busy",
        },
        transcript: {
          hydrationStatus: "idle",
          messages: [],
          projectionMode: "activity_surface",
          rows: [],
          snapshot: null,
          toolCalls: [],
          viewport: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit,
          stop: vi.fn(),
        },
        lifecycle: {
          activeSessionMeta: null,
          bootError: null,
          inFlight: true,
          ready: true,
          status: "running",
        },
      },
      addOns: unavailable,
    });

    render(
      <ChatContractProvider contract={busyNoQueue}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    const textarea = screen.getByPlaceholderText(
      "Wait for current turn to finish…",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "hold this draft" } });

    expect(screen.queryByRole("button", { name: /queue/i })).toBeNull();
    const sendButton = screen.getByRole("button", {
      name: "Wait for current turn to finish",
    }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    expect(sendButton.title).toBe("Wait for current turn to finish");

    fireEvent.click(sendButton);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(submit).not.toHaveBeenCalled();
    expect(textarea.value).toBe("hold this draft");
  });
});
