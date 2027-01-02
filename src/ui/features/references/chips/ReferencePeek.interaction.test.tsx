// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { closeOverlay, openOverlay } from "@/stores/workbench/overlays/overlayStore";
import { registerOverlay } from "@/ui/workbench/overlays/overlayRegistry";
import { ReferencePeek, usePeekDiscussion } from "./ReferencePeek";

vi.mock("./peekCards", () => ({
  default: function TestCard({ target, expanded, onExpand }: { target: { kind: string }; expanded: boolean; onExpand(): void }) {
    const { discussionOpen, setDiscussionOpen } = usePeekDiscussion();
    return <>
      {target.kind === "question" && <textarea aria-label="Other answer" />}
      {discussionOpen && <input aria-label="Reply" />}
      <footer className="lens-peek-foot">
        <button data-peek-discuss onClick={() => setDiscussionOpen(!discussionOpen)}>Discussion</button>
        <button onClick={onExpand}>{expanded ? "Collapse" : "Expand"}</button>
      </footer>
    </>;
  },
}));
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensMobile;
  vi.unstubAllGlobals();
});
it("opens files on one phone tap while suppressing activation after a hold", () => {
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const go = vi.fn();
  const menu = vi.fn();
  render(<ReferencePeek target={{ kind: "file", path: "/notes.md", projectId: null }} label="Preview" actions={{ open: go }}>
    <button onClick={go} onContextMenu={menu}>notes.md</button>
  </ReferencePeek>);
  const chip = screen.getByText("notes.md");
  fireEvent.click(chip);
  expect(go).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.contextMenu(chip);
  fireEvent.click(chip, { detail: 1 });
  expect(menu).toHaveBeenCalledOnce();
  expect(go).toHaveBeenCalledOnce();
});
it("previews a phone row in a sheet, preserves its controls, opens once on double tap", async () => {
  document.documentElement.dataset.lensMobile = "1";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const go = vi.fn();
  const edit = vi.fn();
  render(<ReferencePeek anchor="row" target={{kind: "ticket", alias: "T-1"}} label="T-1" actions={{}}>
    <div role="button" onClick={go}>Ticket<button onClick={e => { e.stopPropagation(); edit(); }}>Edit</button></div>
  </ReferencePeek>);
  const row = screen.getByText("Ticket");
  fireEvent.click(screen.getByText("Edit"));
  expect(edit).toHaveBeenCalledOnce();
  fireEvent.click(row);
  expect(go).not.toHaveBeenCalled();
  const sheet = await screen.findByRole("dialog", { name: "T-1" });
  expect(sheet.classList.contains("lens-phone-sheet")).toBe(true);
  fireEvent.click(await within(sheet).findByText("Discussion"));
  expect(within(sheet).getByRole("textbox")).toBeTruthy();
  fireEvent.click(within(sheet).getByLabelText("Close"));
  fireEvent.click(row);
  fireEvent.click(row);
  await pause();
  expect(go).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
});
const pause = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 430)); });

it("shows no preview of a ticket that has just closed until the pointer moves", async () => {
  registerOverlay("command-palette", () => null);
  render(<ReferencePeek anchor="text" label="T-1" target={{ kind: "ticket", alias: "T-1" }} actions={{}}><button>T-1</button></ReferencePeek>);
  const chip = screen.getByText("T-1");
  closeOverlay(openOverlay({ kind: "command-palette" }));
  act(() => chip.focus());
  fireEvent.pointerEnter(chip, { pointerType: "mouse" });
  await pause();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.pointerLeave(chip, { pointerType: "mouse" });
  fireEvent.pointerMove(document.body);
  fireEvent.pointerEnter(chip, { pointerType: "mouse" });
  expect(await screen.findByRole("dialog", { name: "T-1" })).toBeTruthy();
});

it("retains an active discussion across scroll, mouse-out and competing chip hovers", async () => {
  render(<div data-testid="feed" style={{ overflowY: "auto" }}>
    {["T-1", "T-2"].map(alias => <ReferencePeek key={alias} anchor="text" label={alias} target={{ kind: "ticket", alias }} actions={{}}>
      <button>{alias}</button>
    </ReferencePeek>)}
  </div>);
  const trigger = screen.getByText("T-1");
  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  const dialog = await screen.findByRole("dialog", { name: "T-1" });
  const discuss = await within(dialog).findByText("Discussion");
  fireEvent.click(discuss);
  const reply = within(dialog).getByRole("textbox");
  act(() => reply.focus());
  fireEvent.change(reply, { target: { value: "Which build?" } });
  fireEvent.scroll(screen.getByTestId("feed"));
  fireEvent.pointerLeave(dialog, { pointerType: "mouse" });
  fireEvent.pointerEnter(screen.getByText("T-2"), { pointerType: "mouse" });
  await pause();
  expect(screen.getAllByRole("dialog")).toEqual([dialog]);
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Which build?");
  fireEvent.keyDown(reply, { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.activeElement).toBe(discuss);
  fireEvent.keyDown(discuss, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  await pause();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("retains a free-text question draft when its chat scrolls", async () => {
  render(<div data-testid="feed"><ReferencePeek label="Question" target={{ kind: "question", ownerKey: "owner", setId: "ask_1" }} actions={{}}>
    <button>Question source</button>
  </ReferencePeek></div>);
  const source = screen.getByText("Question source");
  fireEvent.pointerEnter(source, { pointerType: "mouse" });
  const draft = await screen.findByRole("textbox", { name: "Other answer" });
  act(() => draft.focus());
  fireEvent.input(draft, { target: { value: "Somewhere else" } });
  fireEvent.scroll(screen.getByTestId("feed"));
  expect(screen.getByRole("dialog").contains(draft)).toBe(true);
  fireEvent.keyDown(draft, { key: "Escape" });
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps an unsent reply open when the keyboard leaves the final control", async () => {
  render(<><ReferencePeek label="T-1" target={{kind: "ticket", alias: "T-1"}} actions={{}}>
    <button>Ticket</button></ReferencePeek><button>Outside</button></>);
  fireEvent.pointerEnter(screen.getByText("Ticket"), {pointerType: "mouse"});
  fireEvent.click(await screen.findByText("Discussion"));
  const field = screen.getByRole("textbox") as HTMLInputElement;
  fireEvent.input(field, {target: {value: "Unsent"}});
  const last = screen.getByText("Expand");
  act(() => last.focus());
  fireEvent.keyDown(last, {key: "Tab"});
  act(() => screen.getByText("Outside").focus());
  expect(screen.getByRole("dialog").contains(field)).toBe(true);
  expect(field.value).toBe("Unsent");
});
