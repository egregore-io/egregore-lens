// @vitest-environment jsdom
// T-481: Agent peek card with chat in place (v4 approved design).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReferenceScope, ReferenceText } from "../ReferenceLink";
import {
  registerScopedReferenceKind,
  type AgentPeekLiveState,
  type AgentPeekSession,
  type AgentPeekWaitingRequest,
} from "../references";
import { resetAgentPeekDraftsForTests } from "./agentPeekDrafts";
import { resetReferenceDataForTests } from "./referenceData";
import { PEEK_CLOSE_DELAY_MS } from "./ReferencePeek";

const GATEWAY = { gateway: "http://g" };

type AgentStateHarness = {
  state: AgentPeekLiveState;
  emit: (patch: Partial<AgentPeekLiveState>) => void;
  openRailSpy: ReturnType<typeof vi.fn>;
  openMainSpy: ReturnType<typeof vi.fn>;
  sendSpy: ReturnType<typeof vi.fn>;
};

const disposers: Array<() => void> = [];

function createAgentHarness(initial: Partial<AgentPeekLiveState> = {}): AgentStateHarness {
  const openRailSpy = vi.fn(() => true);
  const openMainSpy = vi.fn();
  const sendSpy = vi.fn(async (_text: string) => undefined);
  const listeners = new Set<() => void>();

  let state: AgentPeekLiveState = {
    name: "Bob",
    harness: "codex",
    state: "working",
    work: "Reviewing T-481",
    liveTool: { name: "bash", title: "npm run test -- ReferencePeek.interaction.test.tsx" },
    messages: [
      { id: "m1", mine: true, author: "Earl", body: "Check that hover closes on scroll.", when: Date.now() - 60_000 },
      { id: "m2", mine: false, author: "Bob", body: "Will do. Running the interaction tests now.", when: Date.now() - 30_000 },
    ],
    canSend: true,
    send: sendSpy,
    openMain: openMainSpy,
    ...initial,
  };

  const session: AgentPeekSession = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const emit = (patch: Partial<AgentPeekLiveState>) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  disposers.push(
    registerScopedReferenceKind({
      id: "test.nexus/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) =>
          scope.gateway === GATEWAY.gateway
            ? new Map([[state.name, { id: `g\na_${state.name}\ns_${state.name}`, label: state.name }]])
            : null,
        confirm: (token) => ({ target: token }),
        openPeekSession: () => session,
      },
      open: openRailSpy,
    }),
  );

  return {
    get state() {
      return state;
    },
    emit,
    openRailSpy,
    openMainSpy,
    sendSpy,
  };
}

function hover(element: Element) {
  fireEvent.pointerEnter(element, { pointerType: "mouse" });
  fireEvent.pointerMove(element, { pointerType: "mouse" });
}

function leave(element: Element) {
  fireEvent.pointerLeave(element, { pointerType: "mouse" });
}

const waitMs = (ms: number) => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, ms));
});

const agentChip = (name = "Bob") =>
  screen.getByRole("button", { name: new RegExp(`@${name}`) });

beforeEach(() => {
  resetReferenceDataForTests();
  resetAgentPeekDraftsForTests();
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  await act(async () => undefined);
});

describe("T-481 agent peek card with chat in place", () => {
  it("hover opens small card without message box; chevron expands & focuses composer; chevron collapses", async () => {
    createAgentHarness();
    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ask @Bob about T-481" />
      </ReferenceScope>,
    );

    hover(agentChip());
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(dialog.textContent).toContain("Will do. Running the interaction tests now."));

    expect(dialog.getAttribute("data-peek")).toBe("agent");
    expect(dialog.getAttribute("data-expanded")).toBe("false");
    expect(within(dialog).queryByRole("textbox", { name: "Message Bob" })).toBeNull();
    expect(within(dialog).queryByRole("log")).toBeNull();

    const expandChevron = within(dialog).getByRole("button", { name: "Expand chat" });
    expect(expandChevron.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expandChevron);

    const input = await within(dialog).findByRole("textbox", { name: "Message Bob" });
    expect(dialog.getAttribute("data-expanded")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(within(dialog).getByRole("log", { name: "Conversation with Bob" })).toBeTruthy();

    const collapseChevron = within(dialog).getByRole("button", { name: "Collapse" });
    expect(collapseChevron.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(collapseChevron);

    await waitFor(() => expect(dialog.getAttribute("data-expanded")).toBe("false"));
    expect(within(dialog).queryByRole("textbox", { name: "Message Bob" })).toBeNull();
  });

  it("clicking the latest message preview expands in place and focuses the message box", async () => {
    createAgentHarness();
    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ask @Bob" />
      </ReferenceScope>,
    );

    hover(agentChip());
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    const latest = await within(dialog).findByRole("button", {
      name: /Will do\. Running the interaction tests now\./,
    });
    fireEvent.click(latest);

    const input = await within(dialog).findByRole("textbox", { name: "Message Bob" });
    expect(dialog.getAttribute("data-expanded")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("clicking an agent mention chip opens the card already expanded with message box focused", async () => {
    const harness = createAgentHarness();
    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ping @Bob" />
      </ReferenceScope>,
    );

    fireEvent.click(agentChip());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("data-expanded")).toBe("true");
    const input = await within(dialog).findByRole("textbox", { name: "Message Bob" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    // Clicking the chip must NOT immediately jump away to right rail or main area.
    expect(harness.openRailSpy).not.toHaveBeenCalled();
    expect(harness.openMainSpy).not.toHaveBeenCalled();
  });

  it("small card closes on pointer leave and scroll; expanded card stays open on leave & scroll and closes on Escape or outside click even with draft", async () => {
    createAgentHarness();
    render(
      <>
        <div data-testid="feed" style={{ overflowY: "auto" }}>
          <ReferenceScope value={GATEWAY}>
            <ReferenceText text="Check @Bob" />
          </ReferenceScope>
        </div>
        <button type="button">Outside target</button>
      </>,
    );

    // Small card closes on pointer leave.
    hover(agentChip());
    const smallDialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(smallDialog.textContent).toContain("Bob"));
    leave(agentChip());
    await waitMs(PEEK_CLOSE_DELAY_MS + 80);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Small card closes on scroll.
    hover(agentChip());
    await screen.findByRole("dialog", {}, { timeout: 2000 });
    fireEvent.scroll(screen.getByTestId("feed"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Expanded card stays open on pointer leave and scroll.
    fireEvent.click(agentChip());
    const expanded = await screen.findByRole("dialog");
    const input = await within(expanded).findByRole("textbox", { name: "Message Bob" });
    fireEvent.change(input, { target: { value: "Unsent note for Bob" } });
    leave(expanded);
    fireEvent.scroll(screen.getByTestId("feed"));
    await waitMs(PEEK_CLOSE_DELAY_MS + 80);
    expect(screen.getByRole("dialog")).toBe(expanded);

    // Escape closes expanded card EVEN with unsent draft.
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Reopen restores draft; click elsewhere closes EVEN with unsent draft.
    fireEvent.click(agentChip());
    const reopened = await screen.findByRole("dialog");
    const restoredInput = (await within(reopened).findByRole("textbox", { name: "Message Bob" })) as HTMLTextAreaElement;
    expect(restoredInput.value).toBe("Unsent note for Bob");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside target" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("preserves unsent draft per agent, marks chip with data-has-draft, clears on send, and displays streamed reply", async () => {
    const harness = createAgentHarness();
    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ping @Bob" />
      </ReferenceScope>,
    );

    const chip = agentChip();
    expect(chip.getAttribute("data-has-draft")).toBeNull();

    fireEvent.click(chip);
    const dialog = await screen.findByRole("dialog");
    const input = (await within(dialog).findByRole("textbox", { name: "Message Bob" })) as HTMLTextAreaElement;

    // Shift+Enter inserts newline and does not send.
    fireEvent.change(input, { target: { value: "Line 1" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(harness.sendSpy).not.toHaveBeenCalled();

    // Closing preserves draft and marks chip.
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(chip.getAttribute("data-has-draft")).toBe("true");
    expect(chip.querySelector(".lens-refchip-draft")).not.toBeNull();

    // Reopen restores draft and Enter sends.
    fireEvent.click(chip);
    const dialog2 = await screen.findByRole("dialog");
    const input2 = (await within(dialog2).findByRole("textbox", { name: "Message Bob" })) as HTMLTextAreaElement;
    expect(input2.value).toBe("Line 1");

    fireEvent.keyDown(input2, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(harness.sendSpy).toHaveBeenCalledWith("Line 1"));
    await waitFor(() => expect(input2.value).toBe(""));
    expect(chip.getAttribute("data-has-draft")).toBeNull();

    // Streamed reply updates the open transcript live.
    act(() => {
      harness.emit({
        messages: [
          ...harness.state.messages,
          { id: "m3", mine: true, author: "Earl", body: "Line 1", when: Date.now() },
          { id: "m4", mine: false, author: "Bob", body: "Noted. Running", when: Date.now(), streaming: true },
        ],
      });
    });
    await waitFor(() => expect(within(dialog2).getByRole("log").textContent).toContain("Noted. Running"));
    expect(dialog2.querySelector(".lens-agent-peek-caret")).not.toBeNull();

    act(() => {
      harness.emit({
        messages: [
          ...harness.state.messages.slice(0, 3),
          { id: "m4", mine: false, author: "Bob", body: "Noted. Running now.", when: Date.now(), streaming: false },
        ],
      });
    });
    await waitFor(() => expect(within(dialog2).getByRole("log").textContent).toContain("Noted. Running now."));
    expect(dialog2.querySelector(".lens-agent-peek-caret")).toBeNull();
  });

  it("handles permission allow/deny on small card and question expand-to-answer", async () => {
    const allowOnce = vi.fn(async () => undefined);
    const deny = vi.fn(async () => undefined);
    const answerQuestion = vi.fn(async () => undefined);
    const permReq: AgentPeekWaitingRequest = {
      id: "req-1",
      kind: "permission",
      title: "Run cargo test",
      command: "cargo test -p nexus-gateway",
      cwd: "~/Projects/egregore-nexus",
      alwaysLabel: "cargo test",
      allowOnce,
      deny,
    };

    const harness = createAgentHarness({
      name: "neon",
      harness: "agy",
      state: "waiting",
      waitingRequest: permReq,
    });

    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Check @neon" />
      </ReferenceScope>,
    );

    hover(agentChip("neon"));
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(dialog.textContent).toContain("cargo test -p nexus-gateway"));

    // Needs you uses warning tone.
    const stateEl = dialog.querySelector(".lens-agent-peek-state");
    expect(stateEl?.getAttribute("data-tone")).toBe("warn");
    expect(stateEl?.textContent).toContain("Needs you");

    // Tick and cross buttons right on the small card.
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow once" }));
    await waitFor(() => expect(allowOnce).toHaveBeenCalledTimes(1));

    fireEvent.click(within(dialog).getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(deny).toHaveBeenCalledTimes(1));

    // Switch to a question request: clicking it on small card expands to answer.
    act(() => {
      harness.emit({
        waitingRequest: {
          id: "req-2",
          kind: "question",
          title: "How should the peek chat be tested?",
          text: "Pick one option.",
          options: [
            { key: "a", label: "Run the real app" },
            { key: "b", label: "Hermetic tests only" },
          ],
          allowCustom: true,
          answer: answerQuestion,
        },
      });
    });

    const compactQuestion = await within(dialog).findByRole("button", {
      name: /How should the peek chat be tested\?/,
    });
    fireEvent.click(compactQuestion);
    expect(dialog.getAttribute("data-expanded")).toBe("true");

    const optionBtn = await within(dialog).findByRole("button", { name: /Run the real app/ });
    fireEvent.click(optionBtn);
    await waitFor(() => expect(answerQuestion).toHaveBeenCalledWith("a", false));
  });

  it("header icons open in main area and right rail; working uses green tone and offline disables composer honestly", async () => {
    const harness = createAgentHarness({
      name: "Bob",
      harness: "claude",
      state: "working",
    });

    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ask @Bob" />
      </ReferenceScope>,
    );

    hover(agentChip());
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(dialog.textContent).toContain("Claude Code"));

    const stateEl = dialog.querySelector(".lens-agent-peek-state");
    expect(stateEl?.getAttribute("data-tone")).toBe("good");
    expect(stateEl?.textContent).toContain("Working");

    fireEvent.click(within(dialog).getByRole("button", { name: "Open in main area" }));
    expect(harness.openMainSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(agentChip());
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "Open in right rail" }));
    expect(harness.openRailSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Offline agent disables composer with honest Offline state.
    act(() => {
      harness.emit({ state: "offline", canSend: false, cannotSendReason: "Offline" });
    });
    fireEvent.click(agentChip());
    const offlineDialog = await screen.findByRole("dialog");
    const offlineState = offlineDialog.querySelector(".lens-agent-peek-state");
    expect(offlineState?.getAttribute("data-tone")).toBe("off");
    expect(offlineState?.textContent).toContain("Offline");
    const offlineInput = (await within(offlineDialog).findByRole("textbox", { name: "Message Bob" })) as HTMLTextAreaElement;
    expect(offlineInput.disabled).toBe(true);
    expect(offlineInput.placeholder).toBe("Offline");
  });
});
