// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Resolve the real lazy renderer before hover can start overlapping module loads.
beforeAll(async () => {
  await import("@/ui/features/chat/rendering/StreamdownMarkdown");
}, 30_000);

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReferenceScope, ReferenceText } from "../ReferenceLink";
import {
  registerScopedReferenceKind,
  type ChannelPeekLiveState,
  type ChannelPeekSession,
} from "../references";
import { resetReferenceDataForTests } from "./referenceData";
import { resetAgentPeekDraftsForTests } from "./agentPeekDrafts";

function createControlledChannelSession(initial: ChannelPeekLiveState | null) {
  let state = initial;
  const listeners = new Set<() => void>();
  const setExpanded = vi.fn();
  const session: ChannelPeekSession = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setExpanded,
  };
  const setState = (next: ChannelPeekLiveState | null) => {
    state = next;
    for (const listener of listeners) listener();
  };
  return { session, setState, setExpanded };
}

function hover(node: Element) {
  fireEvent.pointerEnter(node, { pointerType: "mouse" });
  fireEvent.pointerMove(node, { pointerType: "mouse" });
}

describe("ChannelPeekCard (reply in place)", () => {
  let unregister: (() => void) | null = null;

  beforeEach(() => {
    resetReferenceDataForTests();
    resetAgentPeekDraftsForTests();
  });

  afterEach(() => {
    unregister?.();
    unregister = null;
    cleanup();
    resetReferenceDataForTests();
    resetAgentPeekDraftsForTests();
  });

  function mountChannel(
    initial: ChannelPeekLiveState | null,
    entryId = "http://gw\n1\n#Nexus",
  ) {
    const controlled = createControlledChannelSession(initial);
    unregister = registerScopedReferenceKind({
      id: "test.nexus/channel",
      grammar: { type: "sigil-name", sigil: "#" },
      provider: {
        index: (scope) =>
          scope.gateway === "http://gw"
            ? new Map([["Nexus", { id: entryId, label: "#Nexus" }]])
            : null,
        confirm: () => ({ mode: "thread", target: "Nexus" }),
        openChannelPeekSession: () => controlled.session,
      },
      open: vi.fn(() => true),
    });
    const view = render(
      <ReferenceScope value={{ gateway: "http://gw" }}>
        <ReferenceText text="Discuss in #Nexus" />
      </ReferenceScope>,
    );
    return { ...controlled, view };
  }

  it("shows messages and posts in place with Enter, keeping Shift+Enter as newline", async () => {
    const send = vi.fn(async () => undefined);
    mountChannel({
      name: "Nexus",
      members: 2,
      messages: [
        { from: "Operator One", when: 1_700_000_000_000, text: "there should be no detach key though" },
        { from: "triage", when: 1_700_000_060_000, text: "Noted: no detach key." },
      ],
      canSend: true,
      send,
    });

    const chip = screen.getByRole("button", { name: "#Nexus" });
    hover(chip);

    const dialog = await screen.findByRole("dialog", { name: "#Nexus preview" }, { timeout: 2000 });
    expect(dialog.getAttribute("data-expanded")).toBe("true");
    expect(dialog.querySelector('.lens-peek-lead[data-lead="channel"] svg.lens-refchip-icon')).not.toBeNull();
    expect(dialog.querySelector(".lens-refchip-amp")).toBeNull();
    expect(dialog.textContent).toContain("Nexus");
    expect(dialog.textContent).toContain("2 members");
    expect(dialog.textContent).toContain("Noted: no detach key.");

    const input = screen.getByRole("textbox", { name: "Message #Nexus" }) as HTMLTextAreaElement;
    const sendBtn = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    fireEvent.change(input, { target: { value: "line 1" } });
    expect(sendBtn.disabled).toBe(false);

    // Shift+Enter does not submit.
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(send).not.toHaveBeenCalled();

    // Enter posts in place and clears the draft.
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith("line 1"));
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("picks a channel mention before Enter sends the plain draft", async () => {
    const send = vi.fn(async () => undefined);
    mountChannel({
      name: "Nexus", members: 2, messages: [], send,
      mentions: {
        candidates: [{ key: "1", label: "Alice", seed: "1", pm: false, projectId: null }],
        reachOf: () => ({ notified: true, reason: null }),
      },
    });
    hover(screen.getByRole("button", { name: "#Nexus" }));
    const input = await screen.findByRole("textbox", { name: "Message #Nexus" }, { timeout: 2000 });
    fireEvent.change(input, { target: { value: "Hi @Al" } });
    expect(await screen.findByRole("option", { name: "Alice" })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    expect(input.parentElement?.querySelector('[data-mention="Alice"]')).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith("Hi @Alice"));
  });

  it("restores draft and shows alert when sending fails, and disables composer when unavailable", async () => {
    const send = vi.fn(async () => {
      throw new Error("Disconnected from Nexus; message was not sent.");
    });
    const { setState } = mountChannel({
      name: "Nexus",
      members: 2,
      messages: [],
      canSend: true,
      send,
    });

    hover(screen.getByRole("button", { name: "#Nexus" }));
    const input = (await screen.findByRole("textbox", { name: "Message #Nexus" }, { timeout: 2000 })) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "keep my draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Disconnected from Nexus");
    expect(input.value).toBe("keep my draft");

    act(() => {
      setState({
        name: "Nexus",
        members: 2,
        messages: [],
        canSend: false,
        cannotSendReason: "Disconnected from Nexus",
      });
    });
    expect(input.disabled).toBe(true);
    expect(input.placeholder).toBe("Disconnected from Nexus");
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders nothing while channel history is unavailable (null snapshot)", async () => {
    mountChannel(null);
    hover(screen.getByRole("button", { name: "#Nexus" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
