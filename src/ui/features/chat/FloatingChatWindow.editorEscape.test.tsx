// @vitest-environment jsdom
// Escape between the real floating chat window (its capture-phase listener),
// a real Lens editor with the real vim library, and the real Escape
// coordinator (the window's bubble-phase fallback that exits a takeover).
// Only the chat's data and panels, and the coordinator's routing, are stubbed.
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

// Stable stand-ins (the window's effects depend on their identity).
const stubs = vi.hoisted(() => ({
  runtime: {
    projects: { get: async () => ({ sessions: [] }) },
    events: { subscribe: async () => () => {} },
  },
  pane: { core: { lifecycle: { inFlight: false } } },
  wiki: {},
}));
vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntime: () => stubs.runtime,
}));
vi.mock("@/stores/session/chatPanes/useEgregoreSessionChatPane", () => ({
  useEgregoreSessionChatPane: () => stubs.pane,
}));
vi.mock("./conciergeWikiLinks", () => ({ useConciergeWikiMarkdown: () => stubs.wiki }));
vi.mock("./ChatPanel", () => ({ ChatPanel: () => null }));
vi.mock("./composer/ComposerInput", () => ({ ComposerInput: () => null }));
// The takeover the coordinator would exit (Coding Mode, say).
const takeover = vi.hoisted(() => ({ active: "coding" as string | null, exits: 0 }));
vi.mock("@/ui/workbench/routing", () => ({
  activeWorkbenchViewIdFromSnapshot: () => takeover.active,
  requestWorkbenchViewDeactivation: () => {
    takeover.exits += 1;
  },
}));

import { Vim, getCM } from "@replit/codemirror-vim";
import CodeMirrorViewer from "@/ui/features/editor/CodeMirrorViewer";
import { buildEscapeCoordinator } from "@/ui/workbench/overlays/escapeCoordinator";
import { FloatingChatWindow } from "./FloatingChatWindow";

const TARGET = {
  id: "s1",
  kind: "fleet" as const,
  profileName: null,
  projectId: null,
  projectName: null,
  provider: null,
  running: false,
  title: "A session",
};
let closes = 0;
let stopCoordinator = () => {};

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});
beforeEach(() => {
  closes = 0;
  takeover.active = "coding";
  takeover.exits = 0;
  stopCoordinator = buildEscapeCoordinator(window);
});
afterEach(() => {
  stopCoordinator();
  cleanup();
  window.localStorage.clear();
  Vim.resetVimGlobalState_();
});

function prefs(editorPreview: boolean, editorVim: boolean) {
  window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorPreview, editorVim }));
}

function Workbench() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button">Outside</button>
      <CodeMirrorViewer contents="one two" editable onChange={() => {}} path="/w/a.md" />
      {open ? (
        <FloatingChatWindow
          target={TARGET}
          onClose={() => {
            closes += 1;
            setOpen(false);
          }}
          onDockRight={() => {}}
          onPromote={() => {}}
        />
      ) : null}
    </>
  );
}

const floatOpen = () => document.querySelector(".lens-floating-chat-window") !== null;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
async function mount() {
  const { container } = render(<Workbench />);
  await settle();
  const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  return { view, content: view.contentDOM };
}
const escape = (target: Element, init: KeyboardEventInit = {}) => {
  let notPrevented = true;
  act(() => {
    notPrevented = fireEvent.keyDown(target, { key: "Escape", code: "Escape", ...init });
  });
  return notPrevented;
};
const insertMode = (view: EditorView) =>
  (getCM(view) as never as { state: { vim: { insertMode: boolean } } }).state.vim.insertMode;

describe("floating chat + vim editor + Escape coordinator (preview on)", () => {
  it("Insert -> Normal leaves the chat and the takeover; the next unused Escape closes only the chat; then the host exits", async () => {
    prefs(true, true);
    const { view, content } = await mount();
    expect(getCM(view)).not.toBeNull();
    act(() => {
      fireEvent.keyDown(content, { key: "i" });
    });
    expect(insertMode(view)).toBe(true);

    expect(escape(content)).toBe(false);
    expect(insertMode(view)).toBe(false);
    expect(floatOpen()).toBe(true);
    expect(closes).toBe(0);
    expect(takeover.exits).toBe(0);

    escape(content);
    expect(closes).toBe(1);
    expect(floatOpen()).toBe(false);
    expect(takeover.exits).toBe(0);

    escape(content);
    expect(closes).toBe(1);
    expect(takeover.exits).toBe(1);
  });

  it("vim off, preview on: Escape with a selection only collapses it; with none, it closes the chat once", async () => {
    prefs(true, false);
    const { view, content } = await mount();
    act(() => view.dispatch({ selection: { anchor: 0, head: 3 } }));
    expect(escape(content)).toBe(false);
    expect(view.state.selection.main.empty).toBe(true);
    expect(floatOpen()).toBe(true);
    expect(takeover.exits).toBe(0);

    escape(content);
    expect(closes).toBe(1);
    expect(takeover.exits).toBe(0);
  });

  it("an Escape that ends an IME composition goes to the IME: no close, no exit; the next Escape outside works as today", async () => {
    prefs(true, true);
    const { content } = await mount();
    escape(content, { isComposing: true });
    expect(floatOpen()).toBe(true);
    expect(takeover.exits).toBe(0);
    await settle();
    escape(screen.getByRole("button", { name: "Outside" }));
    expect(closes).toBe(1);
    expect(takeover.exits).toBe(0);
  });

  it("an outside control: unchanged (the chat's capture listener closes it before anything else sees the key)", async () => {
    prefs(true, true);
    const { content } = await mount();
    const editorSaw = vi.fn();
    content.addEventListener("keydown", editorSaw);
    expect(escape(screen.getByRole("button", { name: "Outside" }))).toBe(false);
    expect(closes).toBe(1);
    expect(takeover.exits).toBe(0);
    expect(editorSaw).not.toHaveBeenCalled();
  });
});

describe("composition keys never reach the host actions (preview on, vim off or not yet loaded)", () => {
  it("a composing Escape, no selection: not canceled, the chat stays, the takeover stays", async () => {
    prefs(true, false);
    const { content } = await mount();
    expect(escape(content, { isComposing: true })).toBe(true);
    expect(escape(content, { keyCode: 229 })).toBe(true);
    expect(floatOpen()).toBe(true);
    expect(closes).toBe(0);
    expect(takeover.exits).toBe(0);
    await settle();
    // An ordinary Escape afterwards still closes the chat once.
    escape(content);
    expect(closes).toBe(1);
    expect(takeover.exits).toBe(0);
  });
});

describe("preview off: editor scope is always on", () => {
  it("the editor still sees Escape first to collapse its selection before closing the chat", async () => {
    prefs(false, false);
    const { view, content } = await mount();
    expect(content.closest("[data-lens-editor-scope]")).not.toBeNull();
    act(() => view.dispatch({ selection: { anchor: 0, head: 3 } }));
    expect(escape(content)).toBe(false);
    expect(view.state.selection.main.empty).toBe(true);
    expect(closes).toBe(0);
    expect(floatOpen()).toBe(true);
    expect(takeover.exits).toBe(0);

    escape(content);
    expect(closes).toBe(1);
    expect(takeover.exits).toBe(0);
  });
});
