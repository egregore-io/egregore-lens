// @vitest-environment jsdom
// What the mock-ups pane asks the backend while nobody does anything in it.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { requestMockupOpen } from "@/stores/workbench/mockups";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { sampleRun } from "./designRun/designRunTestRun";
import { MockupsSurface } from "./MockupsSurfaceView";
import { screenStandIn } from "./screenStandIn";

const ROOT = "/w/nexus-mockups";
const fixture = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => fixture.runtime,
  lensRuntimeVisitFor: () => 1,
}));
vi.mock("./MockupReviewHost", () => ({ MockupReviewHost: () => null }));
vi.mock("./MobileMockupFrame", () => ({ MobileMockupFrame: () => null }));
vi.mock("./designRun/WaitingNotes", () => ({ WaitingNotes: () => null }));
vi.mock("./useMockupOwner", async (importOriginal) => ({
  ...await importOriginal<typeof import("./useMockupOwner")>(),
  useMockupRecipients: () => ({ project: null, standalone: false, delivery: null }),
}));
vi.mock("./designRun/boardPreviews", () => ({
  BoardPreviewRenderer: () => null,
  previewKey: (path: string) => path,
  useBoardPreview: () => ({ src: "data:image/png;base64,", failed: false, pageHeight: 850 }),
}));

const entries = [...new Set(sampleRun.revisions.flatMap((r) => r.boards.map((b) => b.entry)))];
const paths = entries.map((entry) => `${ROOT}/${entry}`);
const MINUTE = 60_000;
let notes: Record<string, string[]>;
let noted: string[];
let generation: number;
const open = vi.fn();
const run = vi.fn();
let onScreen: ReturnType<typeof screenStandIn>;

beforeEach(() => {
  vi.useFakeTimers();
  onScreen = screenStandIn();
  notes = Object.fromEntries(paths.map((path) => [path, []]));
  noted = [...paths];
  generation = sampleRun.generation;
  open.mockReset().mockImplementation(async (path: string) => ({
    path, project_id: null, versions: [{ number: 1, texts: {} }], suggestions: [],
    marks: notes[path]!.map((body, at) => ({
      number: at + 1, thread: { id: `${path}#${body}`, state: "open" }, version: 1, page: 1, rect: [0.2, 0.3, 0.1, 0.05],
      sent: false, entries: [{ author: { type: "user", id: "user", label: "Director" }, body }],
    })),
  }));
  run.mockReset().mockImplementation(async () => ({ manifest: { ...sampleRun, generation }, root: ROOT, warning: null, broken: {} }));
  const file = (path: string) => ({ name: path.split("/").at(-1)!, path, is_dir: false });
  const dir = (path: string, children: object[]) => ({ name: path.split("/").at(-1)!, path, is_dir: true, children });
  fixture.runtime = {
    workspace: { readTree: vi.fn(async () => ({ updated_at: 0, path: ROOT, root: dir(ROOT, [
      dir(`${ROOT}/revisions`, [dir(`${ROOT}/revisions/x`, noted.map((path) => file(`${path}.review.json`)))]),
    ]) })) },
    comments: { review: { open, run }, latestEntryId: async () => null },
  };
});
afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function openIn(...panes: string[]) {
  render(<>{panes.map((id) => (
    <div key={id} data-testid={id}>
      <SurfaceFrame frameKey={id} placement="main" title="Mock-ups" policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}>
        <MockupsSurface active contract={{ identity: { surfaceId: id } } as NonNullable<PaneContributionRenderProps["contract"]>} />
      </SurfaceFrame>
    </div>
  ))}</>);
  await pass(100);
  for (const id of panes) await act(async () => requestMockupOpen(`${ROOT}/design-run.json`, { targetSurfaceId: id }));
  await pass(2000);
  for (const id of panes) await act(async () => fireEvent.click(within(screen.getByTestId(id)).getByRole("button", { name: /^Notes/ })));
}
const asked = () => { const now = { open: open.mock.calls.length, run: run.mock.calls.length }; open.mockClear(); run.mockClear(); return now; };
const changed = (path: string, change = "opened") => act(async () => {
  window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, { detail: { threadId: "t", subjectKind: "file_mark", subjectKey: path, change } }));
  await vi.advanceTimersByTimeAsync(50);
});
const shownNotes = (pane: string) => screen.getByTestId(pane).textContent ?? "";

it("asks nothing in ten minutes while no mock-up is on the screen", async () => {
  await openIn("a", "b");
  onScreen.show(screen.getByTestId("a"), false);
  onScreen.show(screen.getByTestId("b"), false);
  await pass(100);
  asked();
  await pass(10 * MINUTE);
  expect(asked()).toEqual({ open: 0, run: 0 });
});

it("asks nothing while the window itself is hidden, and once when it is back", async () => {
  await openIn("a");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  asked();
  await pass(10 * MINUTE);
  expect(asked()).toEqual({ open: 0, run: 0 });
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await pass(100);
  expect(asked()).toEqual({ open: paths.length, run: 1 });
});

it.each([[["a"]], [["a", "b"]]])("asks once a round for a run shown in %j, and for its notes only when one changes", async (panes) => {
  await openIn(...panes);
  asked();
  await pass(9 * MINUTE);
  const { open: opens, run: runs } = asked();
  expect(opens).toBe(0);
  expect(runs).toBeLessThanOrEqual(9 * MINUTE / 4500);
  expect(runs).toBeGreaterThan(0);
});

it("shows a note saved by somebody else on a run that is on the screen, by one question about its board", async () => {
  await openIn("a", "b");
  asked();
  notes[paths[1]!] = ["Tighten the header"];
  await changed(paths[1]!);
  expect(open.mock.calls).toEqual([[paths[1]]]);
  for (const pane of ["a", "b"]) expect(shownNotes(pane)).toContain("Tighten the header");
});

it("shows the first note of a board that had none, before its copy lies beside it", async () => {
  noted = paths.slice(1);
  await openIn("a");
  notes[paths[0]!] = ["The very first"];
  await changed(paths[0]!);
  expect(shownNotes("a")).toContain("The very first");
});

it("shows a note saved meanwhile when a hidden run is shown again, and asks once for it", async () => {
  await openIn("a");
  onScreen.show(screen.getByTestId("a"), false);
  await pass(100);
  asked();
  notes[paths[2]!] = ["Said while nobody looked"];
  await changed(paths[2]!);
  await pass(MINUTE);
  expect(asked()).toEqual({ open: 0, run: 0 });
  onScreen.show(screen.getByTestId("a"), true);
  await pass(100);
  expect(shownNotes("a")).toContain("Said while nobody looked");
  expect(asked()).toEqual({ open: paths.length, run: 1 });
});
