// @vitest-environment jsdom
// edit an element on the fly in the Mock-ups design (edit-element design, every open question at
// the mock-up's default). The live board stands in for the review host: it reports what the page's
// engine would (an inspect report) and renders the phone's on-board bar it is given.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { DesignRunView, type DesignRunHeader, type DesignRunViewProps } from "./DesignRunView";
import type { DesignRunManifest } from "./designRunModel";
import { clearDrafts, type ElementInfo } from "../elementEdit/elementEditModel";
import type { MockupHeaderState } from "../mockupHeader";

type EditProp = { edit: { on: true; ops: { id: string; kind: string }[]; select: { serial: number; selector?: string; key?: string } | null } | null;
  onInspect: (info: ElementInfo | null, failed: string[]) => void; editBar?: { node: React.ReactNode } | null } | null;
const live = vi.hoisted(() => ({ props: null as null | { path: string; elementEdit?: EditProp; onHeaderChange?: (h: unknown) => void } }));
const host = vi.hoisted(() => ({ sendToOwner: null as unknown }));
vi.mock("../useMockupOwner", () => ({ useMockupRecipients: () => ({ project: null, standalone: false, delivery: null }) }));
vi.mock("../MockupReviewHost", async () => {
  const React = await import("react");
  return {
    MockupReviewHost: (props: { path: string; elementEdit?: EditProp; onHeaderChange?: (h: unknown) => void }) => {
      live.props = props;
      const report = props.onHeaderChange;
      React.useEffect(() => {
        report?.({
          versions: [], version: 1, sourceHash: "shown", openNotes: 0, notesOpen: false, editingText: false, canvasMode: "look", zoom: 1, fitZoom: true,
          ownerLabel: "Orator", operatorName: "Director", sendToOwner: host.sendToOwner as MockupHeaderState["sendToOwner"],
          onVersionChange: () => undefined, onSelectLook: () => undefined, onSelectNote: () => undefined, onToggleEditText: () => undefined,
          onToggleNotes: () => undefined, onZoomOut: () => undefined, onZoomIn: () => undefined, onZoomReset: () => undefined, onZoomFit: () => undefined,
        } satisfies MockupHeaderState);
      }, [report]);
      return (
        <div data-testid="live-board" data-path={props.path} data-edit={props.elementEdit?.edit ? "on" : "off"}>
          {props.elementEdit?.editBar?.node ?? null}
        </div>
      );
    },
  };
});
const runtimeFixture = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => runtimeFixture.runtime,
}));
vi.mock("../MobileMockupFrame", () => ({ MobileMockupFrame: () => null }));
vi.mock("./boardPreviews", () => ({
  BoardPreviewRenderer: () => null,
  previewKey: (path: string) => path,
  useBoardPreview: () => ({ src: "data:image/png;base64,", failed: false, pageHeight: 850 }),
}));

const root = "/work/integrations-mockups";
const secondRevision = `${root}/integrations-v2.html`;
const page = (entry: string) => ["desktop", "phone"].map((viewport) => ({ screen: "page", state: "default", viewport, entry }));
const baseRun: DesignRunManifest = {
  schema: "lens.design-run", version: 1, generation: 1, id: "folder-int", title: "integrations-mockups", ticket: null,
  screens: [{ id: "page", label: "Page", icon: "LayoutTemplate", states: [{ id: "default", label: "Default" }] }],
  viewports: [{ id: "desktop", kind: "desktop", width: 1360, height: 850 }, { id: "phone", kind: "phone", width: 390, height: 844 }],
  directions: [{ id: "dir-integrations", letter: "A", name: "Integrations" }],
  revisions: [
    { id: "integrations-v1", label: "A1", direction: "dir-integrations", title: "First pass", parent: null, files: { "integrations-v1.html": "x" }, boards: page("integrations-v1.html") },
    { id: "integrations-v2", label: "A2", direction: "dir-integrations", title: "Visual pass", parent: "integrations-v1", files: { "integrations-v2.html": "y" }, boards: page("integrations-v2.html") },
  ],
  order: ["integrations-v1", "integrations-v2"],
  default: { revision: "integrations-v2", screen: "page", state: "default", viewport: "desktop" },
};
const withEdit: DesignRunManifest = {
  ...baseRun, generation: 2,
  revisions: [...baseRun.revisions, {
    id: "integrations-v2-edit-1", label: "A2e1", direction: "dir-integrations", title: "edit 1", parent: "integrations-v2",
    files: { "integrations-v2-edit-1.html": "z" }, boards: page("integrations-v2-edit-1.html"), edit: { of: "integrations-v2", number: 1, changes: 2, by: "Director" },
  }],
  order: [...baseRun.order, "integrations-v2-edit-1"],
};

const sync: ElementInfo = {
  selector: "main#app > section.box:nth-of-type(4) > div.row.service:nth-of-type(1) > div.actions:nth-of-type(3) > button:nth-of-type(1)",
  key: "element:2.5.0.2.0", tag: "button", name: "Sync now", quote: "Sync now", size: [118, 40], rect: [0.6, 0.5, 0.1, 0.04],
  crumbs: [{ name: "Page", selector: "body" }, { name: "Buttons", selector: "main#app > section.box:nth-of-type(4) > div.row.service:nth-of-type(1) > div.actions:nth-of-type(3)" },
    { name: "Sync now", selector: "main#app > section.box:nth-of-type(4) > div.row.service:nth-of-type(1) > div.actions:nth-of-type(3) > button:nth-of-type(1)" }],
  parent: "main#app > section.box:nth-of-type(4) > div.row.service:nth-of-type(1) > div.actions:nth-of-type(3)", firstChild: null,
  text: "Sync now", icons: 1, children: [], childCount: 0, fontSize: 14, width: { mode: "auto", px: 118 }, height: { mode: "auto", px: 40 },
  // lens-style-allow: a mock-up page's own colours (test data)
  color: { value: "#ffffff", token: null }, fill: { value: "#121212", token: "--lens-bg-tertiary" },
  padding: [9, 13, 9, 13], margin: [0, 0, 0, 0], gap: null, group: false, index: 0, siblings: 2, parentName: "Buttons",
  // lens-style-allow: a mock-up page's own colours (test data)
  palette: { fills: [{ name: "--jira-primary", value: "#2c2c2c", token: "--jira-primary" }], texts: [], sizes: [12, 14, 16] },
};

const jsdomModule = "jsdom";
const PAGE = "<html><body><main id=\"app\"></main><script>render()</script></body></html>";
function fakeRuntime() {
  const disk = { kept: PAGE, keptHash: "shown", now: PAGE, nowHash: "sha256:shown" };
  const writes: { copyPath?: string | null; sourcePath: string; text: string }[] = [];
  const append = vi.fn(async () => ({}));
  const close = vi.fn(async () => ({}));
  runtimeFixture.runtime = {
    workspace: {
      readTree: vi.fn(async () => ({ path: root, updated_at: 0, root: { name: "integrations-mockups", path: root, is_dir: true, children:
        ["integrations-v1.html", "integrations-v2.html", "integrations-v2.html.review.json"].map((name) => ({ name, path: `${root}/${name}`, is_dir: false })) } })),
      readFile: vi.fn(async (path: string) => ({ path, contents: disk.now, binary: false, content_hash: disk.nowHash })),
      saveBinaryFileCopy: vi.fn(async (input: { sourcePath: string; copyPath?: string | null; bytes: Uint8Array }) => {
        writes.push({ sourcePath: input.sourcePath, copyPath: input.copyPath, text: new TextDecoder().decode(input.bytes) });
        return { path: input.copyPath, status: "saved", message: null };
      }),
    },
    comments: {
      append, closeThread: close, reopenThread: vi.fn(),
      review: { content: vi.fn(async () => ({ data_url: `data:text/html;base64,${btoa(disk.kept)}`, source_hash: disk.keptHash })), open: vi.fn(async (path: string) => path === secondRevision ? {
        path, versions: [{ number: 1 }], suggestions: [], marks: [{
          number: 2, thread: { id: "t2", state: "open" }, version: 1, page: 1, rect: [0.6, 0.5, 0.2, 0.04], sent: true, quote: "Sync now Configure",
          key: "element:2.5.0.2", entries: [{ author: { type: "user", id: "user", label: "Director" }, body: "Sync now and Configure are too close together." }],
        }],
      } : { path, versions: [{ number: 1 }], suggestions: [], marks: [] }) },
    },
  };
  return { writes, append, close, files: disk };
}

function setup(width = 1280, overrides: Partial<DesignRunViewProps> = {}) {
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(760);
  const disk = fakeRuntime();
  const onSelectionChange = vi.fn();
  const onRunRefresh = vi.fn();
  const props: DesignRunViewProps = {
    run: baseRun, root, manifestPath: `${root}/design-run.json`, target: null, lastSelection: null,
    onSelectionChange, mode: "canvas", onModeChange: () => undefined, onRunRefresh, ...overrides,
  };
  let setRun: (run: DesignRunManifest) => void = () => undefined;
  function Pane() {
    const [h, setH] = useState<DesignRunHeader | null>(null);
    const [run, setRunState] = useState(props.run);
    setRun = setRunState;
    return (
      <>
        {h ? <button type="button" aria-label="Notes" aria-pressed={h.notesOpen} onClick={h.onToggleNotes} /> : null}
        <DesignRunView {...props} run={run} onHeaderChange={setH} />
      </>
    );
  }
  const view = render(<Pane />);
  return { ...view, ...disk, onSelectionChange, onRunRefresh, setRun: (run: DesignRunManifest) => act(() => setRun(run)) };
}

const edit = () => live.props?.elementEdit ?? null;
const inspect = (info: ElementInfo | null, failed: string[] = []) => act(() => edit()!.onInspect(info, failed));
const startEdit = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  await waitFor(() => expect(edit()?.edit?.on).toBe(true));
};

beforeEach(() => {
  live.props = null;
  host.sendToOwner = vi.fn(async () => "Orator");
});
afterEach(() => {
  cleanup();
  clearDrafts();
  runtimeFixture.runtime = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Edit an element", () => {
  it("selects from the page: hover/click in the guest reports the element, the inspector replaces Notes, Parent selects up", async () => {
    setup();
    await startEdit();
    // Nothing selected yet: how to start.
    expect(screen.getByRole("complementary", { name: "Edit" }).textContent).toContain("Select an element to edit");
    // The notes fold to their rail beside it.
    expect(document.querySelector(".dr-notes.dr-rail")).toBeTruthy();
    inspect(sync);
    const panel = screen.getByRole("complementary", { name: "Edit element" });
    expect(within(panel).getByText("Sync now", { selector: "b" })).toBeTruthy();
    expect(panel.querySelector(".ee-elname small")?.textContent).toBe("118 × 40");
    expect(within(panel).getByRole("navigation", { name: "Path" }).textContent).toContain("Buttons");
    fireEvent.click(within(panel).getByRole("button", { name: "Parent" }));
    expect(edit()!.edit!.select).toMatchObject({ selector: sync.parent });
    // Electron applies a select request only with a whole-number serial.
    expect(Number.isInteger(edit()!.edit!.select!.serial)).toBe(true);
    fireEvent.click(within(panel).getByRole("button", { name: "Buttons" }));
    expect(edit()!.edit!.select).toMatchObject({ selector: sync.crumbs[1]!.selector });
  });

  it("selects from a docked note: Edit element turns Edit on, selects the noted element and pins the note", async () => {
    setup();
    await screen.findAllByRole("button", { name: /^Note \d$/ });
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit element of note 2" }));
    await waitFor(() => expect(edit()?.edit?.select).toMatchObject({ key: "element:2.5.0.2" }));
    inspect({ ...sync, selector: sync.parent!, key: "element:2.5.0.2", tag: "div", name: "Buttons", text: null, group: true, gap: 8, children: ["Sync now", "Configure"] });
    const panel = screen.getByRole("complementary", { name: "Edit element" });
    expect(within(panel).getByText("From note #2")).toBeTruthy();
    expect(within(panel).getByText("Sync now and Configure are too close together.")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "More space between items" }));
    expect(edit()!.edit!.ops).toEqual([{ id: expect.any(String), kind: "style", selector: sync.parent, set: { gap: "12px" } }]);
  });

  it("live preview: numbered changes in an Unsaved bar; undo (crossed out), redo, revert one, and discard after asking", async () => {
    setup();
    await startEdit();
    inspect(sync);
    fireEvent.change(screen.getByRole("textbox", { name: "Text" }), { target: { value: "Sync all" } });
    fireEvent.click(screen.getByRole("button", { name: "Jira primary" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.getByText("Unsaved: 3 changes")).toBeTruthy();
    expect(edit()!.edit!.ops.map((o) => o.kind)).toEqual(["text", "style", "remove"]);
    fireEvent.click(screen.getByRole("button", { name: /Show/ }));
    expect(screen.getByText("Text changed to “Sync all”")).toBeTruthy();
    expect(screen.getByText("Fill Lens bg tertiary → Jira primary")).toBeTruthy();
    // Ctrl+Z: the removal is undone, listed crossed out until a new change.
    fireEvent.keyDown(screen.getByTestId("design-run"), { key: "z", ctrlKey: true });
    expect(screen.getByText("Unsaved: 2 changes")).toBeTruthy();
    expect(document.querySelector(".ee-dlist-rows li.is-undone")?.textContent).toContain("undone, Redo brings it back");
    expect(edit()!.edit!.ops.map((o) => o.kind)).toEqual(["text", "style"]);
    fireEvent.click(document.querySelector<HTMLElement>(".ee-dlist-rows li.is-undone button")!);
    expect(edit()!.edit!.ops.map((o) => o.kind)).toEqual(["text", "style", "remove"]);
    // Revert one on its own.
    fireEvent.click(screen.getByRole("button", { name: "Revert change 2" }));
    expect(edit()!.edit!.ops.map((o) => o.kind)).toEqual(["text", "remove"]);
    // Discard asks first.
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByRole("alertdialog", { name: "Discard 2 unsaved changes?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(edit()!.edit!.ops).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.click(document.querySelector<HTMLElement>('[data-act="confirm-discard"]')!);
    expect(edit()!.edit!.ops).toEqual([]);
    expect(screen.queryByText(/^Unsaved:/)).toBeNull();
  });

  it("Save writes <stem>-edit-1.html and its edits.json beside the reviewed file, shows it as edit 1 under v2, and Send builds one message", async () => {
    const { writes, onRunRefresh, onSelectionChange, setRun, append, close } = setup();
    await screen.findAllByRole("button", { name: /^Note \d$/ });
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit element of note 2" }));
    inspect({ ...sync, selector: sync.parent!, key: "element:2.5.0.2", tag: "div", name: "Buttons", text: null, group: true, gap: 8, children: ["Sync now", "Configure"] });
    fireEvent.click(screen.getByRole("button", { name: "More space between items" }));
    fireEvent.click(document.querySelector<HTMLElement>('[data-act="save-edits"]')!);
    const sheet = screen.getByRole("dialog", { name: "Save as new version" });
    expect(within(sheet).getByText("integrations-v2-edit-1.html")).toBeTruthy();
    expect(within(sheet).getByText("integrations-v2-edit-1.html.edits.json")).toBeTruthy();
    expect(within(sheet).getByText("integrations-v2.html")).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(sheet).getByRole("button", { name: "Save as new version" }));
    });
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes.map((w) => w.copyPath)).toEqual([`${root}/integrations-v2-edit-1.html`, `${root}/integrations-v2-edit-1.html.edits.json`]);
    expect(writes.every((w) => w.sourcePath === secondRevision && w.copyPath !== secondRevision)).toBe(true);
    expect(JSON.parse(writes[1]!.text).operations[0]).toMatchObject({ kind: "style", selector: sync.parent, before: { gap: "8px" }, after: { gap: "12px" }, note: { number: 2 } });
    expect(onRunRefresh).toHaveBeenCalled();
    await screen.findByText("Saved as integrations-v2-edit-1.html");
    // The run reads the folder again: the new file is "edit 1" under revision 2, and the board switches to it.
    setRun(withEdit);
    const row = await screen.findByRole("button", { name: /edit 1/ });
    expect(row.textContent).toContain("e1");
    expect(row.textContent).toContain("2 changes · Director");
    expect(row.textContent).toContain("New");
    await waitFor(() => expect(onSelectionChange).toHaveBeenLastCalledWith(expect.objectContaining({ revision: "integrations-v2-edit-1" })));
    // Send: one message to the owner, then the note is marked answered.
    fireEvent.click(document.querySelector<HTMLElement>('[data-act="send-edits"]')!);
    const send = screen.getByRole("dialog", { name: "Send to @Orator" });
    expect(within(send).getByText(/change the space between them|Space between 8 → 12 px/i)).toBeTruthy();
    fireEvent.change(within(send).getByRole("textbox", { name: "Add a line" }), { target: { value: "Keep the gap on the phone layout too." } });
    await act(async () => {
      fireEvent.click(within(send).getByRole("button", { name: "Send" }));
    });
    const sent = host.sendToOwner as ReturnType<typeof vi.fn>;
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    const [text, key] = sent.mock.calls[0]!;
    expect(key).toMatch(/^lens-mockup-edit:integrations-v2-edit-1\.html:[a-z0-9]+$/);
    expect(key.length).toBeLessThanOrEqual(128);
    expect(text).toContain(`Reviewed file, unchanged: ${secondRevision}`);
    expect(text).toContain(`Edited copy: ${root}/integrations-v2-edit-1.html`);
    expect(text).toContain(`Change set: ${root}/integrations-v2-edit-1.html.edits.json`);
    expect(text).toContain(`1. Sync now and Configure: change the space between them from 8 to 12 px. This answers note #2`);
    expect(text).toContain(`   ${sync.parent} · key element:2.5.0.2`);
    expect(text).toContain("Made in the desktop view (1360 px).");
    expect(text).toContain('Director adds: "Keep the gap on the phone layout too."');
    await waitFor(() => expect(append).toHaveBeenCalledWith("t2", expect.objectContaining({ body: "Answered by integrations-v2-edit-1.html (edit 1)." })));
    expect(close).toHaveBeenCalledWith("t2");
    expect((await screen.findAllByText("Sent to @Orator")).length).toBeGreaterThan(0);
  });

  it("Save puts the changes on the page they were made on, though the file has other content by now", async () => {
    const { writes, files, setRun } = setup();
    const row = (first: string) => `<div class="row service"><div></div><div></div><div class="actions"><button>${first}</button><button>Configure</button></div></div>`;
    const page = (...rows: string[]) => `<html><body><main id="app">${rows.map((r) => `<section class="box">${r}</section>`).join("")}</main></body></html>`;
    files.kept = page("", "", "", row("Sync now"));
    // The same place in the newer page is another button.
    files.now = page("", "", "", row("Delete all"), row("Sync now"));
    files.nowHash = "sha256:newer";
    await startEdit();
    inspect(sync);
    fireEvent.change(screen.getByRole("textbox", { name: "Text" }), { target: { value: "Sync all" } });
    setRun({ ...baseRun, generation: 2 });
    const save = async () => {
      fireEvent.click(document.querySelector<HTMLElement>('[data-act="save-edits"]')!);
      await act(async () => { fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save as new version" })); });
    };
    // Without that page nothing is written and the change is kept.
    files.keptHash = "another";
    await save();
    await screen.findByText(/Not saved: Lens could not read the page as you saw it/);
    expect(writes).toEqual([]);
    expect(screen.getByText("Unsaved: 1 change")).toBeTruthy();
    expect(edit()!.edit!.ops).toHaveLength(1);
    files.keptHash = "shown";
    await save();
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes.map((w) => w.copyPath)).not.toContain(secondRevision);
    // The saved page as it opens, with its own script run (no @types/jsdom in this repo).
    const { JSDOM } = await import(/* @vite-ignore */ jsdomModule);
    const { window: opened } = new JSDOM(writes[0]!.text, { runScripts: "dangerously" }) as { window: Window };
    await new Promise((resolve) => opened.setTimeout(resolve, 30));
    expect([...opened.document.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Sync all", "Configure"]);
    await screen.findByText(/integrations-v2\.html itself has changed since; that is not in it/);
  });

  it("unsaved changes survive the pane closing as a draft, with a badge to come back to them", async () => {
    const first = setup();
    await startEdit();
    inspect(sync);
    fireEvent.change(screen.getByRole("textbox", { name: "Text" }), { target: { value: "Sync all" } });
    first.unmount();
    live.props = null;
    setup();
    await screen.findByLabelText("Edit");
    // Look: the board shows the reviewed file; the draft waits.
    const badge = await screen.findByRole("button", { name: /Draft: 1 change/ });
    fireEvent.click(badge);
    await waitFor(() => expect(edit()?.edit?.ops).toEqual([{ id: expect.any(String), kind: "text", selector: sync.selector, text: "Sync all" }]));
    expect(screen.getByText("Unsaved: 1 change")).toBeTruthy();
  });

  it("phone: a tap selects, a small bar offers Edit, Parent, Duplicate and Remove, and Edit opens the sheet with section chips", async () => {
    document.documentElement.setAttribute("data-lens-mobile", "");
    try {
      setup(390, { lastSelection: { revision: "integrations-v2", screen: "page", state: "default", viewport: "phone" } });
      await startEdit();
      expect(screen.getByText("Tap an element to edit it")).toBeTruthy();
      // No docked panel on the phone.
      expect(screen.queryByRole("complementary", { name: /Edit/ })).toBeNull();
      inspect(sync);
      const bar = screen.getByRole("toolbar", { name: "Edit element" });
      expect(within(bar).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Edit", "Parent", "Duplicate", "Remove"]);
      fireEvent.click(within(bar).getByRole("button", { name: "Edit" }));
      const sheet = screen.getByRole("dialog", { name: "Edit element" });
      expect(within(sheet).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Text", "Size", "Colour", "Spacing", "Arrange"]);
      expect(within(sheet).getByRole("textbox", { name: "Text" })).toBeTruthy();
      fireEvent.click(within(sheet).getByRole("tab", { name: "Colour" }));
      fireEvent.click(within(sheet).getByRole("button", { name: "Jira primary" }));
      expect(edit()!.edit!.ops.map((o) => o.kind)).toEqual(["style"]);
      expect(within(sheet).getByText("1 unsaved")).toBeTruthy();
      // 44 px targets: the sheet's icon buttons and steppers use the phone sizes.
      expect(sheet.querySelectorAll(".ee-ic44").length).toBeGreaterThanOrEqual(3);
      fireEvent.click(within(sheet).getByRole("button", { name: /1 unsaved/ }));
      const list = screen.getByRole("dialog", { name: "Unsaved changes" });
      expect(within(list).getByText("Fill Lens bg tertiary → Jira primary")).toBeTruthy();
      expect(within(list).getByRole("button", { name: "Save as new version" })).toBeTruthy();
    } finally {
      document.documentElement.removeAttribute("data-lens-mobile");
    }
  });
});
