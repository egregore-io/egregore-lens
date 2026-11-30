// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildChatContract,
  createUnavailableChatAddOns,
} from "@/ui/workbench/contracts";
import { ExtensionAssistantComposer } from "./chat";

afterEach(() => {
  cleanup();
});

describe("ExtensionAssistantComposer", () => {
  it("can render from a ChatContract core with explicit unavailable add-ons", () => {
    const chat = buildChatContract({
      core: {
        identity: {
          chatId: "assistant-chat",
          scope: "extension-assistant",
          sessionId: "session-123456789",
          surfaceId: "surface-assistant",
        },
        transcript: {
          hydrationStatus: "idle",
          messages: [
            {
              id: "m1",
              role: "user",
              content: "Capture this",
              timestamp: 1,
            },
          ],
          projectionMode: "current_surface",
          rows: [],
          snapshot: null,
          toolCalls: [],
          viewport: null,
        },
        composer: {
          mode: "stream",
          placeholder: "Ask through contract",
          readonly: false,
          submit() {},
        },
        lifecycle: {
          activeSessionMeta: null,
          bootError: null,
          inFlight: false,
          ready: true,
          status: "ready",
        },
      },
      addOns: createUnavailableChatAddOns("assistant add-on unavailable"),
    });

    const markup = renderToStaticMarkup(
      <ExtensionAssistantComposer chat={chat} />,
    );

    expect(chat.addOns.profile.available).toBe(false);
    expect(chat.core.identity.scope).toBe("extension-assistant");
    expect(markup).toContain('placeholder="Ask through contract"');
    expect(markup).toContain("lens-ext-composer-textarea");
  });

  it("blocks duplicate turns on rapid double-Enter and ignores IME composing Enter", async () => {
    let resolveSubmit!: () => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    render(<ExtensionAssistantComposer onSubmit={onSubmit} placeholder="Ask assistant" />);
    const textarea = screen.getByPlaceholderText("Ask assistant") as HTMLTextAreaElement;
    const sendButton = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;

    fireEvent.change(textarea, { target: { value: "Summarize blockers" } });

    // IME composing Enter and Shift+Enter must not submit.
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();

    // Rapid double-Enter + button click while first submit is still in flight.
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.click(sendButton);

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("Summarize blockers");
    expect(sendButton.disabled).toBe(true);

    await act(async () => {
      resolveSubmit();
    });

    await waitFor(() => {
      expect(textarea.value).toBe("");
    });

    // Subsequent prompt after resolution succeeds.
    fireEvent.change(textarea, { target: { value: "Follow-up prompt" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenLastCalledWith("Follow-up prompt");
  });

  it("preserves newer typed text when a late successful send resolves", async () => {
    let resolveSubmit!: () => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    render(<ExtensionAssistantComposer onSubmit={onSubmit} placeholder="Ask assistant" />);
    const textarea = screen.getByPlaceholderText("Ask assistant") as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: "First question" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("First question");

    // User begins typing a follow-up while the first send is still in flight.
    fireEvent.change(textarea, { target: { value: "Newer follow-up text" } });

    await act(async () => {
      resolveSubmit();
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", false);
    });
    expect(textarea.value).toBe("Newer follow-up text");
  });
});
