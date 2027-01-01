// @vitest-environment jsdom
import ARGS from "@/testing/fixtures/askUser/widget-questions.json";
import { useEffect } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { ControlRequestContract } from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { AuxiliaryChatBar } from "../composer/AuxiliaryChatBar";
import { useChatRowReveal } from "../lens-copilot/revealChatRow";
import { useOwnWords, type OwnWords } from "./ownWords";
import {
  InteractiveElementDock,
  InteractiveElementFrame,
  InteractiveElementsProvider,
} from "./InteractiveElementFrame";
import {
  registerInteractiveElementType,
  type InteractiveElementInstance,
} from "./interactiveElementRegistry";
import { interactiveElementPins } from "./interactiveElementPins";
import { interactiveElementPreferences } from "./interactiveElementPreferences";
import {
  ASK_USER_ELEMENT_TYPE,
  askUserElementType,
  type AskUserElementPayload,
} from "../askUser/AskUserElement";
import { askUserDraftKey, askUserDrafts } from "../askUser/askUserDrafts";
import { readAskUserToolCall, type AskUserSet } from "../askUser/askUserModel";

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null, lensRuntimeVisit: () => 0 }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
  }),
}));

function makeAskSet(setId: string): AskUserSet {
  const ids = ARGS.questions.map((question, index) => question.id ?? `q${index + 1}`);
  const set = readAskUserToolCall({
    args: ARGS,
    result: JSON.stringify({
      status: "pending",
      set_id: setId,
      question_ids: ids,
      expires_at: null,
    }),
    status: "done",
  });
  if (!set) throw new Error("set did not parse");
  return set;
}

const sendPrompt = vi.fn<(text: string) => Promise<void>>();

function makeAskElement(
  id: string,
  agentName: string,
): InteractiveElementInstance<AskUserElementPayload> {
  return {
    id,
    mode: "interactive",
    type: ASK_USER_ELEMENT_TYPE,
    ownerKey: "chat:triage",
    rowId: `row-${id}`,
    payload: { set: makeAskSet(id), agentName, resolution: null },
    host: { ownerLabel: agentName, sendPrompt },
    announcement: `${agentName} asked 4 questions`,
  };
}

function makeControlRequest(): ControlRequestContract {
  return {
    id: "perm-1",
    key: "lane:perm-1",
    sessionId: "sess-triage",
    targetId: null,
    audience: "user",
    purpose: "tool_permission",
    instructions: "Run tests",
    placement: "dock",
    metadata: {},
    presentation: {
      kicker: "Triage · claude",
      title: "Bash: npm test",
      actionLabels: { once: "Allow once", deny: "Deny" },
      actionTones: { once: "primary", deny: "danger" },
    },
    allowedActions: ["once", "deny"],
    respond: vi.fn(async () => {}),
    resolution: null,
  };
}

let unregister: () => void;

beforeEach(() => {
  localStorage.clear();
  askUserDrafts.reload();
  interactiveElementPins.reload();
  interactiveElementPreferences.reload();
  sendPrompt.mockReset();
  sendPrompt.mockResolvedValue(undefined);
  unregister = registerInteractiveElementType(
    ASK_USER_ELEMENT_TYPE,
    askUserElementType,
  );
});

afterEach(() => {
  cleanup();
  unregister();
  localStorage.clear();
  askUserDrafts.reload();
  interactiveElementPins.reload();
  interactiveElementPreferences.reload();
});

describe("InteractiveElementDock embedded inside AuxiliaryChatBar", () => {
  it("renders docked AskUser inside shared AuxActionCardFrame chrome with Escape collapse, focus restoration, and zero duplicate rendering alongside ControlRequestRow", () => {
    const controlReq = makeControlRequest();
    const ask1 = makeAskElement("ask_0123456789aa", "triage");
    const contract = createChatPlaneContract().buildConversation({
      identity: {
        chatId: "chat:triage",
        scope: "primary",
        sessionId: "sess-triage",
      },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit: vi.fn() },
      addOns: { controlRequests: { requests: [controlReq] } },
    });

    const { container } = render(
      <InteractiveElementsProvider ownerKey="chat:triage" elements={[ask1]}>
        {/* Even if a standalone dock were mounted in the same provider, embedded dock owns it with zero duplicates. */}
        <InteractiveElementDock />
        <ChatContractProvider contract={contract}>
          <AuxiliaryChatBar actionBand={<InteractiveElementDock embedded />}>
            <textarea aria-label="Message triage" />
          </AuxiliaryChatBar>
        </ChatContractProvider>
      </InteractiveElementsProvider>,
    );

    const auxbar = container.querySelector(".lens-composer-auxbar") as HTMLElement;
    expect(auxbar).not.toBeNull();

    // Exactly one interactive dock region exists, and it lives inside .lens-composer-auxbar.
    const dockRegions = screen.getAllByRole("region", {
      name: "Pinned interactive elements",
    });
    expect(dockRegions).toHaveLength(1);
    const dockRegion = dockRegions[0]!;
    expect(dockRegion.closest(".lens-composer-auxbar")).toBe(auxbar);
    expect(dockRegion.getAttribute("data-embedded")).toBe("true");

    // Both ControlRequestRow and AskUser card share the [data-aux-action-card] frame chrome inside auxbar.
    const actionCards = auxbar.querySelectorAll("[data-aux-action-card]");
    expect(actionCards).toHaveLength(2);
    expect(within(auxbar).getByText("Bash: npm test")).toBeTruthy();

    const askFrame = within(dockRegion).getByTestId("interactive-element-frame");
    expect(askFrame.hasAttribute("data-aux-action-card")).toBe(true);
    expect(askFrame.getAttribute("data-expanded")).toBe("true");

    // Pressing Escape inside the AskUser body collapses the card and returns focus cleanly to the card title toggle.
    const firstRadio = within(askFrame).getAllByRole("radio")[0]!;
    firstRadio.focus();
    expect(document.activeElement).toBe(firstRadio);

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      firstRadio.dispatchEvent(escapeEvent);
    });

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(askFrame.getAttribute("data-expanded")).toBe("false");
    expect(within(askFrame).queryByTestId("ask-user-element")).toBeNull();
    expect(document.activeElement).toBe(
      within(askFrame).getByRole("button", { name: "4 questions from triage" }),
    );

    // ControlRequestRow stays intact and interactive alongside the docked AskUser card.
    const allowBtn = within(auxbar).getByRole("button", { name: "Allow once" });
    fireEvent.pointerDown(allowBtn);
    fireEvent.click(allowBtn);
    expect(controlReq.respond).toHaveBeenCalledWith("once");
  });

  it("keeps pager buttons mounted and retains keyboard focus when paging across multiple pinned interactive elements", () => {
    const ask1 = makeAskElement("ask_0123456789aa", "triage");
    const ask2 = makeAskElement("ask_0123456789bb", "fixer");
    const contract = createChatPlaneContract().buildConversation({
      identity: {
        chatId: "chat:triage",
        scope: "primary",
        sessionId: "sess-triage",
      },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit: vi.fn() },
    });

    render(
      <InteractiveElementsProvider ownerKey="chat:triage" elements={[ask1, ask2]}>
        <ChatContractProvider contract={contract}>
          <AuxiliaryChatBar actionBand={<InteractiveElementDock embedded />}>
            <textarea aria-label="Message" />
          </AuxiliaryChatBar>
        </ChatContractProvider>
      </InteractiveElementsProvider>,
    );

    const dockRegion = screen.getByRole("region", {
      name: "Pinned interactive elements",
    });
    const nextBtn = within(dockRegion).getByRole("button", {
      name: "Next pinned element",
    }) as HTMLButtonElement;
    const prevBtn = within(dockRegion).getByRole("button", {
      name: "Previous pinned element",
    }) as HTMLButtonElement;

    expect(within(dockRegion).getByText("1 of 2")).toBeTruthy();
    expect(within(dockRegion).getByText("4 questions from triage")).toBeTruthy();

    nextBtn.focus();
    expect(document.activeElement).toBe(nextBtn);
    fireEvent.click(nextBtn);

    expect(within(dockRegion).getByText("2 of 2")).toBeTruthy();
    expect(within(dockRegion).getByText("4 questions from fixer")).toBeTruthy();
    // Same button DOM node stayed mounted and retained keyboard focus!
    expect(nextBtn.isConnected).toBe(true);
    expect(prevBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(nextBtn);

    prevBtn.focus();
    fireEvent.click(prevBtn);
    expect(within(dockRegion).getByText("1 of 2")).toBeTruthy();
    expect(within(dockRegion).getByText("4 questions from triage")).toBeTruthy();
    expect(prevBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(prevBtn);
  });

  it("blocks held pointer Dismiss across settlement for both original-ref and re-queried buttons, while allowing a fresh Dismiss on the replacement", () => {
    const first = makeAskElement("ask_5678901234aa", "first");
    const second = makeAskElement("ask_5678901234bb", "second");
    const renderDock = (elements: readonly InteractiveElementInstance[]) => (
      <InteractiveElementsProvider ownerKey="chat:triage" elements={elements}>
        <InteractiveElementDock />
      </InteractiveElementsProvider>
    );

    // Pattern (a): holding the original DOM button reference across settlement.
    const refView = render(renderDock([first, second]));
    const heldA = screen.getByRole("button", { name: "Dismiss questions" });
    expect(heldA.closest("[data-element-id]")?.getAttribute("data-element-id")).toBe(first.id);
    heldA.focus();
    fireEvent.pointerDown(heldA);
    fireEvent.mouseDown(heldA);

    refView.rerender(renderDock([second]));
    const visibleB1 = screen.getByRole("button", { name: "Dismiss questions" });
    expect(visibleB1.closest("[data-element-id]")?.getAttribute("data-element-id")).toBe(second.id);
    expect(heldA.isConnected).toBe(false);
    expect(visibleB1).not.toBe(heldA);
    expect(document.activeElement).not.toBe(visibleB1);

    fireEvent.pointerUp(heldA);
    fireEvent.mouseUp(heldA);
    fireEvent.click(heldA);
    expect(screen.getByRole("button", { name: "4 questions from second" })).toBeTruthy();
    expect(askUserDrafts.get(askUserDraftKey("chat:triage", second.id))?.outcome).toBeUndefined();

    // Fresh standalone click after detached A release still works on B.
    fireEvent.click(visibleB1);
    expect(screen.queryByRole("button", { name: "4 questions from second" })).toBeNull();
    expect(askUserDrafts.get(askUserDraftKey("chat:triage", second.id))?.outcome?.status).toBe("decline");
    refView.unmount();

    // Reset drafts for Pattern (b): re-querying the visible button and releasing/clicking on B.
    localStorage.clear();
    askUserDrafts.reload();
    interactiveElementPins.reload();
    interactiveElementPreferences.reload();

    const third = makeAskElement("ask_5678901234cc", "third");
    const fourth = makeAskElement("ask_5678901234dd", "fourth");
    const requeryView = render(renderDock([third, fourth]));
    const btnC = screen.getByRole("button", { name: "Dismiss questions" });
    btnC.focus();
    fireEvent.pointerDown(btnC);
    fireEvent.mouseDown(btnC);

    requeryView.rerender(renderDock([fourth]));
    const btnD = screen.getByRole("button", { name: "Dismiss questions" });
    expect(btnC.isConnected).toBe(false);
    expect(btnD).not.toBe(btnC);
    expect(document.activeElement).not.toBe(btnD);

    fireEvent.pointerUp(btnD);
    fireEvent.mouseUp(btnD);
    fireEvent.click(btnD);
    expect(screen.getByRole("button", { name: "4 questions from fourth" })).toBeTruthy();
    expect(askUserDrafts.get(askUserDraftKey("chat:triage", fourth.id))?.outcome).toBeUndefined();

    // Fresh pointer gesture on D succeeds immediately after the suppressed carry-over press.
    fireEvent.pointerDown(btnD);
    fireEvent.mouseDown(btnD);
    fireEvent.pointerUp(btnD);
    fireEvent.mouseUp(btnD);
    fireEvent.click(btnD);
    expect(screen.queryByRole("button", { name: "4 questions from fourth" })).toBeNull();
    expect(askUserDrafts.get(askUserDraftKey("chat:triage", fourth.id))?.outcome?.status).toBe("decline");
  });

  it("blocks held keyboard (Space and Enter) Dismiss across settlement and allows fresh keyboard activation on replacement", () => {
    const renderDock = (elements: readonly InteractiveElementInstance[]) => (
      <InteractiveElementsProvider ownerKey="chat:triage" elements={elements}>
        <InteractiveElementDock />
      </InteractiveElementsProvider>
    );

    for (const key of [" ", "Enter"] as const) {
      localStorage.clear();
      askUserDrafts.reload();
      interactiveElementPins.reload();
      interactiveElementPreferences.reload();

      const first = makeAskElement(`ask_key_${key === " " ? "sp" : "en"}_a`, "alpha");
      const second = makeAskElement(`ask_key_${key === " " ? "sp" : "en"}_b`, "beta");
      const view = render(renderDock([first, second]));
      const btnA = screen.getByRole("button", { name: "Dismiss questions" });
      btnA.focus();
      fireEvent.keyDown(btnA, { key });

      view.rerender(renderDock([second]));
      const btnB = screen.getByRole("button", { name: "Dismiss questions" });
      expect(btnA.isConnected).toBe(false);
      expect(btnB).not.toBe(btnA);
      expect(document.activeElement).not.toBe(btnB);

      // Even a repeat keydown + keyup + click on the replacement must not act on B.
      fireEvent.keyDown(btnB, { key, repeat: true });
      fireEvent.keyUp(btnB, { key });
      fireEvent.click(btnB);
      expect(screen.getByRole("button", { name: "4 questions from beta" })).toBeTruthy();
      expect(askUserDrafts.get(askUserDraftKey("chat:triage", second.id))?.outcome).toBeUndefined();

      // Fresh keyboard activation on B succeeds.
      btnB.focus();
      fireEvent.keyDown(btnB, { key });
      fireEvent.keyUp(btnB, { key });
      fireEvent.click(btnB);
      expect(screen.queryByRole("button", { name: "4 questions from beta" })).toBeNull();
      expect(askUserDrafts.get(askUserDraftKey("chat:triage", second.id))?.outcome?.status).toBe("decline");
      view.unmount();
    }
  });

  it("clears cancelled/drag-off presses on A so subsequent clicks on B are never blocked", () => {
    vi.useFakeTimers();
    try {
      const first = makeAskElement("ask_drag_0001aa", "first");
      const second = makeAskElement("ask_drag_0001bb", "second");
      const renderDock = (elements: readonly InteractiveElementInstance[]) => (
        <InteractiveElementsProvider ownerKey="chat:triage" elements={elements}>
          <InteractiveElementDock />
        </InteractiveElementsProvider>
      );

      const view = render(renderDock([first, second]));
      const btnA = screen.getByRole("button", { name: "Dismiss questions" });
      fireEvent.pointerDown(btnA);
      fireEvent.mouseDown(btnA);
      // User drags pointer away and releases elsewhere without clicking.
      fireEvent.pointerUp(document.body);
      fireEvent.mouseUp(document.body);

      view.rerender(renderDock([second]));
      act(() => {
        vi.advanceTimersByTime(0);
      });

      const btnB = screen.getByRole("button", { name: "Dismiss questions" });
      fireEvent.click(btnB);
      expect(screen.queryByRole("button", { name: "4 questions from second" })).toBeNull();
      expect(askUserDrafts.get(askUserDraftKey("chat:triage", second.id))?.outcome?.status).toBe("decline");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keys and gesture-fences Pin, Interactive/Sterile mode, Title, Jump, and Collapse across settlement", () => {
    function RevealObserver({ onReveal }: { onReveal: (rowId: string) => void }) {
      const { subscribe } = useChatRowReveal();
      useEffect(() => subscribe(onReveal), [onReveal, subscribe]);
      return null;
    }

    const renderDock = (
      elements: readonly InteractiveElementInstance[],
      onReveal: (rowId: string) => void,
    ) => (
      <InteractiveElementsProvider ownerKey="chat:triage" elements={elements}>
        <RevealObserver onReveal={onReveal} />
        <InteractiveElementDock />
      </InteractiveElementsProvider>
    );

    // 1. Pin: held Pin on A does not unpin B; fresh Pin on B unpins B.
    {
      const onReveal = vi.fn();
      const first = makeAskElement("ask_hdr_pin_a", "first");
      const second = makeAskElement("ask_hdr_pin_b", "second");
      const view = render(renderDock([first, second], onReveal));
      const pinA = screen.getByTestId("interactive-element-pin");
      fireEvent.pointerDown(pinA);
      fireEvent.mouseDown(pinA);
      view.rerender(renderDock([second], onReveal));
      const pinB = screen.getByTestId("interactive-element-pin");
      expect(pinA.isConnected).toBe(false);
      expect(pinB).not.toBe(pinA);
      fireEvent.pointerUp(pinB);
      fireEvent.mouseUp(pinB);
      fireEvent.click(pinB);
      expect(screen.getByTestId("interactive-element-frame").getAttribute("data-element-id")).toBe(second.id);
      fireEvent.pointerDown(pinB);
      fireEvent.mouseDown(pinB);
      fireEvent.pointerUp(pinB);
      fireEvent.mouseUp(pinB);
      fireEvent.click(pinB);
      expect(screen.queryByTestId("interactive-element-frame")).toBeNull();
      view.unmount();
    }

    // 2. Interactive/Sterile mode: held mode toggle on A does not flip B to Sterile; fresh press flips B.
    {
      const onReveal = vi.fn();
      const first = makeAskElement("ask_hdr_mode_a", "first");
      const second = makeAskElement("ask_hdr_mode_b", "second");
      const view = render(renderDock([first, second], onReveal));
      const modeA = screen.getByRole("button", { name: "Interactive" });
      fireEvent.pointerDown(modeA);
      fireEvent.mouseDown(modeA);
      view.rerender(renderDock([second], onReveal));
      const modeB = screen.getByRole("button", { name: "Interactive" });
      expect(modeA.isConnected).toBe(false);
      expect(modeB).not.toBe(modeA);
      fireEvent.pointerUp(modeB);
      fireEvent.mouseUp(modeB);
      fireEvent.click(modeB);
      expect(screen.getByTestId("interactive-element-frame").getAttribute("data-mode")).toBe("interactive");
      fireEvent.pointerDown(modeB);
      fireEvent.mouseDown(modeB);
      fireEvent.pointerUp(modeB);
      fireEvent.mouseUp(modeB);
      fireEvent.click(modeB);
      expect(screen.getByTestId("interactive-element-frame").getAttribute("data-mode")).toBe("sterile");
      view.unmount();
    }

    // 3. Title toggle: held Title on A does not collapse B; fresh press collapses B.
    {
      const onReveal = vi.fn();
      const first = makeAskElement("ask_hdr_title_a", "first");
      const second = makeAskElement("ask_hdr_title_b", "second");
      const view = render(renderDock([first, second], onReveal));
      const titleA = screen.getByRole("button", { name: "4 questions from first" });
      fireEvent.pointerDown(titleA);
      fireEvent.mouseDown(titleA);
      view.rerender(renderDock([second], onReveal));
      const titleB = screen.getByRole("button", { name: "4 questions from second" });
      expect(titleA.isConnected).toBe(false);
      expect(titleB).not.toBe(titleA);
      fireEvent.pointerUp(titleB);
      fireEvent.mouseUp(titleB);
      fireEvent.click(titleB);
      expect(screen.getByTestId("interactive-element-frame").getAttribute("data-expanded")).toBe("true");
      fireEvent.pointerDown(titleB);
      fireEvent.mouseDown(titleB);
      fireEvent.pointerUp(titleB);
      fireEvent.mouseUp(titleB);
      fireEvent.click(titleB);
      expect(screen.getByTestId("interactive-element-frame").getAttribute("data-expanded")).toBe("false");
      view.unmount();
    }

    // 4. Jump to message: held Jump on A does not reveal B's row; fresh press reveals B's row.
    {
      const onReveal = vi.fn();
      const first = makeAskElement("ask_hdr_jump_a", "first");
      const second = makeAskElement("ask_hdr_jump_b", "second");
      const view = render(renderDock([first, second], onReveal));
      const jumpA = screen.getByRole("button", { name: "Jump to message" });
      fireEvent.pointerDown(jumpA);
      fireEvent.mouseDown(jumpA);
      view.rerender(renderDock([second], onReveal));
      const jumpB = screen.getByRole("button", { name: "Jump to message" });
      expect(jumpA.isConnected).toBe(false);
      expect(jumpB).not.toBe(jumpA);
      fireEvent.pointerUp(jumpB);
      fireEvent.mouseUp(jumpB);
      fireEvent.click(jumpB);
      expect(onReveal).not.toHaveBeenCalled();
      fireEvent.pointerDown(jumpB);
      fireEvent.mouseDown(jumpB);
      fireEvent.pointerUp(jumpB);
      fireEvent.mouseUp(jumpB);
      fireEvent.click(jumpB);
      expect(onReveal).toHaveBeenCalledTimes(1);
      expect(onReveal).toHaveBeenCalledWith(second.rowId);
      view.unmount();
    }

    // 5. Collapse caret: held Collapse on A does not collapse B; fresh press collapses B.
    {
      const onReveal = vi.fn();
      const first = makeAskElement("ask_hdr_collapse_a", "first");
      const second = makeAskElement("ask_hdr_collapse_b", "second");
      const view = render(renderDock([first, second], onReveal));
      const collapseA = screen.getByRole("button", { name: "Collapse 4 questions from first" });
      fireEvent.pointerDown(collapseA);
      fireEvent.mouseDown(collapseA);
      view.rerender(renderDock([second], onReveal));
      const collapseB = screen.getByRole("button", { name: "Collapse 4 questions from second" });
      expect(collapseA.isConnected).toBe(false);
      expect(collapseB).not.toBe(collapseA);
      fireEvent.pointerUp(collapseB);
      fireEvent.mouseUp(collapseB);
      fireEvent.click(collapseB);
      expect(screen.getByTestId("interactive-element-frame").getAttribute("data-expanded")).toBe("true");
      fireEvent.pointerDown(collapseB);
      fireEvent.mouseDown(collapseB);
      fireEvent.pointerUp(collapseB);
      fireEvent.mouseUp(collapseB);
      fireEvent.click(collapseB);
      expect(screen.getByTestId("interactive-element-frame").getAttribute("data-expanded")).toBe("false");
      view.unmount();
    }
  });

  it("on the phone stands in the text and takes its answers from the message box, and sends them once all are given", async () => {
    document.documentElement.setAttribute("data-lens-mobile", "");
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    let words = null as OwnWords | null;
    const Box = () => { words = useOwnWords(); return null; };
    const ask = makeAskElement("ask_0123456789aa", "triage");
    try {
      const view = render(
        <InteractiveElementsProvider ownerKey="chat:triage" elements={[ask]}>
          <InteractiveElementFrame instance={ask} />
          <InteractiveElementDock />
          <Box />
        </InteractiveElementsProvider>,
      );
      expect(screen.queryByRole("region", { name: "Pinned interactive elements" })).toBeNull();
      expect(words!.ready).toBe(false);
      for (const answer of ["one", "two", "three"]) {
        await act(async () => { expect(await words!.answer(answer)).toBe(true); });
        expect(sendPrompt).not.toHaveBeenCalled();
      }
      expect(words!.label).toBe("Send answers");
      sendPrompt.mockRejectedValueOnce(new Error("offline"));
      await act(async () => { expect(await words!.answer("four")).toBe(false); });
      await act(async () => { expect(await words!.answer("four")).toBe(true); });
      expect(sendPrompt).toHaveBeenCalledTimes(2);
      for (const answer of ["one", "two", "three", "four"]) expect(sendPrompt.mock.calls[1]![0]).toContain(answer);
      expect(words).toBeNull();
      view.unmount();
    } finally {
      document.documentElement.removeAttribute("data-lens-mobile");
      vi.unstubAllGlobals();
    }
  });
});
