// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BoardLinkPicker } from "./BoardLinkPicker";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

afterEach(cleanup);
const ticket: ActionItem = {...EMPTY_DRAFT, id:"a", title:"Voice", ref:"T-11", egregoreProjectId:"p", createdAt:1, updatedAt:1};
const initial = { items:[ticket], scope:"p", allowParent:true, links:[] };
function pick(kind: string, query: string) {
  fireEvent.click(screen.getByText("+ Add link"));
  fireEvent.change(screen.getByLabelText("Link kind"), { target: { value: kind } });
  fireEvent.change(screen.getByLabelText("Find a link"), { target: { value: query } });
}

it.each(["relates_to", "follow_up_of", "duplicates", "blocks", "sub_task_of"])("resolves %s by stable item id", async kind => {
  const onAdd = vi.fn();
  render(<BoardLinkPicker {...initial} onAdd={onAdd}/>);
  pick(kind, "t-11");
  fireEvent.click(screen.getByText("T-11 · Voice"));
  expect(onAdd).toHaveBeenCalledWith({kind, toType:"item", toRef:"a"});
  await screen.findByText("+ Add link");
});

it.each(["rca","spec","research","plan","report","receipt","brief","design","mockup"])("keeps a manual %s document's type independently of filename", async kind => {
  const onAdd = vi.fn();
  const onRemove = vi.fn();
  const view = render(<BoardLinkPicker {...initial} onAdd={onAdd} onRemove={onRemove}/>);
  pick(kind, "docs/test.md");
  fireEvent.click(screen.getByText("docs/test.md"));
  const link = {kind:"documented_by", toType:"document", toRef:"docs/test.md", metadata:{docKind:kind}};
  expect(onAdd).toHaveBeenCalledWith(link);
  await screen.findByText("+ Add link");
  view.rerender(<BoardLinkPicker {...initial} links={[link]} onAdd={onAdd} onRemove={onRemove}/>);
  fireEvent.click(screen.getByLabelText(/^Remove .*test.md · manual$/));
  expect(onRemove).toHaveBeenCalledWith(link);
});

it("matches local associations, refuses unsafe references, and keeps an unsuccessful search open", async () => {
  const onAdd = vi.fn().mockRejectedValue(new Error("Refused"));
  render(<BoardLinkPicker {...initial} sources={["/project/voice.md"]} onAdd={onAdd}/>);
  pick("rca", "javascript://evil");
  expect(screen.getByText("No matches")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Find a link"), {target:{value:"voice"}});
  fireEvent.click(screen.getByText("/project/voice.md"));
  await screen.findByText("Refused");
  expect(screen.getByLabelText("Find a link")).toBeTruthy();
});

it("searches projected document links and ignores pruned rows", () => {
  const doc = {id:"l", kind:"documented_by", fromId:ticket.id, toType:"document", toRef:"plans/test.md",
    toVersion:null, state:"active", metadata:{}, createdAt:1, updatedAt:1};
  render(<BoardLinkPicker {...initial} items={[{ ...ticket, boardLinks:[doc, { ...doc, state:"pruned", toRef:"plans/test-old.md" }] }]}
    onAdd={vi.fn()}/>);
  pick("plan", "test");
  expect(screen.getByText(doc.toRef)).toBeTruthy();
  expect(screen.queryByText("plans/test-old.md")).toBeNull();
});
