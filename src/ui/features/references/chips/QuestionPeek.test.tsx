// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InteractiveElementDock, InteractiveElementsProvider } from "@/ui/features/chat/interactive/InteractiveElementFrame";
import { askUserDrafts } from "@/ui/features/chat/askUser/askUserDrafts";
import { askUserElementType, ASK_USER_ELEMENT_TYPE, type AskUserElementPayload } from "@/ui/features/chat/askUser/AskUserElement";
import { parseAskUserMarker } from "@/ui/features/chat/askUser/askUserModel";
import { registerInteractiveElementType, type InteractiveElementInstance } from "@/ui/features/chat/interactive/interactiveElementRegistry";
import { referenceFor } from "../references";
import { QuestionPeek } from "./QuestionPeek";
import { ReferencePeek } from "./ReferencePeek";
import { QuestionReference } from "./QuestionReference";

vi.mock("./ReferencePeek", async (original) => {
  const real = await original<typeof import("./ReferencePeek")>();
  return { ...real, usePeekDiscussion() {
    const host = real.usePeekDiscussion();
    return real.useInsidePeek() ? host : { discussionOpen: true, setDiscussionOpen: () => {} };
  }};
});

const send = vi.fn<(text: string) => Promise<void>>();
const owner = "session:triage";
const setId = "ask_abc123def456";
const target = {kind: "question" as const, ownerKey: owner, setId};
const question = {id: "Q-12", header: "Visibility", question: "Keep Close visible?", multiSelect: false,
  options: ["Always visible", "On hover only"].map(label => ({label, description: null, recommended: false}))};
function element(): InteractiveElementInstance<AskUserElementPayload> {
  return {id:setId, ownerKey:owner, type:ASK_USER_ELEMENT_TYPE, rowId:"ask-row", mode:"interactive",
    host:{ownerLabel:"triage",sendPrompt:send},payload:{set:{setId,expiresAt:null,questions:[question],mode:"interactive"},
      agentName:"triage",resolution:null,threads:{"Q-12":[{rowKey:"comment",mine:false,text:"Please choose."}]}}};
}
const card = <QuestionPeek target={target} actions={{}} expanded={false} onExpand={()=>{}} />;
beforeEach(()=>{localStorage.clear();askUserDrafts.reload();send.mockReset();send.mockResolvedValue(undefined);});
afterEach(cleanup);
it("links only a unique real question of the owning conversation, by source set ID or question ID", () => {
  expect(referenceFor(setId)?.kind).toBe("question");
  expect(referenceFor("Q-12")?.kind).toBe("question");
  const rows = <><QuestionReference token="Q-12">Q-12</QuestionReference><QuestionReference token={setId}>{setId}</QuestionReference></>;
  const view=render(<InteractiveElementsProvider ownerKey={owner} elements={[element()]}>{rows}</InteractiveElementsProvider>);
  expect(screen.getAllByRole("button")).toHaveLength(2);
  view.rerender(<InteractiveElementsProvider ownerKey="different" elements={[element()]}>{rows}</InteractiveElementsProvider>);
  expect(screen.queryByRole("button")).toBeNull();
});
it("quick answer posts the canonical answer to this set and locks on receipt", async () => {
  render(<InteractiveElementsProvider ownerKey={owner} elements={[element()]}>{card}</InteractiveElementsProvider>);
  expect(screen.queryByText(setId)).toBeNull();
  expect(screen.getByText("Q-12")).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"On hover only"}));
  await waitFor(()=>expect(screen.getByText("Answered")).toBeTruthy());
  expect(parseAskUserMarker(send.mock.calls[0][0])).toMatchObject({kind:"answers",setId,answers:{"Q-12":"On hover only"}});
  expect(screen.queryByRole("button",{name:"Always visible"})).toBeNull();
});
it("retains a rejected free answer, retries, then posts follow-ups to the same question", async () => {
  send.mockRejectedValueOnce(new Error("offline"));
  render(<InteractiveElementsProvider ownerKey={owner} elements={[element()]}>{card}</InteractiveElementsProvider>);
  const input=screen.getByRole("textbox",{name:/Answer/});
  fireEvent.change(input,{target:{value:"Use a setting"}});
  fireEvent.submit(input.closest("form")!);
  await screen.findByText(/Could not send/);
  expect((input as HTMLInputElement).value).toBe("Use a setting");
  fireEvent.submit(input.closest("form")!);
  await screen.findByText("Answered");
  const reply=screen.getByRole("textbox",{name:/Reply/});
  fireEvent.change(reply,{target:{value:"Prefer hover for a mouse"}});
  fireEvent.submit(reply.closest("form")!);
  await waitFor(()=>expect(send).toHaveBeenCalledTimes(3));
  expect(parseAskUserMarker(send.mock.calls[2][0])).toMatchObject({kind:"thread",setId,questionId:"Q-12",text:"Prefer hover for a mouse"});
});
it("a sterile or missing owner never receives an answer", () => {
  const instance=element();instance.mode="sterile";
  const view=render(<InteractiveElementsProvider ownerKey={owner} elements={[instance]}>{card}</InteractiveElementsProvider>);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect((screen.getByRole("button",{name:"Always visible"}) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<InteractiveElementsProvider ownerKey="different" elements={[element()]}>{card}</InteractiveElementsProvider>);
  expect(screen.queryByRole("button",{name:"Always visible"})).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("ambiguous question IDs remain text and never borrow another set", () => {
  const first = element();
  const second = { ...first, id: "ask_other", payload: { ...first.payload, set: { ...first.payload.set, setId: "ask_other" } } };
  render(<InteractiveElementsProvider ownerKey={owner} elements={[first, second]}>
    <QuestionReference token="Q-12">Q-12</QuestionReference>
  </InteractiveElementsProvider>);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByText("Q-12")).toBeTruthy();
});

it("one editor owns the send while a post is pending; closing returns the original body", async () => {
  const unregister = registerInteractiveElementType(ASK_USER_ELEMENT_TYPE, askUserElementType);
  let settle!: () => void;
  send.mockImplementationOnce(() => new Promise<void>(resolve => { settle = resolve; }));
  const instance = element();
  function Chat({ peek }: { peek: boolean }) {
    return <InteractiveElementsProvider ownerKey={owner} elements={[instance]}>
      <InteractiveElementDock />{peek && <div data-testid="preview">{card}</div>}
    </InteractiveElementsProvider>;
  }
  try {
    const view = render(<Chat peek />);
    const body = document.querySelector<HTMLElement>(".lens-interactive-body")!;
    expect(body.inert).toBe(true);
    const answer = within(screen.getByTestId("preview")).getByRole("button", {name:"Always visible"});
    fireEvent.click(answer);
    fireEvent.click(answer);
    expect(send).toHaveBeenCalledTimes(1);
    view.rerender(<Chat peek={false} />);
    expect(body.inert).toBe(false);
    await act(async () => settle());
    expect(parseAskUserMarker(send.mock.calls[0][0])).toMatchObject({kind:"answers", setId});
  } finally {
    unregister();
  }
});

it("keeps multi-question sets editable together and requires the canonical explicit submit", async () => {
  const instance = element();
  instance.payload.set = {...instance.payload.set, questions:[question, {...question, id:"other",header:"Other area",question:"Keep it?"}]};
  render(<InteractiveElementsProvider ownerKey={owner} elements={[instance]}>{card}</InteractiveElementsProvider>);
  const first = screen.getByRole("radiogroup", {name:"Keep Close visible?"});
  fireEvent.click(within(first).getByRole("radio",{name:"Always visible"}));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button",{name:"Send answers"}));
  await screen.findByText("Answered");
  expect(parseAskUserMarker(send.mock.calls[0][0])).toMatchObject({kind:"answers",setId,answers:{"Q-12":"Always visible"}});
});

function openQuestionReplyEditors() {
  const instance = element();
  instance.payload.set = { ...instance.payload.set, questions: [
    question, { ...question, id: "other", header: "Other area", question: "Keep it?" },
  ] };
  render(<InteractiveElementsProvider ownerKey={owner} elements={[instance]}>{card}</InteractiveElementsProvider>);
  const inner = within(screen.getByTestId("ask-user-element"));
  fireEvent.click(inner.getByRole("button", { name: /^Discuss Visibility/ }));
  const footer = screen.getByRole("button", { name: "Send" }).closest("form")!;
  return [
    inner.getByRole<HTMLInputElement>("textbox", { name: "Reply about Visibility" }),
    within(footer).getByRole<HTMLInputElement>("textbox", { name: "Reply about Visibility" }),
  ];
}

it.each([0, 1])("serializes both editors when question reply editor %i submits first", async (first) => {
  let settle!: () => void;
  send.mockImplementationOnce(() => new Promise<void>(resolve => { settle = resolve; }));
  const inputs = openQuestionReplyEditors();
  fireEvent.change(inputs[first], { target: { value: "First reply" } });
  fireEvent.submit(inputs[first].closest("form")!);
  const bothPending = inputs.every(input => input.closest("form")!.querySelector("button")!.disabled);
  fireEvent.submit(inputs[1 - first].closest("form")!);
  await act(async () => settle());
  expect(send).toHaveBeenCalledTimes(1);
  expect(bothPending).toBe(true);
  expect(inputs.map(input => input.value)).toEqual(["", ""]);
});

it.each([
  { first: 0, next: "Follow-up" },
  { first: 1, next: "Follow-up" },
  { first: 0, next: "First reply" },
])("preserves '$next' typed while editor $first awaits acknowledgement", async ({ first, next }) => {
  let settle!: () => void;
  send.mockImplementationOnce(() => new Promise<void>(resolve => { settle = resolve; }));
  const inputs = openQuestionReplyEditors();
  fireEvent.change(inputs[first], { target: { value: "First reply" } });
  fireEvent.submit(inputs[first].closest("form")!);
  const other = inputs[1 - first];
  const editableWhilePending = !other.disabled;
  fireEvent.change(other, { target: { value: "Writing a new reply" } });
  fireEvent.change(other, { target: { value: next } });
  await act(async () => settle());
  expect(editableWhilePending).toBe(true);
  expect(inputs.map(input => input.value)).toEqual([next, next]);
  fireEvent.submit(other.closest("form")!);
  await waitFor(() => expect(other.value).toBe(""));
  expect(send.mock.calls.map(([body]) => parseAskUserMarker(body))).toEqual([
    {kind:"thread",setId,questionId:"Q-12",text:"First reply"},
    {kind:"thread",setId,questionId:"Q-12",text:next},
  ]);
});

it("keeps an accepted answer visible after the question discussion expires", () => {
  const instance = element();
  instance.payload.set.expiresAt = Date.now() - 1000;
  instance.payload.resolution = {status:"accept", at:Date.now() - 5000, answers:{[question.id]:"Always visible"}};
  render(<InteractiveElementsProvider ownerKey={owner} elements={[instance]}>{card}</InteractiveElementsProvider>);
  expect(screen.getByText("Always visible")).toBeTruthy();
  expect(screen.getByText("Please choose.")).toBeTruthy();
  expect(screen.queryByRole("textbox", {name:"Reply about Visibility"})).toBeNull();
});

it("rechecks the deadline on submit before the expiry timer updates the form or peek", async () => {
  vi.useFakeTimers();
  try {
    const instance = element();
    const deadline = Date.now() + 1000;
    instance.payload.set = {...instance.payload.set, expiresAt:deadline, questions:[
      question, {...question, id:"Q-13", header:"Timing", question:"When?"},
    ]};
    render(<InteractiveElementsProvider ownerKey={owner} elements={[instance]}>{card}</InteractiveElementsProvider>);
    fireEvent.click(screen.getByRole("button", {name:/^Discuss Visibility/}));
    const editors = screen.getAllByRole("textbox", {name:"Reply about Visibility"});
    fireEvent.change(editors[0], {target:{value:"Unsent"}});
    vi.setSystemTime(deadline);
    for (const editor of editors) fireEvent.submit(editor.closest("form")!);
    await act(async () => { vi.advanceTimersByTime(1100); });
    expect(send).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", {name:"Reply about Visibility"})).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

async function openQuestionFooter(instance = element()) {
  render(<InteractiveElementsProvider ownerKey={owner} elements={[instance]}>
    <ReferencePeek target={target} label="Question preview" actions={{}}><button>Question chip</button></ReferencePeek>
  </InteractiveElementsProvider>);
  fireEvent.pointerEnter(screen.getByRole("button", {name:"Question chip"}), {pointerType:"mouse"});
  const toggle = await screen.findByRole("button", {name:"Discussion about Visibility"}, {timeout:4000});
  fireEvent.click(toggle);
  return toggle;
}

it("discards the visible free answer when Escape closes question discussion", async () => {
  const toggle = await openQuestionFooter();
  const field = screen.getByRole("textbox", {name:"Answer Visibility"});
  fireEvent.change(field, {target:{value:"Dismiss this answer"}});
  fireEvent.keyDown(field, {key:"Escape"});
  expect(document.activeElement).toBe(toggle);
  fireEvent.click(toggle);
  expect(screen.getByRole<HTMLInputElement>("textbox", {name:"Answer Visibility"}).value).toBe("");
  expect(send).not.toHaveBeenCalled();
});

it.each([false, true])("Escape during a pending question reply clears only a newer draft (edited=%s)", async edited => {
  const instance = element();
  instance.payload.resolution = {status:"accept", at:Date.now(), answers:{[question.id]:"Always visible"}};
  let reject!: (reason: Error) => void;
  send.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const toggle = await openQuestionFooter(instance);
  const field = screen.getByRole("textbox", {name:"Reply about Visibility"});
  fireEvent.change(field, {target:{value:"Pending reply"}});
  fireEvent.submit(field.closest("form")!);
  if (edited) fireEvent.change(field, {target:{value:"My new draft"}});
  fireEvent.keyDown(field, {key:"Escape"});
  await act(async () => reject(new Error("offline")));
  fireEvent.click(toggle);
  expect(screen.getByRole<HTMLInputElement>("textbox", {name:"Reply about Visibility"}).value)
    .toBe(edited ? "" : "Pending reply");
  expect(send).toHaveBeenCalledTimes(1);
});
