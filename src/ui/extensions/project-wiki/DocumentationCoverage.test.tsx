// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DocumentationCoverage from "./DocumentationCoverage";
import { CoverageDoor } from "./CoverageDoor";

const api = vi.hoisted(() => ({ read: vi.fn(), diff: vi.fn() }));
vi.mock("@/ui/extensions/host", async original => ({
  ...await original<typeof import("@/ui/extensions/host")>(),
  readProjectPageCoverage: api.read, readProjectPageDiff: api.diff,
  TicketChip: ({alias}: {alias: string}) => <button>{alias}</button>,
}));
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const content = "# Guide\r\n\r\nTrack the author.\r\n";
const guide = {
  slug: "authors", kind: "docs", sha256: hash(content), commit: "a".repeat(40), audience: "user",
  state: "verified", changed: true, blocks: [{ block_id: "intro", start_line: 3, end_line: 3,
    sha256: hash("Track the author."), evidence: [{ kind: "approved_mockup", ref: "link:example" }] }],
};
const row = {
  feature: "Authors", release: "1", ticket_id: "t", ticket_ref: "T-1", title: "Keep bylines",
  state: "outstanding", commit: "b".repeat(40), guides: [guide, {
    ...guide, slug: "identity-ids", state: "pending_review", audience: "developer", commit: null, sha256: null,
  }], evidence: [],
};
const result = {
  project_id: "p", release: "1", releases: ["1","2"], features: ["Authors"], audiences: ["developer","user"],
  counts: { merged: 1, outstanding: 1, covered: 0, exempt: 0, unassessed: 0 }, rows: [row], has_more: true,
};
const scope = { project_id: "p" };
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  api.read.mockResolvedValue(result);
  api.diff.mockResolvedValue({ path: "docs/authors.md", commit: guide.commit, content,truncated: false });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("reads only on demand and lists verified and pending guides on a ticket", async () => {
  render(<CoverageDoor scope={{...scope, ticket_id: "t"}} />);
  expect(api.read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Affected guides"));
  await screen.findByText("Keep bylines");
  expect(api.read).toHaveBeenCalledWith({ ...scope, ticket_id: "t", limit: 10, offset: 0 });
  expect(screen.getByRole("button",{name:/Pending review/}).hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button",{name:/Verified/}));
  await screen.findByText("Lines 3–3 · intro");
  expect(api.diff).toHaveBeenCalledWith({...scope,kind:"docs",slug:"authors",commit:guide.commit});
  expect(screen.getByText("link:example")).toBeTruthy();
  fireEvent.click(screen.getByText("Back to records"));
  expect(api.read).toHaveBeenCalledTimes(1);
});

it("keeps filters and count drilldowns scoped, resetting pagination on changes", async () => {
  render(<DocumentationCoverage scope={scope}/>);
  await screen.findByText("0 of 1 covered");
  fireEvent.change(screen.getByLabelText("Feature"), {target:{value:"Authors"}});
  fireEvent.change(await screen.findByLabelText("Audience"), {target:{value:"developer"}});
  fireEvent.click(await screen.findByText("Outstanding · 1"));
  fireEvent.click(await screen.findByText("Next"));
  expect(api.read).toHaveBeenLastCalledWith({...scope, feature:"Authors", audience:"developer", release:"1",
    state:"outstanding", offset:10, limit:10});
  fireEvent.change(await screen.findByLabelText("Release"), {target:{value:"2"}});
  expect(api.read).toHaveBeenLastCalledWith({...scope, release:"2", offset:0, limit:10});
  await screen.findByRole("alert");
});

it("withholds unverified snapshots even if the path and commit are right", async () => {
  api.diff.mockResolvedValue({ path:"docs/authors.md",commit:guide.commit,content:"unexpected",truncated:false });
  render(<DocumentationCoverage scope={{...scope, kind:"docs",slug:"authors",commit:guide.commit}}/>);
  fireEvent.click(await screen.findByRole("button",{name:/Verified/}));
  await screen.findByRole("alert");
  expect(screen.queryByText("unexpected")).toBeNull();
});

it("distinguishes no ledger from an exempt release", async () => {
  const empty = { ...result, rows:[], has_more:false, counts:{...result.counts,outstanding:0,exempt:1} };
  api.read.mockResolvedValueOnce({...empty,releases:[]}).mockResolvedValueOnce(empty);
  const {unmount}=render(<DocumentationCoverage scope={scope}/>);
  await screen.findByText(/No documentation assessments/);
  expect(screen.queryByText(/No applicable/)).toBeNull();
  unmount();
  render(<DocumentationCoverage scope={scope}/>);
  await screen.findByText("No applicable changes");
});

it("rejects answers for a different project or page revision", async () => {
  api.read.mockResolvedValueOnce({...result,project_id:"q"});
  const {unmount}=render(<DocumentationCoverage scope={scope}/>);
  await screen.findByRole("alert");
  unmount();
  render(<DocumentationCoverage scope={{...scope,kind:"docs",slug:"authors",commit:"e".repeat(40)}}/>);
  await screen.findByRole("alert");
  expect(screen.queryByText("Keep bylines")).toBeNull();
});


it("keeps the parent ticket open on Escape inside Affected guides", async () => {
  const parentEscape = vi.fn();
  render(<div onKeyDown={parentEscape}>
    <CoverageDoor scope={{ ...scope, ticket_id: "t" }} />
  </div>);
  const trigger = screen.getByRole("button", { name: "Affected guides" });
  fireEvent.click(trigger);
  await screen.findByText("Keep bylines");
  const close = screen.getByRole("button", { name: "Close coverage" });
  fireEvent.keyDown(close, { key: "Escape", isComposing: true });
  expect(screen.getByRole("dialog")).toBeTruthy();
  parentEscape.mockClear();
  fireEvent.keyDown(close, { key: "Escape" });
  expect(parentEscape).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger.isConnected).toBe(true);
});
