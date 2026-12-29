// @vitest-environment jsdom
import ARGS from "@/testing/fixtures/askUser/widget-questions.json";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INTERACTIVE_ELEMENT_ID_KEY,
  InteractiveElementDock,
  InteractiveElementTurn,
  InteractiveElementsProvider,
} from "../interactive/InteractiveElementFrame";
import { registerInteractiveElementType, type InteractiveElementInstance } from "../interactive/interactiveElementRegistry";
import { interactiveElementPins } from "../interactive/interactiveElementPins";
import { interactiveElementPreferences } from "../interactive/interactiveElementPreferences";
import { ASK_USER_ELEMENT_TYPE, askUserElementType, type AskUserElementPayload } from "./AskUserElement";
import { askUserDrafts } from "./askUserDrafts";
import { formatAnswersMessage, formatQuestionThreadMessage, readAskUserToolCall, type AskUserSet } from "./askUserModel";


function makeSet(args: unknown = ARGS, expiresAt: string | null = null): AskUserSet {
  const ids = (args as typeof ARGS).questions.map((question, index) => question.id ?? `q${index + 1}`);
  const set = readAskUserToolCall({
    args,
    result: JSON.stringify({ status: "pending", set_id: "ask_0123456789ab", question_ids: ids, expires_at: expiresAt }),
    status: "done",
  });
  if (!set) throw new Error("set did not parse");
  return set;
}

const sendPrompt = vi.fn<(text: string) => Promise<void>>();

function instance(payload: Partial<AskUserElementPayload> = {}): InteractiveElementInstance<AskUserElementPayload> {
  return {
    id: "ask_0123456789ab",
    mode: payload.set?.mode ?? "interactive",
    type: ASK_USER_ELEMENT_TYPE,
    ownerKey: "chat:triage",
    rowId: "row-ask",
    payload: { set: makeSet(), agentName: "triage", resolution: null, ...payload },
    host: { ownerLabel: "triage", sendPrompt },
    announcement: "triage asked 4 questions",
  };
}

function Chat({ element }: { element: InteractiveElementInstance<AskUserElementPayload> }) {
  return (
    <InteractiveElementsProvider ownerKey="chat:triage" elements={[element]}>
      <div data-testid="transcript">
        <InteractiveElementTurn role="assistant" content="questions" metadata={{ [INTERACTIVE_ELEMENT_ID_KEY]: element.id }} />
      </div>
      <InteractiveElementDock />
      <textarea aria-label="Message composer" />
    </InteractiveElementsProvider>
  );
}

let unregister: () => void;

beforeEach(() => {
  localStorage.clear();
  askUserDrafts.reload();
  interactiveElementPins.reload();
  interactiveElementPreferences.reload();
  sendPrompt.mockReset();
  sendPrompt.mockResolvedValue(undefined);
  unregister = registerInteractiveElementType(ASK_USER_ELEMENT_TYPE, askUserElementType);
});

afterEach(() => {
  cleanup();
  unregister();
  localStorage.clear();
  askUserDrafts.reload();
  interactiveElementPins.reload();
});

const dock = () => screen.getByRole("region", { name: "Pinned interactive elements" });
const question = (header: string) =>
  within(dock()).getAllByTestId("ask-user-question").find((node) => within(node).queryByText(header, { selector: ".lens-ask-header-chip" }))!;

describe("ask-user element", () => {
  it("starts pinned while pending, paging multi-question sets one question per page with Back/Next", () => {
    render(<Chat element={instance()} />);
    expect(within(dock()).getByRole("group", { name: "4 questions from triage" })).toBeTruthy();
    // The transcript row keeps the one-line stub only.
    expect(within(screen.getByTestId("transcript")).queryByTestId("ask-user-element")).toBeNull();
    expect(within(dock()).getAllByTestId("ask-user-question")).toHaveLength(1);
    expect(within(dock()).getByText("1 of 4")).toBeTruthy();
    expect((within(dock()).getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dock()).getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(false);

    const widgets = question("Widgets");
    const radios = within(widgets).getByRole("radiogroup", { name: "Which widgets are on by default?" });
    const all = within(radios).getByRole("radio", { name: /All of them/ });
    expect(all.getAttribute("aria-checked")).toBe("false");
    expect(within(all).getByText("Recommended")).toBeTruthy();
    expect(within(radios).getByText("Start with four essentials.")).toBeTruthy();
    expect(within(radios).getByRole("radio", { name: "Other…" })).toBeTruthy();
    expect(within(widgets).getByRole("button", { name: "Skip Widgets" })).toBeTruthy();
    expect(within(dock()).getAllByText("0 of 4 answered").length).toBeGreaterThan(0);

    // Step to page 4 of 4 to inspect Layouts without showing earlier questions simultaneously.
    const nextBtn = within(dock()).getByRole("button", { name: "Next" }) as HTMLButtonElement;
    fireEvent.click(nextBtn);
    expect(within(dock()).getByText("2 of 4")).toBeTruthy();
    expect(question("Edit mode")).toBeTruthy();
    fireEvent.click(nextBtn);
    expect(within(dock()).getByText("3 of 4")).toBeTruthy();
    expect(question("Tabs")).toBeTruthy();
    fireEvent.click(nextBtn);
    expect(within(dock()).getByText("4 of 4")).toBeTruthy();
    expect(nextBtn.disabled).toBe(true);
    const layouts = within(question("Layouts")).getByRole("group", { name: "Which layouts should the prototypes explore?" });
    expect(within(layouts).getAllByRole("checkbox")).toHaveLength(4);
  });

  it("answers each question across pages and sends exactly the chosen answers once", async () => {
    render(<Chat element={instance()} />);
    const nextBtn = within(dock()).getByRole("button", { name: "Next" });
    fireEvent.click(within(question("Widgets")).getByRole("radio", { name: /Core four/ }));
    fireEvent.click(nextBtn);
    fireEvent.click(within(question("Edit mode")).getByRole("radio", { name: "Other…" }));
    fireEvent.change(within(dock()).getByRole("textbox", { name: "Other answer for Edit mode" }), {
      target: { value: "Prefer a list for now" },
    });
    fireEvent.click(nextBtn);
    fireEvent.click(within(question("Tabs")).getByRole("button", { name: "Skip Tabs" }));
    fireEvent.click(nextBtn);
    expect(within(dock()).getByText("4 of 4")).toBeTruthy();
    fireEvent.click(within(question("Layouts")).getByRole("checkbox", { name: "Focus + rail" }));
    fireEvent.click(within(question("Layouts")).getByRole("checkbox", { name: "No cards" }));

    // Stepping Back preserves earlier answers before returning to 4 of 4 to send.
    fireEvent.click(within(dock()).getByRole("button", { name: "Back" }));
    expect(within(question("Tabs")).getByRole("button", { name: "Skip Tabs" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(nextBtn);

    fireEvent.click(within(dock()).getByRole("button", { name: "Send answers" }));
    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    const set = makeSet();
    expect(sendPrompt).toHaveBeenCalledWith(
      formatAnswersMessage(set, { widgets: "Core four", edit: "Prefer a list for now", layouts: ["No cards", "Focus + rail"] }),
    );
    // Skipped Tabs is omitted, never filled with its recommended value.
    expect(sendPrompt.mock.calls[0]![0]).not.toContain("Keep the tabs");

    // Answered: it leaves the dock and folds to header → answer chips inline.
    await waitFor(() => expect(screen.queryByRole("region", { name: "Pinned interactive elements" })).toBeNull());
    const transcript = screen.getByTestId("transcript");
    const chips = within(transcript).getAllByTestId("ask-user-summary-chip").map((chip) => chip.textContent);
    expect(chips).toEqual(["Widgets→Core four", "Edit mode→Prefer a list for now", "Layouts→No cards, Focus + rail"]);
    expect(within(transcript).queryByRole("button", { name: "Send answers" })).toBeNull();
    fireEvent.click(within(transcript).getByRole("button", { name: "Expand 3 answers sent" }));
    expect(within(transcript).getByText("Not answered")).toBeTruthy();
  });

  it("keeps Send disabled until at least one question is answered and omits pager for single-question sets", () => {
    const args = { questions: [ARGS.questions[3]!] };
    render(<Chat element={instance({ set: makeSet(args) })} />);
    expect(within(dock()).queryByRole("button", { name: "Back" })).toBeNull();
    expect(within(dock()).queryByRole("button", { name: "Next" })).toBeNull();
    const send = within(dock()).getByRole("button", { name: "Send answers" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dock()).getByRole("checkbox", { name: "Bento grid" }));
    expect((send as HTMLButtonElement).disabled).toBe(false);
  });

  it("accepts Other directly and reopens a folded question with its answer intact", () => {
    render(<Chat element={instance()} />);
    const widgets = within(question("Widgets"));
    fireEvent.click(widgets.getByRole("radio", { name: /Core four/ }));
    fireEvent.change(widgets.getByRole("textbox", { name: "Other answer for Widgets" }), {
      target: { value: "Only a clock" },
    });
    expect(widgets.getByRole("radio", { name: /Core four/ }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(widgets.getByRole("button", { name: "Fold Widgets" }));
    expect(widgets.getByText("Only a clock")).toBeTruthy();
    fireEvent.click(widgets.getByRole("button", { name: "Open Widgets" }));
    expect(widgets.getByRole<HTMLInputElement>("textbox", { name: "Other answer for Widgets" }).value).toBe("Only a clock");
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("chooses with arrow and number keys inside a focused question", () => {
    render(<Chat element={instance()} />);
    const radios = within(question("Widgets")).getAllByRole("radio");
    // One tab stop per question: the checked option.
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1, -1]);
    radios[0]!.focus();
    fireEvent.keyDown(radios[0]!, { key: "ArrowDown" });
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[1]);
    fireEvent.keyDown(radios[1]!, { key: "3" });
    expect(radios[2]!.getAttribute("aria-checked")).toBe("true");
    const nextBtn = within(dock()).getByRole("button", { name: "Next" });
    fireEvent.click(nextBtn);
    fireEvent.click(nextBtn);
    fireEvent.click(nextBtn);
    const boxes = within(question("Layouts")).getAllByRole("checkbox");
    boxes[0]!.focus();
    fireEvent.keyDown(boxes[0]!, { key: "2" });
    fireEvent.keyDown(boxes[1]!, { key: "3" });
    expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "true", "true", "false"]);
  });

  it("dismisses locally without a post", async () => {
    render(<Chat element={instance()} />);
    fireEvent.click(within(dock()).getByRole("button", { name: "Dismiss questions" }));
    expect(sendPrompt).not.toHaveBeenCalled();
    await waitFor(() => expect(within(screen.getByTestId("transcript")).getByText("Dismissed")).toBeTruthy());
  });

  it("advances on Enter across earlier pages and posts on Enter on the last page", async () => {
    render(<Chat element={instance()} />);
    const option = within(question("Widgets")).getByRole("radio", { name: /Core four/ });
    fireEvent.click(option);
    fireEvent.keyDown(option, { key: "Enter" });
    // Enter on page 1 of 4 advances to page 2 of 4 without posting prematurely.
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(within(dock()).getByText("2 of 4")).toBeTruthy();
    expect(question("Edit mode")).toBeTruthy();

    // Advance via Enter through pages 2 and 3, then Enter on page 4 posts.
    fireEvent.keyDown(within(question("Edit mode")).getAllByRole("radio")[0]!, { key: "Enter" });
    expect(within(dock()).getByText("3 of 4")).toBeTruthy();
    fireEvent.keyDown(within(question("Tabs")).getAllByRole("radio")[0]!, { key: "Enter" });
    expect(within(dock()).getByText("4 of 4")).toBeTruthy();
    expect(sendPrompt).not.toHaveBeenCalled();
    fireEvent.keyDown(within(question("Layouts")).getAllByRole("checkbox")[0]!, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Pinned interactive elements" })).toBeNull());
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("ask-user-summary-chip").textContent).toBe("Widgets→Core four");
  });

  it("shows and posts a discussion only on its own question", async () => {
    const element = instance({ threads: { edit: [{rowKey: "one", mine: true, text: "Can I reorder?"}, {rowKey: "two", mine: false, text: "Yes, with drag handles."}] } });
    render(<Chat element={element} />);
    const nextBtn = within(dock()).getByRole("button", { name: "Next" });
    fireEvent.click(nextBtn);
    const edit = question("Edit mode");
    fireEvent.click(within(edit).getByRole("button", {name: /Discuss Edit mode/}));
    expect(within(edit).getByText("Yes, with drag handles.")).toBeTruthy();
    fireEvent.click(nextBtn);
    expect(within(question("Tabs")).queryByText("Can I reorder?")).toBeNull();
    fireEvent.click(within(dock()).getByRole("button", { name: "Back" }));
    const editBack = question("Edit mode");
    const box = within(editBack).getByRole("textbox", {name: "Reply about Edit mode"});
    fireEvent.change(box, { target: {value: "What about touch?"} });
    expect(sendPrompt).not.toHaveBeenCalled();
    fireEvent.keyDown(box, {key: "Enter"});
    const set = makeSet();
    await waitFor(() => expect(sendPrompt).toHaveBeenCalledWith(formatQuestionThreadMessage(set, set.questions[1]!, "What about touch?")));
    expect((box as HTMLInputElement).value).toBe("");
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(within(dock()).getByRole<HTMLButtonElement>("button", {name:"Send answers"}).disabled).toBe(true);
  });

  it("offers no answer or discussion post in sterile mode while still allowing paging", () => {
    render(<Chat element={instance({set: makeSet({...ARGS, mode: "sterile"})})}/>);
    fireEvent.click(within(dock()).getByRole("button", { name: "Next" }));
    expect(within(dock()).getByText("2 of 4")).toBeTruthy();
    const edit = question("Edit mode");
    fireEvent.click(within(edit).getByRole("button", {name: /Discuss Edit mode/}));
    expect(within(edit).queryByRole("textbox", {name: "Reply about Edit mode"})).toBeNull();
    fireEvent.keyDown(within(edit).getByRole("radio", {name: /Edit mode with a tray/}), {key: "Enter"});
    expect(within(dock()).queryByRole("button", {name:"Send answers"})).toBeNull();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("keeps the set pending and the draft when the send fails", async () => {
    sendPrompt.mockRejectedValueOnce(new Error("gateway down"));
    render(<Chat element={instance()} />);
    fireEvent.click(within(question("Widgets")).getByRole("radio", { name: /Let me pick/ }));
    fireEvent.click(within(dock()).getByRole("button", { name: "Send answers" }));
    expect(await within(dock()).findByText("Could not send answers. Try again.")).toBeTruthy();
    expect(within(question("Widgets")).getByRole("radio", { name: /Let me pick/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the draft when the user overrides the mode with a reply box open", () => {
    render(<Chat element={instance()} />);
    const widgets = within(question("Widgets"));
    fireEvent.click(widgets.getByRole("radio", { name: /Core four/ }));
    fireEvent.click(widgets.getByRole("button", { name: "Discuss Widgets" }));
    fireEvent.change(widgets.getByRole("textbox", { name: "Reply about Widgets" }), { target: { value: "Why four?" } });
    fireEvent.click(within(dock()).getByRole("button", { name: "Interactive" }));
    expect(widgets.queryByRole("textbox", { name: "Reply about Widgets" })).toBeNull();
    fireEvent.keyDown(widgets.getByRole("radio", { name: /Core four/ }), { key: "Enter" });
    expect(sendPrompt).not.toHaveBeenCalled();
    fireEvent.click(within(dock()).getByRole("button", { name: "Sterile" }));
    expect(widgets.getByRole<HTMLInputElement>("textbox", { name: "Reply about Widgets" }).value).toBe("Why four?");
    expect(widgets.getByRole("radio", { name: /Core four/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("blocks duplicate posts while an in-flight answer moves from the dock into the transcript", async () => {
    let accepted!: () => void;
    sendPrompt.mockReturnValueOnce(new Promise((resolve) => { accepted = resolve; }));
    render(<Chat element={instance()} />);
    fireEvent.click(within(question("Widgets")).getByRole("radio", { name: /Core four/ }));
    fireEvent.click(within(dock()).getByRole("button", { name: "Send answers" }));
    fireEvent.click(within(dock()).getByTestId("interactive-element-pin"));
    const transcript = within(screen.getByTestId("transcript"));
    const pending = transcript.getByRole<HTMLButtonElement>("button", { name: "Sending…" });
    expect(pending.disabled).toBe(true);
    fireEvent.click(pending);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    accepted();
    await waitFor(() => expect(transcript.getByTestId("ask-user-summary-chip").textContent).toBe("Widgets→Core four"));
  });

  it("keeps the pending set and typed answers across a restart", () => {
    const first = render(<Chat element={instance()} />);
    fireEvent.click(within(dock()).getByRole("button", { name: "Next" }));
    fireEvent.click(within(question("Edit mode")).getByRole("radio", { name: "Other…" }));
    fireEvent.change(within(dock()).getByRole("textbox", { name: "Other answer for Edit mode" }), {
      target: { value: "Half and half" },
    });
    first.unmount();
    askUserDrafts.reload();
    interactiveElementPins.reload();

    render(<Chat element={instance()} />);
    fireEvent.click(within(dock()).getByRole("button", { name: "Next" }));
    expect((within(dock()).getByRole("textbox", { name: "Other answer for Edit mode" }) as HTMLInputElement).value).toBe("Half and half");
    expect(within(dock()).getByRole("button", { name: "Send answers" })).toBeTruthy();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("leaves the set pending while the user types an ordinary chat message", () => {
    render(<Chat element={instance()} />);
    const composer = screen.getByRole("textbox", { name: "Message composer" });
    composer.focus();
    fireEvent.change(composer, { target: { value: "Actually, one more thing" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(within(dock()).getByRole("button", { name: "Send answers" })).toBeTruthy();
    expect(document.activeElement).toBe(composer);
  });

  it("shows the answers read back from the transcript as the summary", () => {
    render(
      <Chat
        element={instance({ resolution: { status: "accept", answers: { widgets: "All of them", layouts: ["Bento grid"] }, at: 1 } })}
      />,
    );
    expect(screen.queryByRole("region", { name: "Pinned interactive elements" })).toBeNull();
    const chips = within(screen.getByTestId("transcript")).getAllByTestId("ask-user-summary-chip");
    expect(chips.map((chip) => chip.textContent)).toEqual(["Widgets→All of them", "Layouts→Bento grid"]);
  });

  it("expires to cancel without sending anything, including the preselected answers", () => {
    render(<Chat element={instance({ set: makeSet(ARGS, "2020-01-01T00:00:00Z") })} />);
    expect(within(screen.getByTestId("transcript")).getByText("Expired")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send answers" })).toBeNull();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("renders a human label instead of the raw set ID on resolved and unresolved question references", async () => {
    const pendingElement = instance();
    const view = render(<Chat element={pendingElement} />);
    const transcript = screen.getByTestId("transcript");
    expect(transcript.textContent).not.toContain("ask_0123456789ab");
    const chipButton = within(transcript).getByRole("button", { name: /Question/ });
    expect(chipButton.textContent).toContain("Question");
    expect(chipButton.textContent).not.toContain("ask_0123456789ab");
    expect(chipButton.getAttribute("aria-label") ?? "").not.toContain("ask_0123456789ab");

    // Hovering opens the preview with a human label while still resolving by the original set ID.
    fireEvent.pointerEnter(chipButton, { pointerType: "mouse" });
    const preview = await screen.findByRole("dialog", { name: "Question preview" }, { timeout: 4000 });
    expect(preview.getAttribute("data-peek")).toBe("question");
    expect(preview.textContent).not.toContain("ask_0123456789ab");
    expect(document.body.innerHTML).not.toContain("ask_0123456789ab preview");
    view.unmount();

    // Unresolved reference (different ownerKey): falls back to human children without the raw set ID.
    function UnresolvedSummary() {
      const desc = askUserElementType.useDescription(pendingElement);
      return (
        <InteractiveElementsProvider ownerKey="chat:other" elements={[pendingElement]}>
          <div data-testid="unresolved-summary">{desc.summary}</div>
        </InteractiveElementsProvider>
      );
    }
    render(<UnresolvedSummary />);
    const unresolved = screen.getByTestId("unresolved-summary");
    expect(unresolved.textContent).toContain("Question");
    expect(unresolved.textContent).not.toContain("ask_0123456789ab");
    expect(within(unresolved).queryByRole("button")).toBeNull();
  });
});
