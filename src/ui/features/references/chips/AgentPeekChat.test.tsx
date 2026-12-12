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
let lastOverlay: { restore: () => boolean; id?: string } | undefined;
const mounted = new Map<string, () => boolean>();
vi.mock("@/lib/phoneHistory", () => ({
  usePhoneOverlay(open: boolean, restore: () => boolean, id?: string) {
    if (open) lastOverlay = { restore, id };
    if (id) mounted.set(id, restore);
  },
}));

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
    name: "Bravo",
    harness: "codex",
    state: "working",
    work: "Reviewing T-481",
    liveTool: { name: "bash", title: "npm run test -- ReferencePeek.interaction.test.tsx" },
    messages: [
      { id: "m1", mine: true, author: "Owner", body: "Check that hover closes on scroll.", when: Date.now() - 60_000 },
      { id: "m2", mine: false, author: "Bravo", body: "Will do. Running the interaction tests now.", when: Date.now() - 30_000 },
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

const agentChip = (name = "Bravo") =>
  screen.getByRole("button", { name: new RegExp(`@${name}`) });

beforeEach(() => {
  lastOverlay = undefined;
  mounted.clear();
  resetReferenceDataForTests();
  resetAgentPeekDraftsForTests();
});

afterEach(async () => {
  delete document.documentElement.dataset.lensMobile;
  vi.unstubAllGlobals();
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  await act(async () => undefined);
});

describe("agent peek card with chat in place", () => {
  it.each([".lens-phone-sheet-overlay", ".lens-phone-sheet"])("paints a phone peek on tap and takes the second tap through %s", selector => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("PointerEvent", MouseEvent);
    const ctx = createAgentHarness({ name: "Bravo@agent-box" });
    render(<ReferenceScope value={GATEWAY}><ReferenceText text="Ask @Bravo@agent-box" /></ReferenceScope>);
    const tap = (target: Element) => {
      const point = { button: 0, clientX: 75, clientY: 317, detail: 1 };
      fireEvent.pointerDown(target, point);
      fireEvent.pointerUp(target, point);
      fireEvent.click(target, point);
    };
    tap(agentChip("Bravo@agent-box"));
    // Synchronous shell, even before a cold chunk or network lookup resolves.
    expect(document.querySelector(selector)).toBeTruthy();
    const visit = lastOverlay;
    expect(visit?.id).toBeTruthy();
    expect(ctx.openRailSpy).not.toHaveBeenCalled();
    tap(document.querySelector(selector)!);
    expect(ctx.openRailSpy).toHaveBeenCalledExactlyOnceWith(
      { target: "Bravo@agent-box" }, expect.objectContaining({ label: "Bravo@agent-box" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => { expect(visit?.restore()).toBe(true); });
    expect(screen.getByRole("dialog", { name: "@Bravo@agent-box preview" })).toBeTruthy();
    expect(ctx.openRailSpy).toHaveBeenCalledOnce();
  });
  it("only restores the original phone peek on a matching remount, never a stale peer", () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const ctx = createAgentHarness({ name: "Bravo@agent-box" });
    const chat = <ReferenceScope value={GATEWAY}><ReferenceText text="Ask @Bravo@agent-box" /></ReferenceScope>;
    const original = render(chat);
    fireEvent.click(agentChip("Bravo@agent-box"));
    const visit = lastOverlay!;
    expect(visit?.id).toBeTruthy();
    original.unmount();
    expect(visit.restore()).toBe(false);
    mounted.clear();
    render(chat);
    act(() => { expect(mounted.get(visit.id!)?.()).toBe(true); });
    expect(screen.getByRole("dialog", { name: "@Bravo@agent-box preview" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    ctx.emit({ name: "Other" });
    expect(mounted.get(visit.id!)?.()).toBe(false);
  });
  it("keeps the qualified peer identity on phone, cancelling a hold on scroll and opening once on double tap", async () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("PointerEvent", MouseEvent);
    const ctx = createAgentHarness({ name: "Bravo@agent-box" });
    render(<ReferenceScope value={GATEWAY}><ReferenceText text="Ask @Bravo@agent-box" /></ReferenceScope>);
    const chip = agentChip("Bravo@agent-box");
    expect(chip.getAttribute("data-peer-agent")).toBe("true");
    expect(chip.querySelector(".lens-refchip-label")?.getAttribute("data-label")).toBe("Bravo");
    expect(chip.getAttribute("data-peer-colour")).toBeTruthy();
    fireEvent.pointerDown(chip, { button: 0, clientY: 8 });
    fireEvent.pointerMove(chip, { clientY: 40 });
    fireEvent.pointerCancel(chip);
    await waitMs(575);
    expect(screen.queryByRole("menu")).toBeNull();
    for (let i = 0; i < 2; i++) {
      fireEvent.pointerDown(chip, { button: 0 });
      fireEvent.pointerUp(chip);
      fireEvent.click(chip);
    }
    expect(ctx.openRailSpy).toHaveBeenCalledOnce();
    expect(ctx.openRailSpy.mock.calls[0]?.[0]).toEqual({ target: "Bravo@agent-box" });
    await waitMs(300);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("long-presses a real phone chip into its existing menu without activating the lane", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("lensHaptic", { postMessage });
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("PointerEvent", MouseEvent);
    const ctx = createAgentHarness();
    render(<ReferenceScope value={GATEWAY}><ReferenceText text="Ask @Bravo" /></ReferenceScope>);
    const chip = agentChip();
    fireEvent.pointerDown(chip, { button: 0, clientX: 4, clientY: 10 });
    const menu = await screen.findByRole("menu");
    expect(menu.hasAttribute("data-phone-context-menu")).toBe(true);
    const restoreMenu = lastOverlay?.restore;
    expect(restoreMenu).toBeDefined();
    expect(postMessage).toHaveBeenCalledExactlyOnceWith("hold");
    expect(within(menu).getByText("Copy link")).toBeTruthy();
    fireEvent.pointerUp(chip);
    fireEvent.click(chip);
    expect(ctx.openRailSpy).not.toHaveBeenCalled();
    fireEvent.click(within(menu).getByText("Peek"));
    expect(await screen.findByRole("textbox", { name: "Message Bravo" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    act(() => { expect(restoreMenu?.()).toBe(true); });
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(postMessage).toHaveBeenCalledOnce();
    expect(ctx.openRailSpy).not.toHaveBeenCalled();
  });
  it("keeps the phone sheet compact with just the latest messages, presence, reply and open", async () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("PointerEvent", MouseEvent);
    const ctx = createAgentHarness({ model: "model-a", usage: "34 in · 21 out · turn", jobRole: "developer" });
    ctx.emit({ messages: [{ id: "m0", mine: true, author: "Owner", body: "Older turn." }, ...ctx.state.messages] });
    render(<ReferenceScope value={GATEWAY}><ReferenceText text="Ask @Bravo" /></ReferenceScope>);
    fireEvent.click(agentChip());
    const dialog = await screen.findByRole("dialog");
    const input = await within(dialog).findByRole("textbox", { name: "Message Bravo" });
    expect(document.activeElement).not.toBe(input);
    expect(dialog.textContent).not.toMatch(/model-a|34 in|Current turn|Job role|Tap to peek|Older turn\./);
    expect(dialog.querySelectorAll(".lens-agent-peek-msg")).toHaveLength(2);
    expect(dialog.querySelector("time")).toBeNull();
    const grip = dialog.querySelector(".lens-phone-sheet-grip")!;
    expect(dialog.dataset.tall).toBeUndefined();
    fireEvent.pointerDown(grip, { button: 0, clientY: 312 });
    fireEvent.pointerUp(grip, { clientY: 232 });
    expect(dialog.dataset.tall).toBe("true");
    expect(dialog.textContent).toContain("Working");
    expect(within(dialog).queryByRole("button", { name: "Open in right rail" })).toBeNull();
    expect(ctx.openRailSpy).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "Continue" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(ctx.sendSpy).toHaveBeenCalledWith("Continue"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Open chat" }));
    expect(ctx.openMainSpy).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("hover opens full peek immediately with conversation and composer; chevron collapses and re-expands", async () => {
    createAgentHarness();
    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ask @Bravo about T-481" />
      </ReferenceScope>,
    );

    hover(agentChip());
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(dialog.textContent).toContain("Will do. Running the interaction tests now."));

    expect(dialog.getAttribute("data-peek")).toBe("agent");
    expect(dialog.getAttribute("data-expanded")).toBe("true");
    expect(within(dialog).getByRole("textbox", { name: "Message Bravo" })).toBeTruthy();
    expect(within(dialog).getByRole("log", { name: "Conversation with Bravo" })).toBeTruthy();

    const collapseChevron = within(dialog).getByRole("button", { name: "Collapse" });
    expect(collapseChevron.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(collapseChevron);

    await waitFor(() => expect(dialog.getAttribute("data-expanded")).toBe("false"));
    expect(within(dialog).queryByRole("textbox", { name: "Message Bravo" })).toBeNull();

    const expandChevron = within(dialog).getByRole("button", { name: "Expand chat" });
    expect(expandChevron.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expandChevron);

    const input = await within(dialog).findByRole("textbox", { name: "Message Bravo" });
    expect(dialog.getAttribute("data-expanded")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("when collapsed, clicking the latest message preview expands in place and focuses the message box", async () => {
    createAgentHarness();
    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ask @Bravo" />
      </ReferenceScope>,
    );

    hover(agentChip());
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Collapse" }));
    const latest = await within(dialog).findByRole("button", {
      name: /Will do\. Running the interaction tests now\./,
    });
    fireEvent.click(latest);

    const input = await within(dialog).findByRole("textbox", { name: "Message Bravo" });
    expect(dialog.getAttribute("data-expanded")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("clicking an agent mention chip always navigates to the agent session instead of opening a peek", async () => {
    const harness = createAgentHarness();
    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ping @Bravo" />
      </ReferenceScope>,
    );

    fireEvent.click(agentChip());
    expect(harness.openRailSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("hover full peek closes on pointer leave and scroll when idle; stays open while typing and closes on Escape or outside click even with draft", async () => {
    createAgentHarness();
    render(
      <>
        <div data-testid="feed" style={{ overflowY: "auto" }}>
          <ReferenceScope value={GATEWAY}>
            <ReferenceText text="Check @Bravo" />
          </ReferenceScope>
        </div>
        <button type="button">Outside target</button>
      </>,
    );

    // Unfocused hover peek closes on pointer leave.
    hover(agentChip());
    const hoveredDialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(hoveredDialog.textContent).toContain("Bravo"));
    leave(agentChip());
    await waitMs(PEEK_CLOSE_DELAY_MS + 80);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Unfocused hover peek closes on scroll.
    hover(agentChip());
    await screen.findByRole("dialog", {}, { timeout: 2000 });
    fireEvent.scroll(screen.getByTestId("feed"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Focused composer stays open on pointer leave and scroll.
    hover(agentChip());
    const expanded = await screen.findByRole("dialog", {}, { timeout: 2000 });
    const input = await within(expanded).findByRole("textbox", { name: "Message Bravo" });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "Unsent note for Bravo" } });
    leave(expanded);
    fireEvent.scroll(screen.getByTestId("feed"));
    await waitMs(PEEK_CLOSE_DELAY_MS + 80);
    expect(screen.getByRole("dialog")).toBe(expanded);

    // Escape closes peek EVEN with unsent draft.
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Re-hover restores draft; click elsewhere closes EVEN with unsent draft.
    hover(agentChip());
    const reopened = await screen.findByRole("dialog", {}, { timeout: 2000 });
    const restoredInput = (await within(reopened).findByRole("textbox", { name: "Message Bravo" })) as HTMLTextAreaElement;
    expect(restoredInput.value).toBe("Unsent note for Bravo");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside target" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("preserves unsent draft per agent, marks chip with data-has-draft, clears on send, and displays streamed reply", async () => {
    const harness = createAgentHarness();
    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ping @Bravo" />
      </ReferenceScope>,
    );

    const chip = agentChip();
    expect(chip.getAttribute("data-has-draft")).toBeNull();

    hover(chip);
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    const input = (await within(dialog).findByRole("textbox", { name: "Message Bravo" })) as HTMLTextAreaElement;

    // Shift+Enter inserts newline and does not send.
    fireEvent.change(input, { target: { value: "Line 1" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(harness.sendSpy).not.toHaveBeenCalled();

    // Closing preserves draft and marks chip.
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(chip.getAttribute("data-has-draft")).toBe("true");
    expect(chip.querySelector(".lens-refchip-draft")).not.toBeNull();

    // Re-hover restores draft and Enter sends.
    hover(chip);
    const dialog2 = await screen.findByRole("dialog", {}, { timeout: 2000 });
    const input2 = (await within(dialog2).findByRole("textbox", { name: "Message Bravo" })) as HTMLTextAreaElement;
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
          { id: "m3", mine: true, author: "Owner", body: "Line 1", when: Date.now() },
          { id: "m4", mine: false, author: "Bravo", body: "Noted. Running", when: Date.now(), streaming: true },
        ],
      });
    });
    await waitFor(() => expect(within(dialog2).getByRole("log").textContent).toContain("Noted. Running"));
    expect(dialog2.querySelector(".lens-agent-peek-caret")).not.toBeNull();

    act(() => {
      harness.emit({
        messages: [
          ...harness.state.messages.slice(0, 3),
          { id: "m4", mine: false, author: "Bravo", body: "Noted. Running now.", when: Date.now(), streaming: false },
        ],
      });
    });
    await waitFor(() => expect(within(dialog2).getByRole("log").textContent).toContain("Noted. Running now."));
    expect(dialog2.querySelector(".lens-agent-peek-caret")).toBeNull();
  });

  it("handles permission allow/deny and question answering immediately on hover full peek", async () => {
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
      name: "nimbus",
      harness: "agy",
      state: "waiting",
      waitingRequest: permReq,
    });

    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Check @nimbus" />
      </ReferenceScope>,
    );

    hover(agentChip("nimbus"));
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(dialog.textContent).toContain("cargo test -p nexus-gateway"));

    // Needs you uses warning tone.
    const stateEl = dialog.querySelector(".lens-agent-peek-state");
    expect(stateEl?.getAttribute("data-tone")).toBe("warn");
    expect(stateEl?.textContent).toContain("Needs you");

    // Full permission controls are immediately actionable on hover.
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow once" }));
    await waitFor(() => expect(allowOnce).toHaveBeenCalledTimes(1));

    fireEvent.click(within(dialog).getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(deny).toHaveBeenCalledTimes(1));

    // Switch to a question request: options are directly clickable in the full hover peek.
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

    const optionBtn = await within(dialog).findByRole("button", { name: /Run the real app/ });
    fireEvent.click(optionBtn);
    await waitFor(() => expect(answerQuestion).toHaveBeenCalledWith("a", false));
  });

  it("renders harness icon instead of text word in header; header icons open main/rail and offline disables composer", async () => {
    const harness = createAgentHarness({
      name: "Bravo",
      harness: "claude",
      state: "working",
    });

    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ask @Bravo" />
      </ReferenceScope>,
    );

    hover(agentChip());
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    // The peek renders a loading placeholder first; wait for the loaded header.
    const harnessIcon = await within(dialog).findByRole("img", { name: "Claude Code" }, { timeout: 2000 });
    expect(harnessIcon.getAttribute("data-harness")).toBe("claude");
    expect(harnessIcon.querySelector("svg")).not.toBeNull();
    expect(dialog.textContent).not.toContain("Claude Code");

    const stateEl = dialog.querySelector(".lens-agent-peek-state");
    expect(stateEl?.getAttribute("data-tone")).toBe("good");
    expect(stateEl?.textContent).toContain("Working");

    fireEvent.click(await within(dialog).findByRole("button", { name: "Open in main area" }));
    expect(harness.openMainSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    hover(agentChip());
    const dialog2 = await screen.findByRole("dialog", {}, { timeout: 2000 });
    fireEvent.click(await within(dialog2).findByRole("button", { name: "Open in right rail" }));
    expect(harness.openRailSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Offline agent disables composer with honest Offline state.
    act(() => {
      harness.emit({ state: "offline", canSend: false, cannotSendReason: "Offline" });
    });
    hover(agentChip());
    const offlineDialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    const offlineInput = (await within(offlineDialog).findByRole("textbox", { name: "Message Bravo" })) as HTMLTextAreaElement;
    const offlineState = offlineDialog.querySelector(".lens-agent-peek-state");
    expect(offlineState?.getAttribute("data-tone")).toBe("off");
    expect(offlineState?.textContent).toContain("Offline");
    expect(offlineInput.disabled).toBe(true);
    expect(offlineInput.placeholder).toBe("Offline");
  });
});
