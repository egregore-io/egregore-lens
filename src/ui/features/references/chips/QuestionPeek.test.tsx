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
import { QuestionReference } from "./QuestionReference";

vi.mock("./ReferencePeek", async (original) => {
  const real = await original<typeof import("./ReferencePeek")>();
  return { ...real, usePeekDiscussion: () => ({ discussionOpen: true, setDiscussionOpen: () => {} }) };
});

const send = vi.fn<(text: string) => Promise<void>>();
const owner = "session:trisha";
const setId = "ask_abc123def456";
const target = {kind: "question" as const, ownerKey: owner, setId};
const question = {id: "Q-12", header: "Visibility", question: "Keep Close visible?", multiSelect: false,
  options: ["Always visible", "On hover only"].map(label => ({label, description: null, recommended: false}))};
function element(): InteractiveElementInstance<AskUserElementPayload> {
  return {id:setId, ownerKey:owner, type:ASK_USER_ELEMENT_TYPE, rowId:"ask-row", mode:"interactive",
    host:{ownerLabel:"trisha",sendPrompt:send},payload:{set:{setId,expiresAt:null,questions:[question],mode:"interactive"},
      agentName:"trisha",resolution:null,threads:{"Q-12":[{rowKey:"comment",mine:false,text:"Please choose."}]}}};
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
