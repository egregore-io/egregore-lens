// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { PageHistoryDoor, resetPageHistoryForTests } from "./PageHistory";

const api = vi.hoisted(() => ({
  history: vi.fn(), diff:vi.fn(), inventory:vi.fn(), enroll:vi.fn(), rulings:vi.fn(),
  capturePending: vi.fn(), finishPartial: vi.fn(),
}));
vi.mock("@/ui/extensions/host", () => ({
  createExtensionStorage: () => ({}),
  readProjectPageHistory: api.history, readProjectPageDiff:api.diff,
  readProjectPageInventory:api.inventory, enrollProjectPages:api.enroll,
  capturePendingProjectPages: api.capturePending, finishPartialProjectPage: api.finishPartial,
  usePageRulingsReader:()=>api.rulings,
  ReferenceAnchor:({children}:{children:string}) => <a href="#now">{children}</a>,
  referenceFor: (id:string)=>({kind:"decision",value:id}),
}));

const props = {projectId:"a",kind:"plans",slug:"demo",pagePath:"/repo/plans/demo.md",updatedAt:1,label:"Updated"};
const entry = {commit:"a1", writer_label:"Jo",recorded_at:1000,saved_at:999,recorded_by_lens:true};
const versions = {state:"ok", entries:[entry,{...entry,commit:"a2",writer_label:"Lee"}],pending:[],has_more:false};
beforeEach(()=>{
  vi.resetAllMocks();
  resetPageHistoryForTests();
  api.history.mockResolvedValue(versions);
  api.rulings.mockResolvedValue(new Map([["D-1","Approved"]]));
  api.diff.mockResolvedValue({commit:"a1",path:"plans/demo.md",text:"@@ -1 +1 @@\n-old\n+new",added:1,removed:1,content:'<Decision id="D-1" />'});
});
afterEach(async () => {
  cleanup();
  // Radix restores focus on the next turn. Keep this jsdom realm alive for it.
  await new Promise(resolve => setTimeout(resolve, 0));
});
function open() {
  const view=render(<PageHistoryDoor {...props} />);
  fireEvent.click(screen.getByRole("button",{name:"Updated"}));
  return view;
}
it("opens Updated above the reader outside the isolated cover and restores focus", async () => {
  api.history.mockResolvedValueOnce({state:"not_enrolled",entries:[],pending:[]});
  api.inventory.mockResolvedValueOnce({state:"unavailable",reason:"This folder is inside another repository."});
  const { container } = render(<article className="lens-project-wiki-doc">
    <header className="nd-cover"><div className="nd-cover-meta"><PageHistoryDoor {...props} /></div></header>
    <section>Document text</section>
  </article>);
  const trigger = screen.getByRole("button", { name: "Updated" });
  fireEvent.click(trigger);
  await screen.findByText("This folder is inside another repository.");
  const dialog = screen.getByRole("dialog", { name: "Page history" });
  expect(dialog.closest(".nd-cover")).toBeNull();
  expect(dialog.parentElement?.parentElement).toBe(container.querySelector("article"));
  expect(dialog.contains(document.activeElement)).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Close history" }));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.enroll).not.toHaveBeenCalled();
});

it("offers an explicit baseline for the exact reviewed inventory and never enrolls on read",async()=>{
  api.history.mockResolvedValueOnce({state:"not_enrolled",entries:[],pending:[]});
  api.inventory.mockResolvedValue({state:"not_enrolled",digest:"ab",tracked_count:8,excluded_count:3});
  api.enroll.mockResolvedValue({status:"enrolled",deferred:[]});
  open();
  await screen.findByText("8 included · 3 excluded");
  expect(api.enroll).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button",{name:"Start history for this project"}));
  await screen.findByText("Jo");
  expect(api.enroll).toHaveBeenCalledWith("a","ab");
});
it("renders diff and as-of ruling, and leaves the old page source inert",async()=>{
  open();
  await screen.findByText(/D-1 then · Approved/);
  expect(api.rulings).toHaveBeenCalledWith("a",new Set(["D-1"]),999);
  expect(screen.getByText("Today’s ruling")).toBeTruthy();
  expect(screen.getByText("-old").getAttribute("data-sign")).toBe("-");
  expect(screen.getByText("+new").getAttribute("data-sign")).toBe("+");
  fireEvent.click(screen.getByRole("button",{name:"Read this version"}));
  expect(screen.getByText('<Decision id="D-1" />')).toBeTruthy();
});
it("does not show a late answer from another project with the same filename",async()=>{
  let release!:(value:unknown)=>void;
  api.history.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  api.history.mockResolvedValueOnce({state:"ok", entries:[],pending:[]});
  const view=open();
  await waitFor(()=>expect(api.history).toHaveBeenCalled());
  view.rerender(<PageHistoryDoor {...props} projectId="b"/>);
  await screen.findByText("No recorded versions.");
  release(versions);
  await waitFor(()=>expect(screen.queryByText("Jo")).toBeNull());
  expect(api.diff).not.toHaveBeenCalled();
});

it("paints the saved page history while a new commit is being checked", async () => {
  const view = open();
  await screen.findByText("Jo");
  view.unmount();
  let resolve!: (result: unknown) => void;
  api.history.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  open();
  expect(screen.getByText("Jo")).toBeTruthy();
  resolve({ ...versions, entries: [{ ...entry, writer_label: "Sam" }] });
  await screen.findByText("Sam");
  expect(screen.queryByText("Jo")).toBeNull();
});

const completeSnapshot = {truncated: false};
const previous = "# Previous plan\n\nUse **Blue**.\n\n![Image](https://example.org/image)\n";
const latest = "# Current plan\n\nUse **Green**.\n\n![Image](https://example.org/image)\n";
const commit = "a".repeat(40);
const currentHash = "b".repeat(64);
function compare(patch = {}, current = {}) {
  const restore = vi.fn(async () => {});
  api.history.mockResolvedValue({ ...versions, entries: [{ ...entry, commit }] });
  api.diff.mockResolvedValue({
    commit, path: "plans/demo.md", text: "@@ -1 +1 @@\n-parent\n+selected", added: 1, removed: 1,
    content: previous, ...completeSnapshot, ...patch,
  });
  render(<PageHistoryDoor {...props} current={{ source: latest, sha256: currentHash, restore, ...current }} />);
  fireEvent.click(screen.getByRole("button", { name: "Updated" }));
  return restore;
}

it("compares the selected revision to the saved page in a passive reader and in Markdown", async () => {
  const restore = compare();
  const old = await screen.findByRole("region", { name: "Previous" });
  const current = screen.getByRole("region", { name: "Current" });
  expect(old.querySelector("strong")?.textContent).toBe("Blue");
  expect(current.querySelector("strong")?.textContent).toBe("Green");
  expect(old.querySelector(".lens-history-change")).toBeTruthy();
  expect(old.querySelector("img")).toBeNull();
  expect(old.querySelector(".lens-history-change strong")?.textContent).toBe("Blue");
  expect(old.querySelector(".lens-history-change p span")).toBeNull();
  expect(screen.getByText("-Use **Blue**.")).toBeTruthy();
  expect(screen.getByText("+Use **Green**.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Inspect source" }));
  expect(document.querySelector(".lens-history-comparison > pre")?.textContent).toBe(latest);
  fireEvent.click(screen.getByRole("button", { name: "Show commit changes" }));
  expect(screen.getByText("-parent")).toBeTruthy();
  expect(restore).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Compare with current" }));
  fireEvent.click(screen.getByRole("button", { name: "Restore as new revision" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(restore).toHaveBeenCalledTimes(1);
  expect(restore).toHaveBeenCalledWith(previous, currentHash);
});

it.each([
  [{truncated: true}, {}],
  [{}, { sha256: "" }],
  [{}, { blocked: "Finish editing." }],
])("refuses partial changes, absent guards and active drafts", async (patch, current) => {
  const restore = compare(patch, current);
  const button = await screen.findByRole("button", { name: "Restore as new revision" });
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button);
  expect(restore).not.toHaveBeenCalled();
});

it("requires a matching historical path and version", async () => {
  compare({ path: "plans/other.md" });
  expect((await screen.findByRole("alert")).textContent).toContain("different page");
  expect(screen.queryByRole("button", { name: "Restore as new revision" })).toBeNull();
});

it("keeps the comparison open after a failed write", async () => {
  const restore = compare();
  restore.mockRejectedValueOnce(new Error("Page changed since the comparison."));
  fireEvent.click(await screen.findByRole("button", { name: "Restore as new revision" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Page changed");
  expect(screen.getByRole("heading", { name: "Current plan" })).toBeTruthy();
});

it("opens the preceding comparison when the newest commit is current and respects manual selection", async () => {
  const older = "d".repeat(40);
  api.history.mockResolvedValue({ ...versions, entries: [{ ...entry, commit }, { ...entry, commit: older, writer_label: "Lee" }] });
  api.diff.mockImplementation(async ({ commit: id }) => ({
    commit: id, path: "plans/demo.md", text: "@@ -1 +1 @@\n-from\n+to", added: 1, removed: 1,
    content: id === commit ? latest : previous, ...completeSnapshot,
  }));
  render(<PageHistoryDoor {...props} current={{ source: latest, sha256: currentHash }} />);
  fireEvent.click(screen.getByRole("button", { name: "Updated" }));
  await screen.findByRole("region", { name: "Previous" });
  expect(screen.getByText("Lee").closest("button")?.getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByRole("button", { name: "Restore as new revision" })).toBeNull();
  fireEvent.click(screen.getByText("Jo"));
  await screen.findByText("+to");
  expect(screen.getByText("Jo").closest("button")?.getAttribute("aria-pressed")).toBe("true");
});

it("offers explicit retry for pending captures and explicit finish for partial captures", async () => {
  api.history.mockResolvedValueOnce({
    state: "ok",
    entries: [entry],
    pending: [
      { action_id: "act-pend-1", seq: 2, path: "plans/demo.md", saved_at: 2000, source: "save", state: "pending", reason: "git is busy" },
      { action_id: "act-part-1", seq: 3, path: "plans/demo.md", saved_at: 3000, source: "save", state: "partial", reason: "index still holds earlier version" },
    ],
    has_more: false,
  });
  api.capturePending.mockResolvedValueOnce({ outcomes: [{ state: "recorded", commit: "b1", reason: null }] });
  api.history.mockResolvedValueOnce({
    state: "ok",
    entries: [entry],
    pending: [
      { action_id: "act-part-1", seq: 3, path: "plans/demo.md", saved_at: 3000, source: "save", state: "partial", reason: "index still holds earlier version" },
    ],
    has_more: false,
  });
  api.finishPartial.mockResolvedValueOnce({ state: "recorded", commit: "c1", reason: null });
  api.history.mockResolvedValueOnce({ state: "ok", entries: [entry], pending: [], has_more: false });

  open();
  const retryBtn = await screen.findByRole("button", { name: "Retry pending history" });
  expect(screen.getByRole("button", { name: "Finish incomplete capture" })).toBeTruthy();

  fireEvent.click(retryBtn);
  await waitFor(() => expect(api.capturePending).toHaveBeenCalledWith("a"));

  const finishBtn = await screen.findByRole("button", { name: "Finish incomplete capture" });
  fireEvent.click(finishBtn);
  await waitFor(() => expect(api.finishPartial).toHaveBeenCalledWith("a", "act-part-1"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Finish incomplete capture" })).toBeNull());
});

it("shows row and code placeholders while page versions and diffs load", async () => {
  let resolveHistory!: (value: unknown) => void;
  let resolveDiff!: (value: unknown) => void;
  api.history.mockImplementationOnce(() => new Promise((resolve) => { resolveHistory = resolve; }));
  api.diff.mockImplementationOnce(() => new Promise((resolve) => { resolveDiff = resolve; }));

  open();
  const versionsStatus = screen.getByRole("status");
  expect(versionsStatus.getAttribute("aria-busy")).toBe("true");
  expect(versionsStatus.getAttribute("data-shape")).toBe("rows");
  expect(versionsStatus.textContent).toContain("Loading versions…");

  resolveHistory(versions);
  await screen.findByText("Jo");
  const diffStatus = screen.getByRole("status");
  expect(diffStatus.getAttribute("aria-busy")).toBe("true");
  expect(diffStatus.getAttribute("data-shape")).toBe("code");
  expect(diffStatus.textContent).toContain("Loading changes…");

  resolveDiff({
    commit: "a1",
    path: "plans/demo.md",
    text: "@@ -1 +1 @@\n-before\n+after",
    added: 1,
    removed: 1,
    content: "after",
  });
  expect(await screen.findByText("+after")).toBeTruthy();
  expect(screen.queryByText("Loading changes…")).toBeNull();
});
