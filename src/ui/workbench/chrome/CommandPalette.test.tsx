// @vitest-environment jsdom
/**
 * Tests for CommandPalette navigation rerouting.
 *
 * Verifies that:
 *  - Selecting an app-page command calls navigation.to() with the correct ViewRef
 *    and does NOT call openContributionPane directly.
 *  - Selecting a session calls navigation.to({ kind:"session", sessionId }).
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, fireEvent, act } from "@testing-library/react";
import React from "react";

// ── mock port hooks ────────────────────────────────────────────────────────────

const {
  buildFeatures,
  mockFireUserAction,
  mockListSessions,
  mockNewChat,
  mockOpenContributionPane,
  mockProfiles,
  mockSelectSession,
  mockSurfaceUserActionError,
  mockTo,
  stableSession,
} = vi.hoisted(() => {
  const session = {
    id: "s9",
    title: "Test Session",
    provider: "test",
    scaffolds: [],
    created_at: 0,
    updated_at: 1,
    is_current: false,
  };
  return {
    buildFeatures: { egregoreChatEnabled: true, paneSplittingEnabled: true },
    mockFireUserAction: vi.fn((action: () => Promise<unknown> | unknown) => {
      void action();
    }),
    mockListSessions: vi.fn(async () => [session]),
    mockNewChat: vi.fn(),
    mockProfiles: [] as Array<{ id: string; name: string; provider: string; origin: string }>,
    mockOpenContributionPane: vi.fn(),
    mockSelectSession: vi.fn(),
    mockSurfaceUserActionError: vi.fn(),
    mockTo: vi.fn(),
    stableSession: session,
  };
});

vi.mock("@/lib/buildFeatures", () => buildFeatures);

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    sessionId: "current-session",
    selectSession: mockSelectSession,
    newChat: mockNewChat,
  }),
}));

vi.mock("@/stores/ai/profiles", () => ({
  useProfilePort: () => ({
    profiles: mockProfiles,
    activeProfile: null,
    switchProfile: vi.fn(),
  }),
}));

// Stable archive port — must not be recreated on every render to avoid
// the [archivePort] dep re-triggering the listSessions useEffect in a loop.
const stableArchivePort = {
  listSessions: () => mockListSessions(),
};

vi.mock("@/stores/session/sessionArchive", () => ({
  useSessionArchivePort: () => stableArchivePort,
}));

vi.mock("@/stores/workbench/appChrome", () => ({
  useSettings: () => ({}),
  reapplyPersistedTheme: vi.fn(),
}));

vi.mock("@/stores/userActions", () => ({
  fireUserAction: mockFireUserAction,
  surfaceUserActionError: mockSurfaceUserActionError,
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => ({
    themes: {
      list: async () => [],
    },
  }),
}));

vi.mock("@/stores/workbench/windows", () => ({
  usePaneNavigation: () => ({
    openContributionPane: mockOpenContributionPane,
  }),
}));

vi.mock("@/stores/workbench/layout", () => ({ useLayoutPort: () => ({}), useLayoutPortOptional: () => ({}) }));

vi.mock("@/ui/design/primitives", () => ({
  Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
    (props, ref) => React.createElement("input", { ...props, ref }),
  ),
}));

// ── mock useNavigation ─────────────────────────────────────────────────────────

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({
    to: mockTo,
    record: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    reconcile: vi.fn(),
    canGoBack: false,
    canGoForward: false,
    marketplaceNav: { activePage: null, canGoBack: false, canGoForward: false },
  }),
}));

// ── import AFTER mocks ─────────────────────────────────────────────────────────

import type { LayoutPort } from "@/ports";
import { createDefaultLayout, createIdFactory, openSurface } from "@/ui/workbench/protocol";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { __resetOverlaysForTest, useOverlays } from "@/stores/workbench/overlays/overlayStore";
import { registerOverlay } from "@/ui/workbench/overlays/overlayRegistry";
import { useCommandPaletteHotkey } from "./useCommandPaletteHotkey";
import { CommandPalette } from "./CommandPalette";
import { OverlayHost } from "../overlays/OverlayHost";
import {
  __resetPaletteStoreForTest,
  registerPaletteItemSource,
} from "@/stores/palette";

afterEach(() => {
  cleanup();
  buildFeatures.egregoreChatEnabled = true;
  mockProfiles.length = 0;
  __resetPaletteStoreForTest();
});

// jsdom stubs for missing browser APIs
beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  // Stub rAF so act() can drain without hanging
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { fn(0); return 0; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.clearAllMocks();
  mockListSessions.mockResolvedValue([stableSession]);
});

// ── tests ──────────────────────────────────────────────────────────────────────

const overlayRef = { kind: "command-palette" as const };
const closeMock = vi.fn();

it("returns focus to the editor when Escape dismisses the command palette", () => {
  registerOverlay("command-palette", CommandPalette, { escape: true, backdrop: true });
  function Harness() {
    useCommandPaletteHotkey();
    return (
      <>
        <div contentEditable tabIndex={0} aria-label="Editor" data-lens-editor-scope />
        <OverlayHost />
      </>
    );
  }
  render(<Harness />);
  const editor = screen.getByLabelText("Editor");
  editor.focus();
  fireEvent.keyDown(editor, { key: "k", ctrlKey: true });
  const input = screen.getByTestId("palette-input");
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByTestId("palette-input")).toBeNull();
  expect(document.activeElement).toBe(editor);
});

describe("CommandPalette app-page navigation", () => {
  it("calls navigation.to with app-page ref when Extensions is opened", () => {
    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));

    const item = screen
      .getAllByTestId("palette-item")
      .find((el) => el.textContent?.includes("Open Plugins"));

    expect(item).toBeDefined();
    fireEvent.click(item!);

    expect(mockTo).toHaveBeenCalledWith({ kind: "app-page", page: "extensions" });
    expect(mockOpenContributionPane).not.toHaveBeenCalled();
  });

  it("calls navigation.to with marketplace ref when Profiles is opened", () => {
    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));

    const item = screen
      .getAllByTestId("palette-item")
      .find((el) => el.textContent?.includes("Open Profiles"));

    expect(item).toBeDefined();
    fireEvent.click(item!);

    expect(mockTo).toHaveBeenCalledWith({
      kind: "marketplace",
      page: "profiles",
      subView: { kind: "catalog" },
    });
    expect(mockOpenContributionPane).not.toHaveBeenCalled();
  });
});

describe("CommandPalette session navigation", () => {
  it("starts a new conversation by keyboard when Egregore chat is enabled", () => {
    render(<CommandPalette close={closeMock} overlayRef={overlayRef} />);
    const input = screen.getByTestId("palette-input");
    fireEvent.change(input, { target: { value: "New conversation" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockNewChat).toHaveBeenCalledOnce();
  });

  it("omits native chat commands and archive reads but keeps contributed conversations", () => {
    buildFeatures.egregoreChatEnabled = false;
    const open = vi.fn();
    registerPaletteItemSource("lens.nexus", {
      getSnapshot: () => [{ id: "agent:scout", kind: "person", label: "scout", run: open }],
      subscribe: () => () => {},
    });
    render(<CommandPalette close={closeMock} overlayRef={overlayRef} />);
    const input = screen.getByTestId("palette-input");
    expect(mockListSessions).not.toHaveBeenCalled();
    expect(input.getAttribute("placeholder")).not.toContain("session");
    expect(screen.queryByText("New conversation")).toBeNull();
    expect(screen.queryByText(/Open session:/)).toBeNull();
    fireEvent.change(input, { target: { value: "scout" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(open).toHaveBeenCalledOnce();
    expect(mockNewChat).not.toHaveBeenCalled();
  });

  it("records a session navigation when a session palette item is chosen", async () => {
    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));

    // Flush the async listSessions Promise — tick the microtask queue.
    // The archivePort mock resolves in one microtask; React batches the
    // resulting setSessions call into a single synchronous flush.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const sessionItem = screen
      .getAllByTestId("palette-item")
      .find((el) => el.textContent?.includes("Open session"));

    expect(sessionItem).toBeDefined();
    fireEvent.click(sessionItem!);

    expect(mockTo).toHaveBeenCalledWith({ kind: "session", sessionId: "s9" });
  });

  it("does not call the legacy chat.selectSession directly from palette session jump", async () => {
    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));

    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const sessionItem = screen
      .getAllByTestId("palette-item")
      .find((el) => el.textContent?.includes("Open session"));

    fireEvent.click(sessionItem!);

    expect(mockSelectSession).not.toHaveBeenCalled();
  });
});

describe("CommandPalette error surfacing", () => {
  it("surfaces session-list failures instead of silently clearing the list", async () => {
    const error = new Error("archive unavailable");
    mockListSessions.mockRejectedValueOnce(error);

    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));

    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      error,
      expect.objectContaining({
        action: "sessions.list",
        area: "palette",
      }),
    );
  });

  it("wraps reload-themes in a surfaced user action", () => {
    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));

    const item = screen
      .getAllByTestId("palette-item")
      .find((el) => el.textContent?.includes("Reload themes"));

    expect(item).toBeDefined();
    fireEvent.click(item!);

    expect(mockFireUserAction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        action: "themes.reload",
        area: "palette",
      }),
    );
  });
});

it("gives the palette standalone keys and dispatches an explicit frame chord", () => {
  registerOverlay("command-palette", CommandPalette);
  const ids = createIdFactory();
  const first = openSurface(createDefaultLayout(ids), { kind: "logs", regionAffinity: "right" }, ids);
  const { state } = openSurface(first.state, { kind: "files", regionAffinity: "right" }, ids);
  const port = { state, closeSurface: vi.fn(), splitSurface: vi.fn(), floatSurface: vi.fn() } as unknown as LayoutPort;
  function Host() {
    useCommandPaletteHotkey();
    useSurfaceFrameHotkeys(port);
    const open = useOverlays().length > 0;
    return <>
      <section data-frame-shortcut-owner={first.surfaceId}><button>More for Logs</button></section>
      {open && <div data-overlay-kind="command-palette"><CommandPalette close={closeMock} overlayRef={overlayRef} /></div>}
    </>;
  }
  const view = render(<Host />);
  try {
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = view.container.querySelector<HTMLInputElement>('[data-testid="palette-input"]')!;
    input.focus();
    for (const key of ["w", "\\", "w"]) fireEvent.keyDown(input, { key, ctrlKey: true });
    expect(port.closeSurface).not.toHaveBeenCalled();
    expect(port.splitSurface).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: "k", ctrlKey: true });
    expect(view.container.querySelector("input")).toBeNull();
    const more = view.getByRole("button", { name: "More for Logs" });
    more.focus();
    fireEvent.keyDown(more, { key: "k", ctrlKey: true });
    fireEvent.keyDown(view.getByTestId("palette-input"), { key: "f", ctrlKey: true });
    expect(port.floatSurface).toHaveBeenCalledWith(first.surfaceId);
    expect(view.container.querySelector("input")).toBeNull();
  } finally {
    view.unmount();
    __resetOverlaysForTest();
  }
});

describe("CommandPalette contributed people and channels", () => {
  it("finds a contributed person by exact/fuzzy name, shows avatar + harness + state, and opens on Enter", () => {
    const openReviewer = vi.fn();
    const openRobin = vi.fn();
    const openGeneral = vi.fn();
    const refresh = vi.fn();

    registerPaletteItemSource("lens.nexus", {
      getSnapshot: () => [
        {
          id: "agent:scribe",
          kind: "person",
          label: "scribe",
          exactNames: ["scribe"],
          avatarSeed: "scribe",
          harness: { label: "Codex" },
          state: { label: "online", tone: "positive" },
          recentAt: 9_000,
          run: openRobin,
        },
        {
          id: "agent:scout",
          kind: "person",
          label: "scout",
          exactNames: ["scout"],
          avatarSeed: "scout",
          harness: { label: "Claude Code" },
          state: { label: "busy", tone: "positive" },
          recentAt: 1_000,
          run: openReviewer,
        },
        {
          id: "channel:general",
          kind: "channel",
          label: "#general",
          exactNames: ["general", "#general"],
          keywords: ["nexus", "#nexus", "channel"],
          hint: "Nexus",
          leadingGlyph: "hash",
          recentAt: 5_000,
          run: openGeneral,
        },
      ],
      subscribe: () => () => {},
      refresh,
    });

    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));
    expect(refresh).toHaveBeenCalledTimes(1);

    const input = screen.getByTestId("palette-input");

    // The shared prefix puts the more recent scribe first.
    fireEvent.change(input, { target: { value: "sc" } });
    const prefixItems = screen.getAllByTestId("palette-item");
    expect(prefixItems[0]!.textContent).toContain("scribe");
    expect(prefixItems[1]!.textContent).toContain("scout");

    // An exact match puts scout first with avatar SVG, harness, and state.
    fireEvent.change(input, { target: { value: "scout" } });
    const exactItems = screen.getAllByTestId("palette-item");
    expect(exactItems[0]!.textContent).toContain("scout");
    expect(exactItems[0]!.textContent).toContain("Claude Code");
    expect(exactItems[0]!.textContent).toContain("busy");
    expect(exactItems[0]!.querySelector("svg.lens-shell-palette-avatar")).not.toBeNull();

    // Enter closes the palette and opens scout's chat.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(openReviewer).toHaveBeenCalledTimes(1);
    expect(openRobin).not.toHaveBeenCalled();
  });

  it("finds channels via # prefix and opens them on Enter", () => {
    const openGeneral = vi.fn();
    registerPaletteItemSource("lens.nexus", {
      getSnapshot: () => [
        {
          id: "channel:general",
          kind: "channel",
          label: "#general",
          exactNames: ["general", "#general"],
          keywords: ["nexus", "#nexus", "channel"],
          hint: "Nexus",
          leadingGlyph: "hash",
          recentAt: 5_000,
          run: openGeneral,
        },
      ],
      subscribe: () => () => {},
    });

    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));
    const input = screen.getByTestId("palette-input");
    fireEvent.change(input, { target: { value: "#gen" } });

    const items = screen.getAllByTestId("palette-item");
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain("#general");
    expect(items[0]!.textContent).toContain("Nexus");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(openGeneral).toHaveBeenCalledTimes(1);
  });

  it("preserves explicit ArrowDown selection by stable item ID across live reranking", () => {
    const openRobin = vi.fn();
    const openReviewer = vi.fn();
    const listeners = new Set<() => void>();
    let rows = [
      {
        id: "agent:scribe",
        kind: "person" as const,
        label: "scribe",
        exactNames: ["scribe"],
        recentAt: 9_000,
        run: openRobin,
      },
      {
        id: "agent:scout",
        kind: "person" as const,
        label: "scout",
        exactNames: ["scout"],
        recentAt: 1_000,
        run: openReviewer,
      },
    ];

    registerPaletteItemSource("lens.nexus", {
      getSnapshot: () => rows,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });

    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));
    const input = screen.getByTestId("palette-input");
    fireEvent.change(input, { target: { value: "sc" } });

    // Scribe starts first and scout second.
    let items = screen.getAllByTestId("palette-item");
    expect(items.slice(0, 2).map((el) => el.textContent?.trim())).toEqual(["scribe", "scout"]);
    expect(items[0]!.getAttribute("data-active")).toBe("true");

    // ArrowDown explicitly selects scout (index 1).
    fireEvent.keyDown(input, { key: "ArrowDown" });
    items = screen.getAllByTestId("palette-item");
    expect(items[1]!.textContent?.trim()).toBe("scout");
    expect(items[1]!.getAttribute("data-active")).toBe("true");

    // Live activity moves scout to index 0.
    act(() => {
      rows = [
        { ...rows[0]!, recentAt: 9_000 },
        { ...rows[1]!, recentAt: 20_000 },
      ];
      for (const listener of listeners) listener();
    });

    items = screen.getAllByTestId("palette-item");
    expect(items.slice(0, 2).map((el) => el.textContent?.trim())).toEqual(["scout", "scribe"]);
    expect(items[0]!.getAttribute("data-active")).toBe("true");
    expect(items[1]!.getAttribute("data-active")).toBe("false");

    // Enter must follow the selected item to its new position.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openReviewer).toHaveBeenCalledTimes(1);
    expect(openRobin).not.toHaveBeenCalled();
  });

  it("does not silently activate a replacement when an explicitly selected item disappears", () => {
    const openRobin = vi.fn();
    const openReviewer = vi.fn();
    const listeners = new Set<() => void>();
    let rows = [
      {
        id: "agent:scribe",
        kind: "person" as const,
        label: "scribe",
        exactNames: ["scribe"],
        recentAt: 9_000,
        run: openRobin,
      },
      {
        id: "agent:scout",
        kind: "person" as const,
        label: "scout",
        exactNames: ["scout"],
        recentAt: 1_000,
        run: openReviewer,
      },
    ];

    registerPaletteItemSource("lens.nexus", {
      getSnapshot: () => rows,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });

    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));
    const input = screen.getByTestId("palette-input");
    fireEvent.change(input, { target: { value: "sc" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });

    // Remove the explicitly selected scout.
    act(() => {
      rows = [rows[0]!];
      for (const listener of listeners) listener();
    });

    const remaining = screen.getAllByTestId("palette-item");
    expect(remaining.some((el) => el.textContent?.trim() === "scout")).toBe(false);
    expect(remaining.every((el) => el.getAttribute("data-active") === "false")).toBe(true);

    // Enter must leave the palette open without opening scribe.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openRobin).not.toHaveBeenCalled();
    expect(openReviewer).not.toHaveBeenCalled();
    expect(closeMock).not.toHaveBeenCalled();

    // Subsequent ArrowDown recovers selection cleanly.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByTestId("palette-item")[0]!.getAttribute("data-active")).toBe("true");
  });
});

describe("CommandPalette legacy entries with the switch", () => {
  it("shows populated profile switch commands when the switch is on", () => {
    mockProfiles.push({ id: "p_worker", name: "Worker", provider: "claude", origin: "user" });
    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));
    expect(screen.getAllByTestId("palette-item").some((el) => el.textContent?.includes("Switch profile: Worker"))).toBe(true);
  });

  it("hides legacy pages and populated profile switches when the switch is off, keeping Plugins and Nexus", () => {
    buildFeatures.egregoreChatEnabled = false;
    mockProfiles.push({ id: "p_worker", name: "Worker", provider: "claude", origin: "user" });
    registerPaletteItemSource("lens.nexus", {
      getSnapshot: () => [{ id: "agent:scout", kind: "person", label: "scout", run: vi.fn() }],
      subscribe: () => () => {},
    });
    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));
    const labels = screen.getAllByTestId("palette-item").map((el) => el.textContent ?? "");
    expect(labels.some((label) => label.includes("Open Plugins"))).toBe(true);
    expect(labels.some((label) => label.includes("scout"))).toBe(true);
    expect(labels.some((label) => label.includes("Open Agents"))).toBe(false);
    expect(labels.some((label) => label.includes("Open Profiles"))).toBe(false);
    expect(labels.some((label) => label.includes("Open Scaffolds"))).toBe(false);
    expect(labels.some((label) => label.includes("Switch profile"))).toBe(false);
  });
});

describe("CommandPalette keyboard and combobox semantics", () => {
  it("exposes combobox/listbox roles, jumps with Home/End, and ignores Enter during IME composition", () => {
    const runFirst = vi.fn();
    const runLast = vi.fn();
    registerPaletteItemSource("lens.nexus", {
      getSnapshot: () => [
        { id: "agent:aaa", kind: "person", label: "aaa", run: runFirst },
        { id: "agent:zzz", kind: "person", label: "zzz", run: runLast },
      ],
      subscribe: () => () => {},
    });
    render(React.createElement(CommandPalette, { close: closeMock, overlayRef }));
    const input = screen.getByRole("combobox", { name: "Command palette" });
    const listbox = screen.getByRole("listbox", { name: "Commands" });
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);

    const options = screen.getAllByRole("option");
    expect(options.length).toBeGreaterThanOrEqual(2);
    for (const option of options) {
      expect(option.tabIndex).toBe(-1);
    }
    fireEvent.keyDown(input, { key: "End" });
    expect(options[options.length - 1]!.getAttribute("aria-selected")).toBe("true");

    // Modified Home/End and composing navigation stay with the input.
    const shiftHome = new KeyboardEvent("keydown", { key: "Home", shiftKey: true, cancelable: true, bubbles: true });
    fireEvent(input, shiftHome);
    expect(shiftHome.defaultPrevented).toBe(false);
    expect(options[options.length - 1]!.getAttribute("aria-selected")).toBe("true");

    const composingHome = new KeyboardEvent("keydown", { key: "Home", isComposing: true, keyCode: 229, cancelable: true, bubbles: true });
    fireEvent(input, composingHome);
    expect(composingHome.defaultPrevented).toBe(false);
    expect(options[options.length - 1]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "Home" });
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");

    const shiftEnd = new KeyboardEvent("keydown", { key: "End", shiftKey: true, cancelable: true, bubbles: true });
    fireEvent(input, shiftEnd);
    expect(shiftEnd.defaultPrevented).toBe(false);
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(closeMock).not.toHaveBeenCalled();
    expect(runFirst).not.toHaveBeenCalled();
    expect(runLast).not.toHaveBeenCalled();
  });
});
