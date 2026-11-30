// @vitest-environment jsdom
import ARGS from "@/testing/fixtures/askUser/widget-questions.json";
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
import {
  InteractiveElementDock,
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
import { askUserDrafts } from "../askUser/askUserDrafts";
import { readAskUserToolCall, type AskUserSet } from "../askUser/askUserModel";

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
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
    ownerKey: "chat:trisha",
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
    sessionId: "sess-trisha",
    targetId: null,
    audience: "user",
    purpose: "tool_permission",
    instructions: "Run tests",
    placement: "dock",
    metadata: {},
    presentation: {
      kicker: "Trisha · claude",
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
    const ask1 = makeAskElement("ask_0123456789aa", "trisha");
    const contract = createChatPlaneContract().buildConversation({
      identity: {
        chatId: "chat:trisha",
        scope: "primary",
        sessionId: "sess-trisha",
      },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit: vi.fn() },
      addOns: { controlRequests: { requests: [controlReq] } },
    });

    const { container } = render(
      <InteractiveElementsProvider ownerKey="chat:trisha" elements={[ask1]}>
        {/* Even if a standalone dock were mounted in the same provider, embedded dock owns it with zero duplicates. */}
        <InteractiveElementDock />
        <ChatContractProvider contract={contract}>
          <AuxiliaryChatBar actionBand={<InteractiveElementDock embedded />}>
            <textarea aria-label="Message trisha" />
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
      within(askFrame).getByRole("button", { name: "4 questions from trisha" }),
    );

    // ControlRequestRow stays intact and interactive alongside the docked AskUser card.
    const allowBtn = within(auxbar).getByRole("button", { name: "Allow once" });
    fireEvent.pointerDown(allowBtn);
    fireEvent.click(allowBtn);
    expect(controlReq.respond).toHaveBeenCalledWith("once");
  });

  it("keeps pager buttons mounted and retains keyboard focus when paging across multiple pinned interactive elements", () => {
    const ask1 = makeAskElement("ask_0123456789aa", "trisha");
    const ask2 = makeAskElement("ask_0123456789bb", "fink");
    const contract = createChatPlaneContract().buildConversation({
      identity: {
        chatId: "chat:trisha",
        scope: "primary",
        sessionId: "sess-trisha",
      },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit: vi.fn() },
    });

    render(
      <InteractiveElementsProvider ownerKey="chat:trisha" elements={[ask1, ask2]}>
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
    expect(within(dockRegion).getByText("4 questions from trisha")).toBeTruthy();

    nextBtn.focus();
    expect(document.activeElement).toBe(nextBtn);
    fireEvent.click(nextBtn);

    expect(within(dockRegion).getByText("2 of 2")).toBeTruthy();
    expect(within(dockRegion).getByText("4 questions from fink")).toBeTruthy();
    // Same button DOM node stayed mounted and retained keyboard focus!
    expect(nextBtn.isConnected).toBe(true);
    expect(prevBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(nextBtn);

    prevBtn.focus();
    fireEvent.click(prevBtn);
    expect(within(dockRegion).getByText("1 of 2")).toBeTruthy();
    expect(within(dockRegion).getByText("4 questions from trisha")).toBeTruthy();
    expect(prevBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(prevBtn);
  });
});
