import { describe, expect, it } from "vitest";
import type { ReviewFile } from "@/runtime/types/reviews";
import { boardEntries, boardTreeDepth, noteLocation, reviewedBoards, runNotes } from "./designRunNotes";
import { folderRoot, folderRun } from "./designRunTestRun";
import { sampleRun } from "./designRunTestRun";

const mark = (id: string, number: number, body: string, state = "open", replies: string[] = []) => ({
  number,
  thread: { id, state },
  entries: [{ author: { type: "user", id: "user", label: "Operator" }, body }, ...replies.map((r) => ({ author: { type: "agent", id: "coordinator", label: "coordinator" }, body: r }))],
  version: 1,
  page: 1,
  rect: [0.2, 0.3, 0.1, 0.05],
  sent: false,
});
const file = (marks: ReturnType<typeof mark>[]) => ({ path: "", versions: [{ number: 1 }], marks } as unknown as ReviewFile);

describe("run notes (5.1)", () => {
  it("binds each note to the exact boards of its file, in board order, with replies and state", () => {
    const run = { ...sampleRun, revisions: sampleRun.revisions.map((r) => ({ ...r, boards: r.boards.map((b) => ({ ...b, entry: `revisions/${r.id}/${b.screen}-${b.state}.html` })) })) };
    const notes = runNotes(run, "/w/run", {
      "/w/run/revisions/c3/manager-empty.html": file([mark("t2", 1, "Keep the empty art", "closed")]),
      "/w/run/revisions/a1/agents-default.html": file([mark("t1", 1, "Bigger names", "open", ["On it"])]),
    });
    expect(notes.map((n) => [n.threadId, n.boards.map((b) => `${b.revision}/${b.screen}/${b.state}/${b.viewport}`)])).toEqual([
      ["t1", ["a1/agents/default/desktop", "a1/agents/default/phone"]],
      ["t2", ["c3/manager/empty/desktop", "c3/manager/empty/phone"]],
    ]);
    expect(notes[0]).toMatchObject({ author: "Operator", body: "Bigger names", replies: [{ author: "coordinator", body: "On it" }], resolved: false });
    expect(notes[1]!.resolved).toBe(true);
    const sel = { revision: "c3", screen: "agents", state: "default", viewport: "phone" };
    expect(noteLocation(run, notes[1]!, sel)).toBe("C3 / Accounts · Empty");
    expect(noteLocation(run, notes[0]!, sel)).toBe("A1 / Agents");
  });

  it("finds reviewed board files from the sidecars beside a run's own boards only", () => {
    const entries = ["revisions/c3/agents.html", "revisions/c3/home.html"];
    expect(reviewedBoards({
      name: "run", path: "/real/run", is_dir: true, children: [
        { name: "stray.html.review.json", path: "/real/run/stray.html.review.json", is_dir: false },
        { name: "revisions", path: "/real/run/revisions", is_dir: true, children: [
          { name: "c3", path: "/real/run/revisions/c3", is_dir: true, children: [
            { name: "agents.html", path: "/real/run/revisions/c3/agents.html", is_dir: false },
            { name: "agents.html.review.json", path: "/real/run/revisions/c3/agents.html.review.json", is_dir: false },
            { name: "home.html", path: "/real/run/revisions/c3/home.html", is_dir: false },
          ] },
        ] },
      ],
    }, "/w/run", entries)).toEqual(["/w/run/revisions/c3/agents.html"]);
    expect(boardTreeDepth(entries)).toBe(3);
  });

  it("finds a plain folder's notes beside its pages at the folder root", () => {
    const entries = boardEntries(folderRun);
    expect(entries).toEqual(["peek-v1.html", "peek-v2.html", "peek-v2-edit-1.html"]);
    expect(boardTreeDepth(entries)).toBe(1);
    expect(reviewedBoards({
      name: "peek-mockups", path: folderRoot, is_dir: true, children: [
        { name: "peek-v2.html", path: `${folderRoot}/peek-v2.html`, is_dir: false },
        { name: "peek-v2.html.review.json", path: `${folderRoot}/peek-v2.html.review.json`, is_dir: false },
      ],
    }, folderRoot, entries)).toEqual([`${folderRoot}/peek-v2.html`]);
  });
});
