// @vitest-environment jsdom
// Comments on a change as a whole, through the real port and commands on the stand-in store.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { computer, lensClient } from "@/stores/threads/__tests__/lensClient";
import { ChangeDetailView } from "./ChangeDetailView";
import { ChangeDiffView } from "./ChangeDiffView";
import { resetChangeDiffBridgeForTests } from "./changeDiffBridge";
import { changeSubject } from "./changeSubject";
import { createChangesStore, type ChangeDetail } from "./changesStore";

const OID = "a".repeat(40);
const KEY = "repo-1:branch:feat/queue";
const FILE = "/work/one/src/queue.ts";

const detail = {
  kind: "branch", changeKey: KEY, repoId: "repo-1", repoLabel: "one", repoPath: "/work/one", oid: OID, shortOid: OID.slice(0, 9),
  baseOid: "0".repeat(40), headOid: OID, branchTipOid: OID, branch: "feat/queue", merged: false, historical: false, commitOids: [OID],
  subject: "Queue messages safely", body: "", title: "Queue messages safely", startedAt: 1_000, endedAt: null, filesCount: 1, additions: 2, deletions: 0,
  agents: [], makers: [], tickets: [], explained: false, explanation: null, before: null, now: null, implications: {}, steps: [], proofs: [],
  tag: "normal", tagReason: null, writtenBy: null, writtenByName: null, verdicts: [], builds: [], gate: null, gates: [], children: [],
  files: [{ path: "src/queue.ts", name: "queue.ts", directory: "src", oldPath: null, additions: 2, deletions: 0, binary: false, isTest: false }],
  filesTruncated: false,
} as unknown as ChangeDetail;

let store: ReturnType<typeof guardedStore>;
let verdicts: Record<string, unknown>[];
beforeEach(() => { store = guardedStore(); verdicts = []; });
afterEach(() => { cleanup(); resetChangeDiffBridgeForTests(); window.localStorage.clear(); });

const client = (identity: string) => lensClient(store, identity, { machine: computer({ [FILE]: "const limit = 30;\n" }) });

function show(port: ReturnType<typeof client>["port"], shown = detail) {
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") return shown;
    if (verb === "change_verdict") verdicts.push(args);
    return { ok: true };
  });
  const changes = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);
  return render(<ChangeDetailView store={changes} projectId="p1" repoId="repo-1" branch="feat/queue" commentsPort={port} commentDelivery={null} />);
}
const whole = () => screen.getByRole("region", { name: "Comments on the whole change" });
const box = () => screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on this change" });

it("takes a comment on the whole change, counts it, and lets it stop the change", async () => {
  const { port } = client("system:lens");
  show(port);
  fireEvent.click(await screen.findByRole("button", { name: "Comments" }));
  await box();
  expect(within(whole()).getByText(/^No comments yet\. Press \+ beside a code line/)).toBeTruthy();
  expect(screen.getAllByText(/No comments/)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Review it myself" }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop it" }).disabled).toBe(true);

  fireEvent.change(await box(), { target: { value: "Split this in two" } });
  fireEvent.click(within(whole()).getByRole("button", { name: /^Save/ }));
  await screen.findByRole("button", { name: "Comments, 1" });
  expect(within(whole()).getByText("Split this in two")).toBeTruthy();
  expect(store.rows("comment_threads")).toMatchObject([{ subject_kind: "element", project_id: "p1", state: "open" }]);
  expect(JSON.parse(String(store.rows("comment_threads")[0]!.subject_json))).toEqual({ kind: "element", v: 1, owner: "lens.activity", elementId: KEY,
    projectId: "p1", title: "Queue messages safely", link: "lens://project/p1/change/repo-1/branch/feat/queue" });
  // The field is there for the next one.
  expect((await box()).value).toBe("");

  const stop = screen.getByRole<HTMLButtonElement>("button", { name: "Stop it" });
  await waitFor(() => expect(stop.disabled).toBe(false));
  fireEvent.click(stop);
  await waitFor(() => expect(verdicts).toMatchObject([{ verdict: "stop", commentId: store.rows("comment_threads")[0]!.id, commentCount: 1 }]));

  fireEvent.click(within(whole()).getByRole("button", { name: "Resolve" }));
  await screen.findByRole("button", { name: "Comments" });
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop it" }).disabled).toBe(true));
}, 20_000);

it("shows by itself what is written elsewhere, with the comments on code below, and nothing of another change", async () => {
  const { port } = client("system:lens");
  const other = client("device:phone").port;
  const here = changeSubject("p1", detail)!;
  await other.appendComment((await other.openThread(changeSubject("p1", { ...detail, changeKey: "repo-1:branch:feat/other" })!)).id, "On another change");
  await other.appendComment((await other.openThread(changeSubject("p2", detail)!)).id, "In another project");
  await other.appendComment((await other.openThread({ kind: "file", path: FILE, projectId: "p1",
    placement: { startLine: 1, endLine: 1, block: "code", anchor: "const limit = 30;", revision: { commit: OID, branch: "feat/queue" } } })).id, "On the code");
  show(port);
  fireEvent.click(await screen.findByRole("button", { name: "Comments, 1" }));
  await box();
  const code = await screen.findByRole("list", { name: "Comments on this change" });
  expect(within(code).getByText(/On the code/)).toBeTruthy();
  expect(within(whole()).queryByText(/No comments/)).toBeNull();

  await act(async () => { await other.appendComment((await other.openThread(here)).id, "From another window"); });
  await screen.findByRole("button", { name: "Comments, 2" });
  expect(await within(whole()).findByText("From another window")).toBeTruthy();
  expect(whole().compareDocumentPosition(screen.getByRole("list", { name: "Comments on this change" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText("On another change")).toBeNull();
  expect(screen.queryByText("In another project")).toBeNull();

  // From one thread on the code there is a way back to the field.
  fireEvent.click(within(screen.getByRole("list", { name: "Comments on this change" })).getByRole("button"));
  fireEvent.click(await screen.findByRole("button", { name: "All comments (2)" }));
  await box();
}, 20_000);

it("lets an answer stop the change that a person gives in a discussion an agent began, also after the agent wrote again", async () => {
  const { port } = client("system:lens");
  const other = client("device:phone").port;
  const { id } = await other.openThread(changeSubject("p1", detail)!);
  const reviewer = { author: { type: "agent" as const, id: "a_reviewer", label: "Reviewer" }, source: "local_script" as const, kind: "reply" as const };
  store.storeEntry(id, { ...reviewer, body: "This looks large" });
  store.storeEntry(id, { ...reviewer, body: "Twice what it was" });
  show(port);
  await screen.findByRole("button", { name: "Comments, 1" });
  fireEvent.click(screen.getByRole("button", { name: "Review it myself" }));
  const stop = () => screen.getByRole<HTMLButtonElement>("button", { name: "Stop it" }).disabled;
  expect(stop()).toBe(true);
  await act(async () => { await other.appendComment(id, "Then split it"); });
  await waitFor(() => expect(stop()).toBe(false));
  act(() => { store.storeEntry(id, { ...reviewer, body: "On it" }); });
  fireEvent.click(screen.getByRole("button", { name: "Comments, 1" }));
  expect(await within(whole()).findByText("On it")).toBeTruthy();
  // The number and the button are read apart from the panel, a moment later.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  expect(stop()).toBe(false);
}, 20_000);

it.each([50, 460])("finds the person's comment before %i answers when the change is opened", async (answers) => {
  const other = client("device:phone").port;
  const { id } = await other.openThread(changeSubject("p1", detail)!);
  await other.appendComment(id, "Split this in two");
  for (let number = 0; number < answers; number++) {
    store.storeEntry(id, { author: { type: "agent", id: "a_builder", label: "Builder" }, source: "local_script", kind: "reply", body: "Step " + number });
  }
  show(client("system:lens").port);
  fireEvent.click(await screen.findByRole("button", { name: "Review it myself" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop it" }).disabled).toBe(false), { timeout: 10_000 });
}, 30_000);

it("ends when the same older page is named again", async () => {
  const { port } = client("system:lens");
  const { id } = await port.openThread(changeSubject("p1", detail)!);
  for (const body of ["One", "Two"]) {
    store.storeEntry(id, { author: { type: "agent", id: "a_builder", label: "Builder" }, source: "local_script", kind: "reply", body });
  }
  const listEntries = vi.fn<typeof port.listEntries>(async (threadId) => ({ threadId, entries: [], olderEntries: 7 }));
  show({ ...port, listEntries });
  fireEvent.click(await screen.findByRole("button", { name: "Review it myself" }));
  await waitFor(() => expect(listEntries).toHaveBeenCalledTimes(2));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  expect(listEntries).toHaveBeenCalledTimes(2);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop it" }).disabled).toBe(true);
}, 20_000);

it("takes a comment also where no file changed", async () => {
  const { port } = client("system:lens");
  show(port, { ...detail, files: [], repoPath: null } as unknown as ChangeDetail);
  fireEvent.click(await screen.findByRole("button", { name: "Comments" }));
  fireEvent.change(await box(), { target: { value: "Why is this empty?" } });
  fireEvent.click(within(whole()).getByRole("button", { name: /^Save/ }));
  await screen.findByRole("button", { name: "Comments, 1" });
}, 20_000);

it("names a change by its key, a title on one line and a link", () => {
  const named = (changeKey: string, title = "One") => changeSubject("p1", { changeKey, title });
  expect(named("r:merge:" + OID, " Two\n lines ")).toMatchObject({ elementId: "r:merge:" + OID, title: "Two lines", link: `lens://project/p1/change/r/merge/${OID}` });
  expect(named("r:branch:feat/a#b")!.link).toBe("lens://project/p1/change/r/branch/feat/a%23b");
  expect(named("r:branch:x", "é".repeat(300))!.title).toHaveLength(200);
  expect(named("r:branch:x", " ")!.title).toBe("Change");
  expect([named("nothing"), changeSubject("p1", null)]).toEqual([null, null]);
});

const onlyOnBranch = {
  changeKey: KEY, truncated: false,
  files: [{ path: "src/queue.ts", name: "queue.ts", directory: "src", binary: false, isTest: false, movedLines: 0, truncated: false,
    hunks: [{ oldStart: 1, newStart: 1, truncated: false, lines: [
      { kind: "context", oldLine: 1, newLine: 1, text: "const limit = 30;" },
      { kind: "del", oldLine: 2, newLine: null, text: "let open = 0;" },
      { kind: "add", oldLine: null, newLine: 2, text: "let waiting = 0;" },
      { kind: "add", oldLine: null, newLine: 3, text: "let sent = 0;" },
      { kind: "context", oldLine: 3, newLine: 4, text: "export {};" },
    ] }] }],
};

it.each(["Unified", "Split"])("marks lines from the + or the number in either direction and saves the comment, though the file is only on the branch (%s)", async (layout) => {
  const { port } = lensClient(store, "system:lens", { machine: computer({}) });
  const invoke = vi.fn(async (verb: string) => verb === "change_detail" ? detail : verb === "change_diff" ? onlyOnBranch : { ok: true });
  const changes = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);
  render(<ChangeDiffView store={changes} projectId="p1" repoId="repo-1" branch="feat/queue" filePath="src/queue.ts" standalone commentsPort={port} commentDelivery={null} />);
  fireEvent.click(await screen.findByRole("button", { name: layout }));
  const row = (line: number) => document.querySelector<HTMLElement>(`[data-line-number="${line}"]`)!;
  const marked = () => [...document.querySelectorAll<HTMLElement>(".chg-ln.is-sel")].map((el) => Number(el.dataset.lineNumber));
  const drag = (from: Element, to: number) => {
    fireEvent.pointerDown(from, { button: 0, pointerId: 1 });
    fireEvent.pointerMove(row(to), { pointerId: 1 });
  };
  await waitFor(() => expect(row(4)).toBeTruthy());

  // A drag that is given up marks nothing and opens nothing.
  drag(row(2).querySelector("i")!, 4);
  expect(marked()).toEqual([2, 3, 4]);
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.pointerUp(window, { pointerId: 1 });
  expect(marked()).toEqual([]);
  expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();

  drag(screen.getByRole("button", { name: "Comment on line 3 of queue.ts" }), 2);
  fireEvent.pointerUp(row(2), { pointerId: 1 });
  expect(marked()).toEqual([2, 3]);
  await screen.findByText("lines 2 to 3");

  fireEvent.change(await screen.findByRole("textbox", { name: /comment/i }), { target: { value: "Why two counters?" } });
  fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
  await waitFor(() => expect(store.rows("comment_threads")).toHaveLength(1));
  expect(JSON.parse(String(store.rows("comment_threads")[0]!.subject_json))).toMatchObject({ kind: "file", startLine: 2, endLine: 3, revision: { commit: OID, branch: "feat/queue" } });
  expect(store.rows("file_identities")).toMatchObject([{ path: FILE }]);
  expect(await screen.findByText("Why two counters?")).toBeTruthy();
}, 20_000);
