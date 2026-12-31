// @vitest-environment jsdom
// File discussions over the store kept in Nexus: the real reader hook, page
// hook, panel, port and commands on the stand-in store and a stand-in computer.
import { localFileLocation } from "@/files/localLocation";
import { mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { CommentsPortError, directAgentRecipient, type CommentFilePlacement } from "@/ports/comments/CommentsPort";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { fileReview } from "@/runtime/implementations/fileReview";
import { installLensRuntime, lensRuntimeVisitFor } from "@/runtime/LensRuntimeProvider";
import type { LensRuntimeContract } from "@/runtime";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { useFileReaderComments } from "@/ui/features/explorer/useFileReaderComments";
import { usePageComments } from "@/ui/extensions/project-wiki/pageComments/usePageComments";
import { LensStoreError } from "@/threads/storage/transport";
import { computer, lensClient } from "./__tests__/lensClient";
import { guardedStore, refusal } from "./__tests__/guardedStore";

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => ({ state: { regions: { main: { activeSurfaceId: null } }, surfaces: {} } }),
}));
vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => ({ sessionId: null, activeSessionMeta: null, toolCalls: [] }),
}));

const PLAN = "/work/one/plan.md";
const NOTES = "/work/one/notes.md";
const TEXT = "# Plan\n\nBoats leave at nine.\n\nBring a coat.\n";
let store: ReturnType<typeof guardedStore>;
let machine: ReturnType<typeof computer>;
const client = (identity: string, visit?: () => number | null) => lensClient(store, identity, { visit, machine });
const placement: CommentFilePlacement = { startLine: 3, endLine: 3, block: "paragraph", anchor: "Boats leave at nine." };
const file = (path = PLAN) => ({ kind: "file", path, placement }) as const;
const atCommit = (subject: ReturnType<typeof file>) =>
  ({ ...subject, placement: { ...placement, revision: { commit: "a".repeat(40), branch: "feat/queue" } } }) as typeof subject;
const identities = () => store.rows("file_identities");
const bodies = async (lens: ReturnType<typeof client>, path = PLAN) =>
  (await lens.port.listThreads(file(path))).threads.flatMap(page => page.entries.map(entry => entry.body));

async function comment(lens: ReturnType<typeof client>, body: string, path = PLAN) {
  const { file: seen } = await lens.port.listThreads(file(path));
  const thread = await lens.port.openThread({ ...file(path), seen });
  await lens.port.appendComment(thread.id, body);
  return thread;
}

beforeEach(() => {
  store = guardedStore();
  machine = computer({ [PLAN]: TEXT, [NOTES]: TEXT, "/tmp/loose.md": TEXT });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.localStorage.clear();
});
afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  vi.restoreAllMocks();
});

describe("file ownership by ID", () => {
  const assigned = { kind: "agent" as const, id: "Kit", label: "Kit",
    recipient: { projectId: "p1", kind: "nexus-agent", source: "http://gateway", targetId: "agent-1" } };
  const direct = { kind: "agent" as const, id: "Kit", label: "Kit", recipient: null,
    direct: { providerId: "lens.nexus", gatewayUrl: "https://gateway", agentId: "agent-1", node: "peer" } };

  it("creates the identity and owner together before a discussion and follows a rename on another client", async () => {
    const desk = client("system:lens");
    const phone = client("device:phone");
    expect(await desk.port.getFileOwner!(PLAN)).toMatchObject({ owner: null, explicitlyCleared: false });
    expect(identities()).toEqual([]);
    expect(await desk.port.setFileOwner!(PLAN, assigned)).toMatchObject({ owner: assigned, projectId: "p1" });
    expect(store.calls.filter(c => c.method === "batch")).toHaveLength(1);
    const id = identities()[0].file_id;
    expect(store.rows("file_owners")).toMatchObject([{ file_id: id, project_id: "p1" }]);
    machine.remove(NOTES);
    await desk.rename(PLAN, "notes.md");
    machine.write(PLAN, "Replacement");
    expect(await phone.port.getFileOwner!(NOTES)).toMatchObject({ owner: assigned, source: "record" });
    expect(await phone.port.getFileOwner!(PLAN)).toMatchObject({ owner: null });
    await comment(desk, "Check", NOTES);
    expect(identities().map(row => row.file_id)).toEqual([id]);
  });

  it("round-trips direct recipients and clears their address when a human takes over", async () => {
    const { port } = client("system:lens");
    const path = "/tmp/loose.md";
    await port.setFileOwner!(path, direct);
    expect((await port.getFileOwner!(path)).owner).toEqual(direct);
    const human = { kind: "human" as const, id: "operator", label: "Operator", recipient: null };
    await port.setFileOwner!(path, human);
    expect((await port.getFileOwner!(path)).owner).toEqual(human);
    expect(store.rows("file_owners")).toMatchObject([{ recipient_kind: null, recipient_source: null, recipient_target_id: null }]);
  });

  it("defaults to a page author only until explicitly cleared", async () => {
    const path = "/home/lens/projects/p1/pages/plan.md";
    machine.write(path, "---\nmeta:\n  author: other\nauthor: '@Kit'\n---\nPlan");
    const { port } = client("system:lens");
    expect(await port.getFileOwner!(path)).toMatchObject({ source: "page_author", owner: { id: "Kit" } });
    await port.setFileOwner!(path, null);
    expect(await client("device:phone").port.getFileOwner!(path)).toMatchObject({ source: "none", owner: null, explicitlyCleared: true });
    expect(store.rows("file_owners")).toMatchObject([{ owner_kind: "none" }]);
  });

  it("takes the owner of a mock-up from the note in its folder, until somebody sets or clears one", async () => {
    const path = "/work/one/pier/harbour.html";
    const note = "/work/one/pier/.mockup-owner";
    machine.write(path, "<h1>Pier</h1>");
    const { port } = client("system:lens");
    for (const [text, id] of [["", undefined], ["x".repeat(5000), undefined], ["\n \"@Kit\" \n@Other", "Kit"], ["operator", "operator"]] as const) {
      machine.write(note, text);
      expect(await port.getFileOwner!(path)).toMatchObject(id ? { source: "mockup_owner", owner: { id } } : { source: "none", owner: null });
    }
    machine.remove(note);
    machine.links.set(note, "/tmp/loose.md");
    machine.write("/tmp/loose.md", "@Stranger");
    expect(await port.getFileOwner!(path)).toMatchObject({ owner: null });
    machine.links.delete(note);
    machine.write(note, "@Kit");
    await port.setFileOwner!(path, null);
    expect(await port.getFileOwner!(path)).toMatchObject({ source: "none", owner: null, explicitlyCleared: true });
  });

  it("names the owners that were set in a list of pages, and leaves the others as they came", async () => {
    const page = (name: string) => ({ path: "/home/lens/projects/p1/pages/" + name, project_id: "p1", page_owner: "Author",
      page_owner_source: "page_author", contributors: ["Author"] });
    const pages = ["set.md", "cleared.md", "as-is.md"].map(page);
    for (const { path } of pages) machine.write(path, "Plan");
    const desk = client("system:lens");
    await desk.port.setFileOwner!(pages[0].path, assigned);
    await desk.port.setFileOwner!(pages[1].path, null);
    expect(await desk.owned(pages)).toEqual([
      { ...pages[0], page_owner: "Kit", page_owner_source: "record", contributors: ["Author", "Kit"] },
      { ...pages[1], page_owner: null, page_owner_source: "none" }, pages[2]]);
  });

  it("rejects invalid endpoints, foreign projects and direct owners inside a project before writing", async () => {
    const { port } = client("system:lens");
    await expect(port.setFileOwner!(PLAN, direct)).rejects.toThrow();
    await expect(port.setFileOwner!(PLAN, { ...assigned, recipient: { ...assigned.recipient, projectId: "p2" } })).rejects.toThrow();
    for (const gatewayUrl of ["https://name:password@host", "file:///home", "https://host?q=1"]) {
      await expect(port.setFileOwner!("/tmp/loose.md", { ...direct, direct: { ...direct.direct, gatewayUrl } })).rejects.toThrow();
    }
    expect(identities()).toEqual([]);
  });

  it("refuses an owner read split across daemon boots", async () => {
    const { port } = client("system:lens");
    await port.setFileOwner!(PLAN, assigned);
    store.next("read", {});
    store.next("read", { before: () => store.restart() });
    await expect(port.getFileOwner!(PLAN)).rejects.toThrow();
  });

  it("refuses a changed visit before committing", async () => {
    let visit = 1;
    const { port } = client("system:lens", () => visit);
    store.next("read", { after: () => visit++ });
    await expect(port.setFileOwner!(PLAN, assigned)).rejects.toThrow();
    expect(identities()).toEqual([]);
  });

  it("does not put a stale owner change on a renamed file", async () => {
    const desk = client("system:lens");
    await desk.port.setFileOwner!(PLAN, assigned);
    machine.remove(NOTES);
    store.next("batch", { before: () => desk.rename(PLAN, "notes.md") });
    await expect(desk.port.setFileOwner!(PLAN, null)).rejects.toThrow();
    expect((await desk.port.getFileOwner!(NOTES)).owner).toEqual(assigned);
  });
});

describe("the comments port on a file", () => {
  it("lists, observes and logs nothing before the first comment, and writes nothing", async () => {
    const { port } = client("system:lens");
    expect(await port.listThreads(file())).toMatchObject({ threads: [], file: { projectId: "p1", fileId: null, earlier: null } });
    expect(await port.observeFile(PLAN)).toMatchObject({ tracked: false, changed: false, projectId: "p1" });
    expect(await port.listFileChanges(PLAN)).toMatchObject({ changes: [], olderChanges: null });
    expect(store.calls.filter(call => call.method === "batch")).toEqual([]);
  });

  it("opens, answers, closes, reopens and logs a change under one ID that is not the path", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const thread = await comment(desk, "Which pier?");
    const [row] = identities();
    expect(row).toMatchObject({ project_id: "p1", path: PLAN });
    expect(store.rows("comment_threads")).toMatchObject([{ subject_kind: "file", subject_key: row.file_id, project_id: "p1" }]);
    expect(JSON.stringify(store.rows("comment_threads"))).not.toContain(PLAN);

    expect(await bodies(phone)).toEqual(["Which pier?"]);
    await phone.port.appendComment(thread.id, "The north one.");
    expect((await phone.port.closeThread(thread.id)).state).toBe("closed");
    expect((await desk.port.reopenThread(thread.id)).state).toBe("open");
    expect(await bodies(desk)).toEqual(["Which pier?", "The north one."]);

    machine.write(PLAN, "New first line\n" + TEXT);
    expect(await desk.port.observeFile(PLAN)).toMatchObject({ changed: true });
    const [page] = (await phone.port.listThreads(file())).threads;
    expect(page.thread.location).toMatchObject({ startLine: 4, state: "placed", placedStartLine: 3 });
    expect((await phone.port.listFileChanges(PLAN)).changes).toHaveLength(1);
  });

  it("shows the first comment as soon as it is quiet where it was written, and in another client", async () => {
    vi.useFakeTimers();
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const [here, there] = [vi.fn(), vi.fn()];
    const stops = [desk.port.subscribe(here, file()), phone.port.subscribe(there, file())];
    await vi.advanceTimersByTimeAsync(0);
    const opening = desk.port.openThread(file());
    await vi.advanceTimersByTimeAsync(0);
    await opening;
    await vi.advanceTimersByTimeAsync(200);
    expect(here).toHaveBeenCalled();
    expect(there).toHaveBeenCalled();
    there.mockClear();
    // From here on it follows the ID.
    await desk.port.appendComment((await opening).id, "Which pier?");
    await vi.advanceTimersByTimeAsync(200);
    expect(there).toHaveBeenCalled();
    stops.forEach(stop => stop());
  });

  it("shows comments from before the file was in a project, and the next one brings them in", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    machine.folder("p1", null);
    const first = await comment(desk, "Before");
    const watched = vi.fn();
    const stop = phone.port.subscribe(watched, file());
    machine.folder("p1", "/work/one");
    expect(await bodies(desk)).toEqual(["Before"]);
    expect(identities()).toMatchObject([{ project_id: null }]);
    await desk.port.appendComment(first.id, "Still before");
    await comment(desk, "After");
    expect(identities()).toMatchObject([{ project_id: "p1" }]);
    expect(store.rows("comment_threads").map(row => row.project_id)).toEqual(["p1", "p1"]);
    // A client that found the file before that goes on with it.
    await phone.port.listThreads(file());
    await phone.port.appendComment(first.id, "From the phone");
    expect((await bodies(phone)).sort()).toEqual(["After", "Before", "From the phone", "Still before"]);
    stop();
  });

  it("keeps the comments with a file that Lens renames, and confirms nothing that did not happen", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const thread = await comment(desk, "Which pier?");
    expect(await desk.rename(PLAN, "notes.md")).toMatchObject({ status: "exists" });
    expect(identities()).toMatchObject([{ path: PLAN }]);
    machine.remove(NOTES);
    expect(await desk.rename(PLAN, "notes.md")).toEqual({ status: "renamed", path: NOTES, message: null });
    expect(identities()).toMatchObject([{ path: NOTES }]);
    expect(await bodies(phone, NOTES)).toEqual(["Which pier?"]);
    expect(await bodies(phone, PLAN)).toEqual([]);
    await phone.port.appendComment(thread.id, "The north one.");
    expect(await bodies(desk, NOTES)).toEqual(["Which pier?", "The north one."]);
  });

  it("shares one ID between a file and a link to it, and moves nothing when the link is renamed", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    machine.links.set("/work/two/link.md", PLAN);
    const shown = vi.fn();
    const stop = desk.port.subscribe(shown, file());
    await waitFor(() => expect(store.calls.length).toBeGreaterThan(0));
    await comment(desk, "Through the link", "/work/two/link.md");
    await waitFor(() => expect(shown).toHaveBeenCalled());
    stop();
    expect(await bodies(phone)).toEqual(["Through the link"]);
    expect(identities()).toMatchObject([{ project_id: "p1", path: PLAN }]);
    const [page] = (await phone.port.listThreads(file("/work/two/link.md"))).threads;
    expect(page.thread.location?.path).toBe("/work/two/link.md");
    await desk.rename("/work/two/link.md", "other.md");
    expect(await bodies(phone, "/work/two/other.md")).toEqual(["Through the link"]);
    expect(identities()).toMatchObject([{ path: PLAN }]);
  });

  it("puts a renamed file in the place of one that is gone without mixing their comments", async () => {
    const desk = client("system:lens");
    await comment(desk, "About the plan");
    await comment(desk, "About the notes", NOTES);
    machine.remove(NOTES);
    await desk.rename(PLAN, "notes.md");
    expect(await bodies(desk, NOTES)).toEqual(["About the plan"]);
    expect(identities().map(row => row.path).sort()).toEqual([NOTES, null].sort());
  });

  it("brings an unscoped file into its project when the rename is what is confirmed", async () => {
    const desk = client("system:lens");
    machine.folder("p1", null);
    await comment(desk, "Before");
    machine.folder("p1", "/work/one");
    machine.remove(NOTES);
    await desk.rename(PLAN, "notes.md");
    expect(await bodies(desk, NOTES)).toEqual(["Before"]);
    expect(identities()).toMatchObject([{ project_id: "p1", path: NOTES }]);
  });

  it("renames the file without Nexus and says that the comments stayed", async () => {
    const desk = client("system:lens");
    await comment(desk, "Which pier?");
    machine.remove(NOTES);
    for (let i = 0; i < 3; i++) store.next("batch", { before: () => { throw refusal("internal_error", "away"); } });
    expect(await desk.rename(PLAN, "notes.md")).toMatchObject({ status: "renamed", path: NOTES, comments_stayed: true });
  });

  it("says that a rename leaves no comments behind, and does not guess about versions it cannot read", async () => {
    const { records } = client("system:lens");
    expect(await records(async () => ({ comments: 3, earlier_versions: true }))(PLAN)).toEqual({ comments: 0, earlier_versions: true });
    expect(await records(async () => { throw new Error("away"); })(PLAN)).toEqual({ comments: 0, earlier_versions: null });
  });

  it("takes a rename as confirmed when only the answer to it was lost", async () => {
    const desk = client("system:lens");
    await comment(desk, "Which pier?");
    machine.remove(NOTES);
    store.next("batch", { after: () => { throw new Error("connection lost"); } });
    expect(await desk.rename(PLAN, "notes.md")).not.toHaveProperty("comments_stayed");
    expect(await bodies(desk, NOTES)).toEqual(["Which pier?"]);
  });

  it("takes a comment on a file that is only on a branch checked out elsewhere, when it names the commit", async () => {
    const { port } = client("system:lens");
    const path = "/work/one/only-on-the-branch.ts";
    const at = { kind: "file", path, placement: { startLine: 1, endLine: 1, block: "code", anchor: "const limit = 30;",
      revision: { commit: "a".repeat(40), branch: "feat/queue" } } } as const;
    const { file: seen } = await port.listThreads(at);
    const thread = await port.openThread({ ...at, seen });
    await port.appendComment(thread.id, "Why thirty?");
    expect((await port.listThreads(at)).threads.flatMap(page => page.entries.map(entry => entry.body))).toEqual(["Why thirty?"]);
    // Without a commit there is nothing it could be about.
    await expect(port.openThread(file(path + "x"))).rejects.toMatchObject({ code: "file_moved" });
  });

  it("refuses a new comment when another file is at the place, or none", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    await comment(desk, "About the plan");
    const { file: seen } = await phone.port.listThreads(file());
    machine.remove(NOTES);
    await desk.rename(PLAN, "notes.md");
    await expect(phone.port.openThread({ ...file(), seen })).rejects.toMatchObject({ code: "file_moved" });
    const { file: now } = await phone.port.listThreads(file());
    await expect(phone.port.openThread({ ...file(), seen: now })).rejects.toMatchObject({ code: "file_moved" });
    machine.write(PLAN, TEXT);
    await expect(phone.port.openThread({ ...file(), seen })).rejects.toMatchObject({ code: "file_moved" });
    expect(store.rows("comment_threads")).toHaveLength(1);
    await phone.port.openThread({ ...file(), seen: now });
    expect(await bodies(desk, NOTES)).toEqual(["About the plan"]);
  });

  it.each([
    ["had an ID", true, true], ["had none, and the new one has one", false, true], ["had none, and neither has the new one", false, false],
  ])("writes nothing when the file is renamed and replaced during the write: the old one %s", async (_name, known, replacementKnown) => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const [spare, away] = ["/work/one/spare.md", "/work/one/away.md"];
    machine.write(spare, TEXT);
    if (known) await comment(desk, "About the plan");
    if (replacementKnown) await comment(desk, "About the spare", spare);
    const before = store.rows("comment_threads").length;
    const { file: seen } = await phone.port.listThreads(file());
    // Without an ID only the Lens that renamed the file knows of it.
    const lens = known ? desk : phone;
    const replace = async () => {
      await lens.rename(PLAN, "away.md");
      await lens.rename(spare, "plan.md");
    };
    if (known || replacementKnown) store.next("batch", { before: replace });
    // It is replaced once its text was read.
    else vi.spyOn(machine.host, "read").mockImplementationOnce(async () => { await replace(); return new TextEncoder().encode(TEXT); });
    await expect(phone.port.openThread({ ...file(), seen })).rejects.toMatchObject({ code: "file_moved" });
    expect(store.rows("comment_threads")).toHaveLength(before);
    expect(await bodies(desk)).toEqual(replacementKnown ? ["About the spare"] : []);
    expect(await bodies(desk, away)).toEqual(known ? ["About the plan"] : []);
  });

  const part = { kind: "file_range", projectId: "p1", path: "plan.md", range: { startLine: 3, endLine: 3 }, quote: "Boats leave at nine." } as const;

  type Desk = ReturnType<typeof client>;
  const byLink = { ...file("/work/two/link.md") };
  const linked = () => machine.links.set("/work/two/link.md", PLAN);

  describe.each([["without an ID", false], ["with an ID", true]])("after its list was read, on a file %s", (_which, known) => {
    it.each([
      ["written in place", (body: string) => machine.write(PLAN, body)],
      ["saved by a new file in its place", (body: string) => machine.replace(PLAN, body)],
    ])("takes a new discussion when it was %s, on a part only where the words still stand", async (_how, save) => {
      const desk = client("system:lens");
      if (known) await comment(desk, "First");
      for (const subject of [file(), part]) {
        for (const body of [TEXT, TEXT + "More.\n"]) {
          const { file: seen } = await desk.port.listThreads(subject);
          save(body);
          await desk.port.openThread({ ...subject, seen });
        }
      }
      const { file: seen } = await desk.port.listThreads(part);
      save(TEXT.replace("nine", "ten"));
      await expect(desk.port.openThread({ ...part, seen })).rejects.toMatchObject({ code: "selection_changed" });
      expect(identities()).toHaveLength(1);
      expect(store.rows("comment_threads")).toHaveLength(known ? 5 : 4);
    });

    it.each<[string, ReturnType<typeof file> | typeof part, () => unknown, (desk: Desk) => unknown]>([
      ["the link points elsewhere", byLink, linked, () => machine.links.set("/work/two/link.md", NOTES)],
      ["the link points elsewhere, for lines of a commit", atCommit(byLink), linked, () => machine.links.set("/work/two/link.md", NOTES)],
      ["the file came into another project, for lines of a commit", atCommit(file()), () => {}, () => { machine.folder("p1", null); machine.folder("p2", "/work/one"); }],
      ["the place became a link", file(), () => {}, () => machine.links.set(PLAN, NOTES)],
      ["the place became a link, for a part of it", part, () => {}, () => machine.links.set(PLAN, NOTES)],
      ["the file left its project", file(), () => {}, () => machine.folder("p1", null)],
      ["the file came into another project", file(), () => {}, () => { machine.folder("p1", null); machine.folder("p2", "/work/one"); }],
      ["the file is gone", file(), () => {}, () => machine.remove(PLAN)],
      ["the file is gone, for a part of it", part, () => {}, () => machine.remove(PLAN)],
      ["Lens renamed it and another file took the place", file(), () => {}, async (desk: Desk) => {
        await desk.rename(PLAN, "away.md");
        await desk.rename(NOTES, "plan.md");
      }],
    ])("writes nothing when %s", async (_what, subject, before, meanwhile) => {
      const desk = client("system:lens");
      if (known) await comment(desk, "First");
      const threads = store.rows("comment_threads").length;
      before();
      const { file: seen } = await desk.port.listThreads(subject);
      expect(seen).toMatchObject({ fileId: known ? expect.any(String) : null, target: PLAN });
      await meanwhile(desk);
      await expect(desk.port.openThread({ ...subject, seen })).rejects.toMatchObject({ code: expect.stringMatching(/^(file_moved|not_found)$/) });
      expect(store.rows("comment_threads")).toHaveLength(threads);
      expect(identities()).toHaveLength(known ? 1 : 0);
    });
  });

  it.each([[file()], [part]])("keeps an old list for the file it showed, also when the place was listed again or the visit changed: $kind", async subject => {
    let visit = 1;
    const desk = client("system:lens", () => visit);
    const { file: seen } = await desk.port.listThreads(subject);
    await desk.rename(PLAN, "away.md");
    await desk.rename(NOTES, "plan.md");
    // Another panel looks at the place now.
    const { file: now } = await desk.port.listThreads(subject);
    await expect(desk.port.openThread({ ...subject, seen })).rejects.toMatchObject({ code: "file_moved" });
    visit = 2;
    await desk.port.listThreads(subject);
    await expect(desk.port.openThread({ ...subject, seen })).rejects.toMatchObject({ code: "file_moved" });
    expect(store.rows("comment_threads")).toEqual([]);
    await desk.port.openThread({ ...subject, seen: now });
    expect(store.rows("comment_threads")).toHaveLength(1);
  });

  it.each([
    ["another file", NOTES], ["the place that the file had", PLAN],
  ])("does not follow a renamed file through a link to %s that took its new place", async (_what, target) => {
    const desk = client("system:lens");
    await comment(desk, "About the plan");
    const { rename } = machine;
    const late = lensClient(store, "system:lens", { machine: { ...machine, rename: (path: string, next: string) => {
      const answer = rename(path, next);
      machine.remove(next);
      if (target === PLAN) machine.write(PLAN, TEXT);
      machine.links.set(next, target);
      return answer;
    } } });
    expect(await late.rename(PLAN, "moved.md")).toMatchObject({ status: "renamed", comments_stayed: true });
    expect(identities()).toMatchObject([{ path: PLAN }]);
  });

  it.each([["at the first attempt", false], ["at a second attempt", true]])(
    "never gives a renamed file's comments to another file, whenever a link takes the new place: %s", async (_when, again) => {
      const moved = "/work/one/moved.md";
      const run = async (round: number) => {
        store = guardedStore();
        machine = computer({ [PLAN]: TEXT, [NOTES]: TEXT });
        const desk = client("system:lens");
        await comment(desk, "About the plan");
        await comment(desk, "About the notes", NOTES);
        const before = identities().map(row => [row.file_id, row.path]);
        const { realpath: real } = machine.host;
        let count = 0;
        machine.host.realpath = async path => {
          if (path === moved && ++count === round) {
            machine.remove(path);
            machine.links.set(path, NOTES);
          }
          return real(path);
        };
        if (again) losing(() => undefined);
        const answer = await desk.rename(PLAN, "moved.md");
        return { count, answer, before, after: identities().map(row => [row.file_id, row.path]) };
      };
      const { count } = await run(0);
      expect(count).toBeGreaterThanOrEqual(again ? 4 : 3);
      for (let round = 1; round <= count; round++) {
        const { answer, before, after } = await run(round);
        expect([round, answer.comments_stayed, after]).toEqual([round, true, before]);
      }
    });

  it("refuses a part that is named by its file's ID once a link stands at that place", async () => {
    const desk = client("system:lens");
    await comment(desk, "First");
    const byId = { ...part, fileId: String(identities()[0].file_id) };
    const { file: seen } = await desk.port.listThreads(byId);
    expect(seen).toMatchObject({ fileId: byId.fileId, target: PLAN });
    machine.links.set(PLAN, NOTES);
    await expect(desk.port.openThread({ ...byId, seen })).rejects.toMatchObject({ code: "file_moved" });
    expect(store.rows("comment_threads")).toHaveLength(1);
  });

  it("writes nothing on a loose file that came into a project", async () => {
    const desk = client("system:lens");
    machine.folder("p1", null);
    const { file: seen } = await desk.port.listThreads(file());
    machine.folder("p1", "/work/one");
    await expect(desk.port.openThread({ ...file(), seen })).rejects.toMatchObject({ code: "file_moved" });
    expect(identities()).toEqual([]);
  });

  it.each([[file()], [part]])("starts over when the file is saved between the last look and the write, three times at most: $kind", async subject => {
    const desk = client("system:lens");
    const { stat } = machine.host;
    let saves = 1;
    machine.host.stat = async path => {
      const found = await stat(path);
      if (saves > 0) { saves--; machine.replace(PLAN, TEXT); }
      return found;
    };
    await desk.port.openThread(subject);
    expect(store.rows("comment_threads")).toHaveLength(1);
    saves = Infinity;
    await expect(desk.port.openThread(subject)).rejects.toMatchObject({ code: "failed" });
    expect(store.rows("comment_threads")).toHaveLength(1);
  });

  it.each([
    ["a new discussion", (desk: ReturnType<typeof client>) => desk.port.openThread(file()), 0],
    ["a rename", (desk: ReturnType<typeof client>) => desk.rename(PLAN, "moved.md"), 1],
  ])("sends nothing for %s once the visit ended at the last look at the disk", async (_what, write, known) => {
    const looks = async (end: number) => {
      store = guardedStore();
      machine = computer({ [PLAN]: TEXT });
      let visit = 1;
      const desk = client("system:lens", () => visit);
      if (known) await comment(desk, "First");
      const writes = store.calls.filter(call => call.method === "batch").length;
      let count = 0;
      for (const kind of ["stat", "realpath"] as const) {
        const look = machine.host[kind] as (path: string) => Promise<never>;
        machine.host[kind] = (async (path: string) => {
          const found = await look(path);
          if (++count === end) visit = 2;
          return found;
        }) as never;
      }
      await Promise.resolve(write(desk)).catch(() => undefined);
      return { count, sent: store.calls.filter(call => call.method === "batch").length - writes, ended: visit === 2 };
    };
    const { count, sent } = await looks(0);
    expect(sent).toBe(1);
    for (let end = 1; end <= count; end++) {
      const answer = await looks(end);
      if (answer.ended) expect([end, answer.sent]).toEqual([end, 0]);
    }
  });

  it("keeps the comments with a file that got its first one while it was renamed", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    machine.remove(NOTES);
    const { rename } = machine;
    // The rename itself takes a moment.
    const slow = lensClient(store, "system:lens", { machine: { ...machine, rename: ((path: string, next: string) =>
      comment(phone, "Just in time").then(() => rename(path, next))) as never } });
    expect(await slow.rename(PLAN, "notes.md")).not.toHaveProperty("comments_stayed");
    expect(await bodies(desk, NOTES)).toEqual(["Just in time"]);
  });

  it("keeps the comments with a renamed file that is saved before a second attempt, not with another file at its place", async () => {
    const desk = client("system:lens");
    await comment(desk, "About the plan");
    losing(() => machine.replace("/work/one/away.md", TEXT + "More."));
    expect(await desk.rename(PLAN, "away.md")).not.toHaveProperty("comments_stayed");
    expect(await bodies(desk, "/work/one/away.md")).toEqual(["About the plan"]);
    await comment(desk, "About the notes", NOTES);
    losing(async () => {
      machine.remove("/work/one/then.md");
      await client("device:phone").rename(NOTES, "then.md");
    });
    expect(await desk.rename("/work/one/away.md", "then.md")).toMatchObject({ status: "renamed", comments_stayed: true });
    expect(await bodies(desk, "/work/one/then.md")).toEqual(["About the notes"]);
  });

  const losing = (run: () => unknown) => store.next("batch", { before: async () => {
    await run();
    throw refusal("stale_revision", "lost race");
  } });

  it("never moves a comment on a part of a file to the file that took its place, on a second attempt", async () => {
    const desk = client("system:lens");
    await comment(desk, "About the plan");
    await comment(desk, "About the notes", NOTES);
    const part = { kind: "file_range", projectId: "p1", path: "plan.md", range: { startLine: 3, endLine: 3 }, quote: "Boats" } as const;
    losing(async () => {
      await desk.rename(PLAN, "away.md");
      await desk.rename(NOTES, "plan.md");
    });
    await expect(desk.port.openThread(part)).rejects.toMatchObject({ code: "file_moved" });
    expect(store.rows("comment_threads")).toHaveLength(2);
  });

  const first = { kind: "file_range", projectId: "p1", path: "plan.md", range: { startLine: 3, endLine: 3 }, quote: "Boats leave at nine." } as const;

  it("takes the first comment on a file on a part of it", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const thread = await desk.port.openThread(first);
    await desk.port.appendComment(thread.id, "On the part");
    expect(identities()).toMatchObject([{ path: PLAN, project_id: "p1" }]);
    expect(store.rows("comment_threads")).toMatchObject([{ subject_kind: "file_range", subject_key: identities()[0].file_id }]);
    const page = await phone.port.listThreads(first);
    expect(page.threads.flatMap(item => item.entries.map(entry => entry.body))).toEqual(["On the part"]);
    expect(await bodies(phone)).toEqual([]);
  });

  describe.each([["without an ID", false], ["with an ID", true]])("on a part of a file %s that an agent writes", (_which, known) => {
    const hash = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");
    const QUOTE = "Boats leave at nine.";
    const columns = { startLine: 3, endLine: 3, startColumn: 6, endColumn: 11 };
    let desk: ReturnType<typeof client>;
    const parts = () => store.rows("comment_threads").filter(row => row.subject_kind === "file_range");
    const kept = () => (JSON.parse(String(parts()[0].subject_json)) as { contentHash: string }).contentHash;
    beforeEach(async () => {
      desk = client("system:lens");
      if (known) await comment(desk, "First");
    });

    it.each([
      ["not at all", TEXT, true],
      ["after the selection", TEXT + "More.\n", true],
      ["before it, on another line", TEXT.replace("# Plan", "# The new plan"), true],
      ["before it, so that it moved", "New line.\n" + TEXT, false],
      ["inside it", TEXT.replace("nine", "ten"), false],
      ["by removing it", "# Plan\n", false],
      ["by emptying the file", "", false],
    ])("written %s", async (_where, now, accepted) => {
      const capture = { ...first, quote: QUOTE, contentHash: hash(TEXT) };
      machine.write(PLAN, now);
      const open = desk.port.openThread(capture);
      if (accepted) {
        await open;
        expect(kept()).toBe(hash(now));
        return;
      }
      await expect(open).rejects.toMatchObject({ code: "selection_changed" });
      expect(parts()).toEqual([]);
      expect(identities()).toHaveLength(known ? 1 : 0);
    });

    it("compares the exact columns, and does not take the same words from beside them", async () => {
      const capture = { ...first, range: columns, quote: "leave", contentHash: hash(TEXT) };
      machine.write(PLAN, TEXT.replace("Boats leave", "All boats leave"));
      await expect(desk.port.openThread(capture)).rejects.toMatchObject({ code: "selection_changed" });
      machine.write(PLAN, TEXT.replace("Bring", "Take"));
      await desk.port.openThread(capture);
      expect(parts()).toHaveLength(1);
    });

    it.each([
      ["lines past its end", { startLine: 77, endLine: 77 }], ["a column past the end of the line", { ...columns, startColumn: 0, endColumn: QUOTE.length + 1 }],
      ["other words", first.range, "Boats sink."],
    ])("refuses %s, also when the shown text is still the same", async (_what, range, quote = QUOTE) => {
      await expect(desk.port.openThread({ ...first, range, quote, contentHash: hash(TEXT) })).rejects.toMatchObject({ code: "selection_changed" });
      expect(parts()).toEqual([]);
    });

    it("takes a selection that does not say which text was shown only where its words stand", async () => {
      await expect(desk.port.openThread({ ...first, quote: "Boats sink." })).rejects.toMatchObject({ code: "selection_changed" });
      await desk.port.openThread(first);
      expect(kept()).toBe(hash(TEXT));
    });

    it.each([
      ["beside the selection", TEXT + "More.\n", true], ["inside it", TEXT.replace("nine", "ten"), false],
    ])("written %s between the first look and the write", async (_where, now, accepted) => {
      const { read } = machine.host;
      let looks = 0;
      machine.host.read = async (path, max) => {
        const bytes = await read(path, max);
        if (++looks === 1) machine.write(PLAN, now);
        return bytes;
      };
      const open = desk.port.openThread({ ...first, contentHash: hash(TEXT) });
      if (accepted) {
        await open;
        expect(kept()).toBe(hash(now));
      } else {
        await expect(open).rejects.toMatchObject({ code: "selection_changed" });
        expect(parts()).toEqual([]);
      }
      expect(looks).toBeGreaterThan(1);
    });
  });

  it("keeps the text of a comment on a part that changed, and says to select again", async () => {
    const { port } = client("system:lens");
    const { result } = renderHook(() => useCommentThreads(port, { ...first, quote: "Boats sink." }));
    await waitFor(() => expect(result.current.state.phase).toBe("ready"));
    expect(await act(() => result.current.startThread("Mine"))).toMatchObject({
      ok: false, error: { message: "This file changed since you selected the text. Select it again; your comment is kept." },
    });
  });

  it("puts two first comments on one file under one ID, on the file and on a part of it", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    losing(() => phone.port.openThread(file()));
    await desk.port.openThread(first);
    const [row, ...others] = identities();
    expect(others).toEqual([]);
    expect(store.rows("comment_threads").map(thread => [thread.subject_kind, thread.subject_key])).toEqual([
      ["file", row.file_id], ["file_range", row.file_id],
    ]);
  });

  it("does not follow a link that points to another file on a second attempt", async () => {
    const desk = client("system:lens");
    machine.links.set("/work/two/link.md", PLAN);
    losing(() => machine.links.set("/work/two/link.md", NOTES));
    await expect(desk.port.openThread(file("/work/two/link.md"))).rejects.toMatchObject({ code: "file_moved" });
    expect(identities()).toEqual([]);
  });

  it("checks each new discussion by itself when two are under way on one file", async () => {
    const desk = client("system:lens");
    await comment(desk, "First");
    vi.spyOn(machine.host, "read").mockImplementationOnce(async () => {
      machine.write(PLAN, TEXT + "More.");
      await desk.port.openThread(file());
      return new TextEncoder().encode(TEXT);
    });
    // The second one read the file before it was written, so it starts over.
    await desk.port.openThread(file());
    expect(store.rows("comment_threads")).toHaveLength(3);
  });

  it("writes what was asked for, whatever the caller changes afterwards", async () => {
    const desk = client("system:lens");
    const options = { title: "first" };
    const { placement: place, ...where } = file();
    const subject = { ...where, v: 1 as const, ...place };
    losing(() => { options.title = "second"; subject.path = NOTES; });
    await desk.comments.openThread(subject, options);
    expect(store.rows("comment_threads")).toMatchObject([{ title: "first" }]);
    expect(identities()).toMatchObject([{ path: PLAN }]);
  });

  it("makes no second attempt for a window that was replaced", async () => {
    let visit = 1;
    const desk = client("system:lens", () => visit);
    losing(() => { visit++; });
    await expect(desk.port.openThread(file())).rejects.toMatchObject({ code: "failed" });
    expect(store.rows("comment_threads")).toEqual([]);
    const thread = await desk.port.openThread(file());
    losing(() => { visit++; });
    await expect(desk.port.appendComment(thread.id, "No")).rejects.toMatchObject({ code: "failed" });
    expect(store.rows("comment_entries")).toEqual([]);
  });

  it("joins the first discussion that somebody else just began on the very same file, and on no other", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const { file: seen } = await phone.port.listThreads(file());
    await comment(desk, "First");
    // Looked at before, and still that file.
    const second = await phone.port.openThread({ ...file(), seen });
    await phone.port.appendComment(second.id, "Second");
    expect((await bodies(desk)).sort()).toEqual(["First", "Second"]);
    expect(identities()).toHaveLength(1);
    // The same while the write is under way.
    const { file: notes } = await phone.port.listThreads(file(NOTES));
    store.next("batch", { before: () => comment(desk, "First", NOTES) });
    await phone.port.openThread({ ...file(NOTES), seen: notes });
    expect(identities()).toHaveLength(2);
    expect(store.rows("comment_threads")).toHaveLength(4);
  });

  it("keeps an answer in its discussion when the file is renamed and replaced during the write", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const thread = await comment(desk, "About the plan");
    await comment(desk, "About the notes", NOTES);
    await phone.port.listThreads(file());
    store.next("batch", { before: async () => {
      await desk.rename(PLAN, "away.md");
      await desk.rename(NOTES, "plan.md");
    } });
    await phone.port.appendComment(thread.id, "An answer");
    expect(await bodies(desk, "/work/one/away.md")).toEqual(["About the plan", "An answer"]);
    expect(await bodies(desk)).toEqual(["About the notes"]);
  });

  it("finds a file's discussion by its reference before anybody opened the file, as long as its project is there", async () => {
    const desk = client("system:lens");
    const thread = await comment(desk, "Which pier?");
    const { lookup } = client("device:phone").comments;
    expect(await lookup!("TH-1")).toMatchObject({ thread: { id: thread.id, subject: { kind: "file", path: PLAN } }, entry: null });
    expect(await lookup!("TH-1:001")).toMatchObject({ entry: { id: expect.any(String) } });
    await desk.rename(PLAN, "moved.md");
    expect(await lookup!("TH-1")).toMatchObject({ thread: { subject: { path: "/work/one/moved.md" } } });
    machine.forget("p1");
    await expect(client("device:tablet").comments.lookup!("TH-1")).rejects.toBeInstanceOf(LensStoreError);
  });

  it("lists, opens, answers and follows a discussion on a part of a file by the file's ID", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const part = { kind: "file_range", projectId: "p1", path: "plan.md", range: { startLine: 3, endLine: 3 }, quote: "Boats leave at nine." } as const;
    expect(await desk.port.listThreads(part)).toMatchObject({ threads: [] });
    await comment(desk, "On the file");
    const shown = vi.fn();
    const stop = phone.port.subscribe(shown, part);
    const thread = await desk.port.openThread(part);
    await waitFor(() => expect(shown).toHaveBeenCalled());
    shown.mockClear();
    await desk.port.appendComment(thread.id, "On the part");
    await waitFor(() => expect(shown).toHaveBeenCalled());
    stop();
    const [row] = identities();
    expect(store.rows("comment_threads")[1]).toMatchObject({ subject_kind: "file_range", subject_key: row.file_id, project_id: "p1" });
    // The file and its part are two lists under one ID.
    expect(await bodies(phone)).toEqual(["On the file"]);
    // A stored discussion names the file, which may have another name by now.
    machine.remove(NOTES);
    await desk.rename(PLAN, "notes.md");
    const page = await phone.port.listThreads({ ...part, fileId: String(row.file_id) });
    expect(page.threads.flatMap(item => item.entries.map(entry => entry.body))).toEqual(["On the part"]);
    await phone.port.closeThread(thread.id);
    await phone.port.reopenThread(thread.id);
    await expect(phone.port.listThreads(part)).rejects.toMatchObject({ code: "file_moved" });
  });

  it("leaves comments with the project the file has left, to read only and only with that project", async () => {
    const desk = client("system:lens");
    const thread = await comment(desk, "For project one");
    await desk.port.listThreads(file());
    machine.projects.set("p1", { name: "Project One", folder: null });
    machine.folder("p2", "/work/one");
    const page = await desk.port.listThreads(file());
    expect(page).toMatchObject({ threads: [], file: { projectId: "p2", fileId: null, earlier: { projectId: "p1", projectName: "Project One" } } });
    const earlier = await desk.port.listThreads({ kind: "file", path: PLAN, earlier: page.file!.earlier! });
    expect(earlier.threads.map(item => item.entries[0].body)).toEqual(["For project one"]);
    await expect(desk.port.appendComment(thread.id, "No")).rejects.toMatchObject({ code: "unavailable" });
    await expect(desk.port.closeThread(thread.id)).rejects.toMatchObject({ code: "unavailable" });

    await comment(desk, "For project two");
    expect(await bodies(desk)).toEqual(["For project two"]);
    machine.forget("p1");
    expect((await desk.port.listThreads(file())).file).toMatchObject({ earlier: null });
    await expect(desk.port.listThreads({ kind: "file", path: PLAN, earlier: page.file!.earlier! })).rejects.toMatchObject({ code: "not_found" });
  });

  it("takes the file's own project, not the one of the window it is shown in", async () => {
    const { port } = client("system:lens");
    machine.write("/work/two/plan.md", TEXT);
    const thread = await port.openThread({ ...file("/work/two/plan.md"), projectId: "p1" });
    expect(thread.projectId).toBe("p2");
    const loose = await port.openThread({ ...file("/tmp/loose.md"), projectId: "p1" });
    expect(loose.projectId).toBeNull();
    // Nobody has written anything there yet.
    expect((await port.listThreads(file("/tmp/loose.md"))).threads).toEqual([]);
    await port.appendComment(loose.id, "Loose");
    expect((await port.listThreads(file("/tmp/loose.md"))).threads).toHaveLength(1);
  });

  it("lists a file after a comment on it went to an agent outside every project", async () => {
    const { port } = client("system:lens");
    const thread = await port.openThread(file("/tmp/loose.md"));
    const entry = await port.appendComment(thread.id, "Please check");
    const recipient = directAgentRecipient({ providerId: "lens.nexus", gatewayUrl: "http://gateway", agentId: "agent-1", node: null });
    const { recipients: [sent] } = await port.addressEntry(entry.id, [{ recipient, label: "Checker", agentId: "agent-1" }]);
    await port.recordReceipt(sent.snapshotId, { state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m-1", dispatchKey: sent.dispatchKey });
    const page = await port.listThreads(file("/tmp/loose.md"));
    expect(page.lastSent).toMatchObject({ label: "Checker", projectId: "", targetId: recipient.targetId });
    expect(page.threads[0].entries[0].delivery).toMatchObject([{ state: "accepted_by_bus", recipientLabel: "Checker" }]);
    expect(await port.listFileUnsent!("/tmp/loose.md")).toEqual([]);
  });

  it("still finds the comments on a deleted file, and takes no new one", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    await comment(desk, "Which pier?");
    machine.remove(PLAN);
    expect(await bodies(phone)).toEqual(["Which pier?"]);
    expect(await phone.port.observeFile(PLAN)).toMatchObject({ exists: false, tracked: true });
    await expect(comment(phone, "Another")).rejects.toMatchObject({ code: "file_moved" });
  });

  it("finds them on a real disk, and refuses when a process boundary lost why the file is missing", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lens-files-")));
    onTestFinished(() => rm(root, { recursive: true }));
    const [real, link] = [join(root, "real.md"), join(root, "link.md")];
    await writeFile(real, TEXT);
    await symlink(real, link);
    machine.host.realpath = localFileLocation;
    machine.host.stat = async path => stat(path, { bigint: true }).then(
      found => ({ size: Number(found.size), mtimeNs: found.mtimeNs, identity: `${found.dev}:${found.ino}:${found.ctimeNs}` }), () => null);
    machine.host.read = async path => new Uint8Array(await readFile(path));
    const desk = client("system:lens");
    await comment(desk, "Which pier?", link);
    expect(identities()).toMatchObject([{ path: real }]);
    await rm(real);
    expect(await bodies(desk, link)).toEqual(["Which pier?"]);
    expect(await bodies(desk, real)).toEqual(["Which pier?"]);
    machine.host.realpath = path => realpath(path).catch(error => { throw new Error(error.message); });
    await expect(bodies(desk, real)).rejects.toThrow(/ENOENT/);
  });

  it("groups reads for ten waiting discussions including file ownership", async () => {
    const { port } = client("system:lens");
    for (let i = 0; i < 10; i++) {
      const thread = await port.openThread(file());
      await port.appendComment(thread.id, "Note " + i);
    }
    const before = store.calls.length;
    expect(await port.listFileUnsent!(PLAN)).toHaveLength(10);
    expect(store.calls.slice(before).filter(call => call.method === "read").length).toBeLessThanOrEqual(10);
  });

  it("keeps a sent comment off the waiting list after a failed second send, and lists a new one after it", async () => {
    const { port } = client("system:lens");
    const thread = await port.openThread(file());
    const sent = await port.appendComment(thread.id, "Sent");
    const recipient = { projectId: "p1", kind: "nexus-agent", source: "http://gateway", targetId: "agent-1" };
    const send = async (receipt: { state: "accepted_by_bus"; providerId: string; messageId: string } | { state: "failed"; detail: string }) => {
      const { recipients: [to] } = await port.addressEntry(sent.id, [{ recipient, label: "Checker" }]);
      await port.recordReceipt(to.snapshotId, { ...receipt, dispatchKey: to.dispatchKey });
    };
    await send({ state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m-1" });
    await send({ state: "failed", detail: "away" });
    expect(await port.listFileUnsent!(PLAN)).toEqual([]);
    await port.appendComment(thread.id, "Not sent yet");
    expect((await port.listFileUnsent!(PLAN)).map(({ entry }) => entry.body)).toEqual(["Not sent yet"]);
  });

  it("lists every comment on the file that nobody was sent", async () => {
    const { port } = client("system:lens");
    const thread = await port.openThread(file());
    for (let i = 1; i <= 101; i++) await port.appendComment(thread.id, "Note " + i);
    const closed = await port.openThread(file());
    await port.appendComment(closed.id, "Done");
    await port.closeThread(closed.id);
    const waiting = await port.listFileUnsent!(PLAN);
    expect(waiting).toHaveLength(101);
    expect(waiting[0].entry.body).toBe("Note 1");
  });

  it("asks less and less often while the store does not answer", async () => {
    vi.useFakeTimers();
    const { port } = client("system:lens");
    let asked = 0;
    const plan = () => store.next("read", { before: () => { asked++; plan(); throw refusal("internal_error", "away"); } });
    plan();
    const listener = vi.fn();
    const stop = port.subscribe(listener, file());
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(asked).toBeLessThan(20);
    expect(listener).toHaveBeenCalledOnce();
    stop();
    const before = asked;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(asked).toBe(before);
  });

  it("follows a file once for everything that shows it", async () => {
    const { port } = client("system:lens");
    await port.openThread(file());
    const stops = [1, 2, 3].map(() => port.subscribe(() => {}, file()));
    await waitFor(() => expect(store.calls.filter(call => call.method === "changes")).toHaveLength(1));
    stops.forEach(stop => stop());
  });
});

describe("the reader and the page", () => {
  const former = { review: fileReview };
  let desk: ReturnType<typeof client>;
  const blocks = [{ start: 3, end: 3, kind: "paragraph" as const }, { start: 5, end: 5, kind: "paragraph" as const }];
  const openedFile = vi.fn();

  function Reader({ path = PLAN, open = [PLAN, NOTES] }: { path?: string; open?: readonly string[] }) {
    const comments = useFileReaderComments({
      file: { path, contents: TEXT, lines: 5, tokens: 3, size_bytes: 45, binary: false } as WorkspaceFileReadResult,
      historical: false, refreshFile: async () => undefined, column: { keepOpen: true, openPaths: open, onOpenFile: openedFile },
    });
    return <>
      <button type="button" onClick={comments.togglePanel}>Comments</button>
      <button type="button" onClick={() => comments.margin?.onFocus({ kind: "place", path, block: blocks[0], blocks, intent: "create", placement })}>Pick</button>
      <output>{comments.commentCount}</output>
      {comments.panel}
      {comments.waitingElsewhere}
    </>;
  }
  function start(ui: React.ReactElement) {
    let runtime!: LensRuntimeContract;
    desk = lensClient(store, "system:lens", { visit: () => lensRuntimeVisitFor(runtime), machine, former: former as never });
    runtime = createTestRuntime({ comments: desk.comments });
    installLensRuntime(runtime);
    return render(ui);
  }
  const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
  const count = (n: number) => screen.findByText(String(n), { selector: "output" });
  async function pick(text: string) {
    press("Pick");
    const box = await screen.findByRole("textbox", { name: /Start a comment thread|New comment/ }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: text } });
    return box;
  }
  const save = (box: HTMLElement) => fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });

  it("shows a saved file discussion in the open reader while change events are stalled", async () => {
    store.next("changes", { before: () => new Promise(() => {}) });
    start(<Reader />);
    await count(0);
    save(await pick("Saved while waiting"));
    await count(1);
    await screen.findAllByText("Saved while waiting");
    await waitFor(() => expect(store.calls.some(call => call.method === "changes")).toBe(true));
    await act(async () => { await comment(desk, "Another note"); });
    await count(2);
    expect(store.rows("comment_entries")).toHaveLength(2);
  });

  it("starts the first discussion on a file, shows it at once, and shows what another client answers", async () => {
    start(<Reader />);
    await count(0);
    save(await pick("Which pier?"));
    await count(1);
    const other = client("device:phone");
    const { threads } = await other.port.listThreads(file());
    await act(async () => { await other.port.appendComment(threads[0].thread.id, "The north one."); });
    await screen.findAllByText("The north one.");
  });

  it("keeps the text when the file was replaced, says so, and saves only after another look", async () => {
    const other = client("device:phone");
    await comment(other, "About the plan");
    start(<Reader />);
    await count(1);
    await pick("Do not lose this");
    machine.remove(NOTES);
    await act(async () => { await other.rename(PLAN, "notes.md"); });
    machine.write(PLAN, TEXT);
    await count(0);
    save(await screen.findByRole("textbox", { name: "Start a comment thread" }));
    await screen.findByText(/this file was moved or replaced/);
    expect(store.rows("comment_threads")).toHaveLength(1);
    save(screen.getByDisplayValue("Do not lose this"));
    await waitFor(() => expect(store.rows("comment_entries")).toHaveLength(2));
    expect(identities()).toHaveLength(2);
    expect(await bodies(other, NOTES)).toEqual(["About the plan"]);
  });

  it("asks to look again when the list was read again for a file that came into a project", async () => {
    machine.folder("p1", null);
    start(<Reader />);
    await count(0);
    const box = await pick("Do not lose this");
    const reads = store.calls.length;
    await act(async () => { machine.folder("p1", "/work/one"); });
    await waitFor(() => expect(store.calls.length).toBeGreaterThan(reads + 1));
    await count(0);
    save(box);
    await screen.findByText(/this file was moved or replaced/);
    expect(store.rows("comment_threads")).toEqual([]);
    save(screen.getByDisplayValue("Do not lose this"));
    await waitFor(() => expect(store.rows("comment_entries")).toHaveLength(1));
  });

  it.each(["write", "replace"] as const)("saves a first comment on a file that an agent saves meanwhile: %s", async save => {
    start(<Reader />);
    await count(0);
    const box = await pick("Which pier?");
    machine[save](PLAN, TEXT + "One more line.\n");
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(store.rows("comment_entries")).toHaveLength(1));
  });

  it("reads the file again when the store refuses the place, and the next save goes to what is there", async () => {
    const { port } = client("system:lens");
    let refuse = true;
    const opened: unknown[] = [];
    const wrapped = { ...port, openWithEntry: async (subject: Parameters<typeof port.openThread>[0], body: string, requestId: string) => {
      opened.push(subject.kind === "file" && subject.seen?.fileId);
      if (refuse) throw new CommentsPortError("file_moved", "This file was moved or replaced.");
      return port.openWithEntry!(subject, body, requestId);
    } };
    const { result } = renderHook(() => useCommentThreads(wrapped, file()));
    await waitFor(() => expect(result.current.state.phase).toBe("ready"));
    await comment(client("device:phone"), "First");
    expect(await act(() => result.current.startThread("Mine"))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/Your text is kept/) } });
    refuse = false;
    expect(await act(() => result.current.startThread("Mine"))).toMatchObject({ ok: true });
    expect(opened).toEqual([null, identities()[0].file_id]);
  });

  it("says where the earlier comments are when the project changes while the file is open", async () => {
    const other = client("device:phone");
    await comment(other, "For project one");
    start(<Reader />);
    await count(1);
    press("Comments");
    machine.projects.set("p1", { name: "Project One", folder: null });
    await act(async () => { machine.folder("p2", "/work/one"); });
    await count(0);
    const note = await screen.findByText(/Earlier comments stay in Project One/);
    fireEvent.click(within(note).getByRole("button", { name: "Show them" }));
    const earlier = await screen.findByRole("region", { name: "Earlier comments in Project One" });
    await within(earlier).findAllByText("For project one");
    expect(within(earlier).queryByRole("textbox")).toBeNull();
    expect(within(earlier).queryByRole("button", { name: /Close|Resolve|Reopen/ })).toBeNull();
    await act(async () => { machine.forget("p1"); });
    await waitFor(() => expect(screen.queryByText(/Earlier comments/)).toBeNull());
  });

  it("names the other open files where a comment waits", async () => {
    await comment(client("device:phone"), "Not forgotten", NOTES);
    start(<Reader />);
    press("Comments");
    await screen.findByRole("button", { name: "notes.md: 1 comment not sent yet" });
  });

  it("gives a page of the project its comments and its drafts", async () => {
    const page = "/home/lens/projects/p1/plans/boats.md";
    machine.write(page, TEXT);
    await comment(client("device:phone"), "On the page", page);
    function Page() {
      const { comments, ownership } = usePageComments({ pagePath: page, projectId: "p1", source: TEXT, blocks: [], delivery: null });
      return <><output>{comments.marks.length}</output><i>{comments.projectId}</i><b>{ownership.unsent.length}</b></>;
    }
    start(<Page />);
    await count(1);
    await screen.findByText("p1");
    await screen.findByText("1", { selector: "b" });
  });
});

it("pages one project's files by stable ID and returns a bounded preview across clients", async () => {
  const desk = client("system:lens");
  await comment(desk, "First");
  await comment(desk, "Outside", "/tmp/loose.md");
  await comment(desk, "Last", NOTES);
  const phone = client("device:phone");
  const options = { thread_limit: 1, surface_previews: true };
  const page = await phone.comments.listThreads({ project_id: "p1" }, options);
  expect(page.threads).toMatchObject([{ entries: [], latest: { preview: "Last" } }]);
  expect(page.threads_before).toBeTruthy();
  const next = await phone.comments.listThreads({ project_id: "p1" }, { ...options, threads_before: page.threads_before ?? undefined });
  expect(next.threads).toMatchObject([{ latest: { preview: "First" } }]);
  expect(next.threads_before).toBeNull();
  expect((await phone.port.listProjectSurfaceThreads!("p1")).map(row => row.path)).toEqual([NOTES, PLAN]);
});

it("leaves a file out of the list of a project that it no longer belongs to, and keeps the others", async () => {
  const desk = client("system:lens");
  const INNER = "/work/one/inner/deep.md";
  machine.write(INNER, TEXT);
  await comment(desk, "Stays");
  await comment(desk, "Moves", INNER);
  await comment(desk, "Stays too", NOTES);
  machine.folder("p2", "/work/one/inner");
  expect((await desk.port.listProjectSurfaceThreads!("p1")).map(row => row.path)).toEqual([NOTES, PLAN]);
  expect(await desk.port.listProjectSurfaceThreads!("p2")).toEqual([]);
});

describe("atomic first comments", () => {
  it("keeps the same mutation, thread and first entry after a stale revision", async () => {
    const desk = client("system:lens");
    const request = crypto.randomUUID();
    store.next("batch", { before: () => { throw refusal("stale_revision", "stale revision: expected 1, actual 2"); } });
    const saved = await desk.port.openWithEntry!(file(), "one", request);
    const writes = store.calls.filter(call => call.method === "batch").map(call => call.params);
    expect(writes).toHaveLength(2);
    expect(writes[1].mutationId).toBe(writes[0].mutationId);
    for (const write of writes) {
      expect(write.operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: "comment_threads", row: expect.objectContaining({ id: saved.thread.id }) }),
        expect.objectContaining({ table: "comment_entries", row: expect.objectContaining({ thread_id: saved.thread.id, id: saved.entry.id }) }),
      ]));
    }
    expect(saved.thread.entryCount).toBe(1);
    expect(await bodies(desk)).toEqual(["one"]);
  });

  it("returns the committed IDs on retry after losing the write answer and the receipt", async () => {
    const id = crypto.randomUUID();
    const down = () => { throw new LensStoreError("unavailable", "Gateway restarting"); };
    store.next("batch", { after: down });
    store.next("receipt", { before: down });
    await expect(client("system:lens").port.openWithEntry!(file(), "first", id)).rejects.toThrow();
    const [thread] = store.rows("comment_threads");
    const [entry] = store.rows("comment_entries");
    const again = client("system:lens");
    await again.port.appendComment((await again.port.listThreads(file())).threads[0].thread.id, "later");
    const saved = await again.port.openWithEntry!(file(), "first", id);
    expect(saved.thread.id).toBe(thread.id);
    expect(saved.entry.id).toBe(entry.id);
    await expect(again.port.openWithEntry!(file(), "changed", id)).rejects.toThrow();
    expect(store.rows("comment_threads")).toHaveLength(1);
    expect(await bodies(again)).toEqual(["first", "later"]);
  });

  it("leaves no thread or counter on a rejected first entry", async () => {
    const desk = client("system:lens");
    const id = crypto.randomUUID();
    await expect(desk.port.openWithEntry!(file(), " ", id)).rejects.toThrow();
    expect(store.rows("comment_threads")).toEqual([]);
    expect(store.rows("ref_counters")).toEqual([]);
    const saved = await desk.port.openWithEntry!(file(), "real", id);
    expect(saved.entry.address).toBe("TH-1:001");
  });
});

it("survives a restart and another write for the same file between read and first save", async () => {
  const desk = client("system:lens");
  const other = client("device:phone");
  await desk.port.openWithEntry!(file(), "previous", crypto.randomUUID());
  const id = crypto.randomUUID();
  store.next("batch", { before: async () => {
    store.restart();
    // Looking at an unchanged file writes nothing.
    await other.port.observeFile(PLAN);
    await other.port.setFileOwner!(PLAN, null);
  } });
  const saved = await desk.port.openWithEntry!(file(), "new", id);
  const writes = store.calls.filter(call => call.method === "batch" && call.params.mutationId === "first:" + id.replaceAll("-", ""));
  expect(writes.map(call => call.params.expectedRevision)).toEqual([1, 2]);
  expect(saved.entry.address).toBe("TH-2:001");
  expect(store.rows("comment_threads")).toHaveLength(2);
  expect(store.rows("comment_entries").map(row => row.body)).toEqual(["previous", "new"]);
});
