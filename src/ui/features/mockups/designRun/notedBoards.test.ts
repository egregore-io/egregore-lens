// @vitest-environment jsdom
// Which board of a run somebody else's first note is on: the event names the file by its real path.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import type { DesignRunManifest } from "./designRunModel";
import { useRunNotes } from "./designRunNotes";
import { sampleRun } from "./designRunTestRun";

const fixture = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => fixture.runtime,
}));

type Node = { name: string; path: string; is_dir: boolean; children?: Node[] };
const open = vi.fn();
let slow: Promise<void> | null = null;
const readTree = vi.fn();

/** Folders as the backend reads them: it says where they really are, however they were asked for. */
function folders(places: Record<string, { real: string; files: string[] }>) {
  readTree.mockReset().mockImplementation(async (asked: string) => {
    await slow;
    const { real, files } = places[asked]!;
    const separator = real.includes("\\") ? "\\" : "/";
    const root: Node = { name: "run", path: real, is_dir: true, children: [] };
    for (const file of files) {
      let at = root;
      for (const [index, name] of file.split("/").entries()) {
        const path = `${at.path}${separator}${name}`;
        const known = at.children!.find((child) => child.path === path);
        const next = known ?? { name, path, is_dir: index < file.split("/").length - 1, children: [] };
        if (!known) at.children!.push(next);
        at = next;
      }
    }
    return { path: real, root, updated_at: 0 };
  });
  fixture.runtime = { workspace: { readTree }, comments: { review: { open }, latestEntryId: async () => null } };
}
const runOf = (...entries: string[]): DesignRunManifest => ({
  ...sampleRun,
  revisions: [{ ...sampleRun.revisions[0]!, boards: entries.map((entry) => ({ screen: "home", state: "default", viewport: "desktop", entry })) }],
});
const noted = (path: string) => act(async () => {
  window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, { detail: { threadId: "t", subjectKind: "file_mark", subjectKey: path, change: "opened" } }));
  await new Promise((done) => setTimeout(done, 0));
});
async function show(run: DesignRunManifest, root: string) {
  renderHook(() => useRunNotes(run, root));
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
}

beforeEach(() => { open.mockReset().mockImplementation(async (path: string) => ({ path, versions: [{ number: 1, texts: {} }], marks: [], suggestions: [] })); });
afterEach(() => { cleanup(); slow = null; });

it("tells boards of the same name in different folders of a run apart", async () => {
  folders({ "/w/run": { real: "/w/run", files: ["index.html", "sub/index.html"] } });
  await show(runOf("index.html", "sub/index.html"), "/w/run");
  await noted("/w/run/sub/index.html");
  expect(open.mock.calls).toEqual([["/w/run/sub/index.html"]]);
  await noted("/w/run/index.html");
  expect(open.mock.calls.at(-1)).toEqual(["/w/run/index.html"]);
});

it("asks for no board of its own when a board of the same name in another run gets a note", async () => {
  folders({ "/w/run": { real: "/w/run", files: ["index.html"] }, "/w/other": { real: "/w/other", files: ["index.html"] } });
  await show(runOf("index.html"), "/w/run");
  await noted("/w/other/index.html");
  await noted("/w/run/deeper/index.html");
  expect(open).not.toHaveBeenCalled();
});

it("knows a board of a run that was opened through a link to its folder", async () => {
  folders({ "/home/ana/current": { real: "/data/runs/7", files: ["index.html", "sub/index.html"] } });
  await show(runOf("index.html", "sub/index.html"), "/home/ana/current");
  await noted("/data/runs/7/sub/index.html");
  expect(open.mock.calls).toEqual([["/home/ana/current/sub/index.html"]]);
});

it("knows it also when the note came before the folder was read", async () => {
  folders({ "/home/ana/current": { real: "/data/runs/7", files: ["index.html"] } });
  let answer!: () => void;
  slow = new Promise((done) => { answer = done; });
  await show(runOf("index.html"), "/home/ana/current");
  await noted("/data/runs/7/index.html");
  expect(open).not.toHaveBeenCalled();
  await act(async () => { answer(); await new Promise((done) => setTimeout(done, 0)); });
  expect(open.mock.calls).toEqual([["/home/ana/current/index.html"]]);
});

it("knows a board by its path as Windows writes it", async () => {
  folders({ "C:\\Users\\Ana\\run": { real: "C:\\Users\\Ana\\run", files: ["index.html", "sub/index.html"] } });
  await show(runOf("index.html", "sub/index.html"), "C:\\Users\\Ana\\run");
  await noted("c:\\users\\Ana\\run\\sub\\index.html");
  expect(open.mock.calls).toEqual([["C:\\Users\\Ana\\run/sub/index.html"]]);
  // Also the next note, now that its notes were read once.
  await noted("c:\\users\\Ana\\run\\sub\\index.html");
  expect(open).toHaveBeenCalledTimes(2);
});

it("asks again when a note on a linked board comes while its notes are being read", async () => {
  folders({ "/home/ana/current": { real: "/data/runs/7", files: ["index.html", "index.html.review.json"] } });
  let answer!: () => void;
  open.mockImplementation(async () => {
    await new Promise<void>((done) => { answer = done; });
    return { path: "/data/runs/7/index.html", versions: [{ number: 1, texts: {} }], marks: [], suggestions: [] };
  });
  await show(runOf("index.html"), "/home/ana/current");
  expect(open).toHaveBeenCalledTimes(1);
  await noted("/data/runs/7/index.html");
  await act(async () => { answer(); await new Promise((done) => setTimeout(done, 0)); });
  expect(open).toHaveBeenCalledTimes(2);
});
