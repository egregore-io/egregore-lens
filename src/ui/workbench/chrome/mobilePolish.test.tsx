// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import postcss from "postcss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MobileHeader, surfaceFallbackTitle } from "./MobileHeader";
import { formatPhoneAgentSubtitle, PhoneAgentTitle } from "./PhoneAgentTitle";
import { humanVoiceModelLocation, humanVoiceModelType, VoiceSettings } from "../../../../plugins/lens.nexus/ui/components/VoiceSettings";
import { phoneAgentStateLabel } from "../../../../plugins/lens.nexus/ui/laneHeader";
import type { NexusUi } from "../../../../plugins/lens.nexus/ui/runtime";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildFooterStatusContract } from "@/ui/workbench/contracts";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";

vi.mock("@/ui/features/chat/lens-copilot", () => ({ LensChatHistory: () => null }));

let mockSurfaces: Record<string, SurfaceInstance> = {};

vi.mock("@/stores/workbench/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/workbench/layout")>();
  return {
    ...actual,
    useLayoutPortOptional: () => null,
    useLayoutPort: () => ({
      state: {
        activeSurfaceId: "surf_1",
        maximized: null,
        floating: [],
        regions: {
          main: { mode: "open", activeSurfaceId: "surf_1", tree: null },
          right: { mode: "closed", activeSurfaceId: null, tree: null },
          left: { mode: "closed", activeSurfaceId: null, tree: null },
          bottom: { mode: "closed", activeSurfaceId: null, tree: null },
        },
        surfaces: mockSurfaces,
      },
      openRegion: vi.fn(),
      restoreRegion: vi.fn(),
      focusSurface: vi.fn(),
      focusFloatingSurface: vi.fn(),
      restoreMaximizedSurface: vi.fn(),
    }),
  };
});

vi.mock("@/ui/workbench/frame/surfaceHeader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/workbench/frame/surfaceHeader")>();
  return {
    ...actual,
    useSurfaceHeaderDeclaration: () => ({
      identity: { title: "Workspace" },
      items: [],
    }),
  };
});

vi.mock("@/ui/workbench/frame/phoneTitleSlot", () => ({
  PhoneTitleSlot: () => null,
}));

vi.mock("@/lib/phoneHistory", () => ({
  usePhonePage: () => {},
  usePhonePreview: () => {},
}));

vi.mock("@/stores/workbench/layout/phoneFilesDrawer", () => ({
  closePhoneFilesDrawer: vi.fn(),
  reopenPhoneFilesDrawer: vi.fn(),
  usePhoneFilesDrawer: () => null,
}));

vi.mock("@/stores/workbench/layout/narrowRightRail", () => ({
  requestNarrowRightRailHide: vi.fn(),
  useNarrowRightRailStashed: () => false,
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({ canGoBack: false, canGoForward: false, back: vi.fn(), forward: vi.fn() }),
}));

vi.mock("@/stores/workbench/railShell", () => ({
  closeRailPeek: vi.fn(),
  setRailShellMode: vi.fn(),
  useRailShell: () => ({ peek: false }),
}));

vi.mock("@/ui/workbench/routing/openWorkspaceFilesPane", () => ({
  revealPhoneFiles: vi.fn(),
}));

vi.mock("./WorkbenchTileRowExtras", () => ({
  useBriefButtonSeat: () => null,
}));

vi.mock("@/ui/workbench/surfaces/surfaceForDisplay", () => ({
  surfaceForDisplay: (s: unknown) => s,
}));

describe("G8 phone and mobile UI polish", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute("data-lens-mobile");
    document.documentElement.removeAttribute("data-lens-phone");
    delete (window as Window & { lensNode?: unknown }).lensNode;
  });

  it("maps surface.kind fallbacks and renames Switch node to Switch computer in MobileHeader", () => {
    const postMessage = vi.fn();
    (window as Window & { lensNode?: { postMessage(message: string): void } }).lensNode = { postMessage };
    mockSurfaces = {
      surf_1: { id: "surf_1", kind: "extension", title: "", extensionSurfaceId: "action-board" } as SurfaceInstance,
      surf_2: { id: "surf_2", kind: "mockups", title: "" } as SurfaceInstance,
      surf_3: { id: "surf_3", kind: "token-timeline", title: "   " } as SurfaceInstance,
      surf_4: { id: "surf_4", kind: "files", title: "" } as SurfaceInstance,
    };

    render(<MobileHeader />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));

    expect(screen.queryByText("Switch node")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Switch computer" }));
    expect(postMessage).toHaveBeenCalledWith("switch");

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("button", { name: "Open tabs" }));

    expect(screen.getByRole("button", { name: "Action Board" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mock-ups" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Usage timeline" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Files" })).toBeTruthy();
    expect(screen.queryByText("extension")).toBeNull();
    expect(screen.queryByText("mockups")).toBeNull();
    expect(screen.queryByText("token-timeline")).toBeNull();

    expect(surfaceFallbackTitle({ kind: "extension" })).toBe("Workspace");
    expect(surfaceFallbackTitle({ kind: "page", params: { contributionId: "agents" } })).toBe("Agents");
  });

  it("formats Phone Voice settings with human type and location labels", async () => {
    expect(humanVoiceModelType("speech-to-text")).toBe("Speech to text");
    expect(humanVoiceModelType("text-to-speech")).toBe("Text to speech");
    expect(humanVoiceModelLocation("local")).toBe("On this computer");
    expect(humanVoiceModelLocation("colab")).toBe("Managed");
    expect(humanVoiceModelLocation("custom")).toBe("Custom endpoint");

    document.documentElement.setAttribute("data-lens-mobile", "");
    const invoke = vi.fn(async () => ({
      models: [
        { name: "whisper", type: "speech-to-text", location: "local", enabled: true, revision: "r1" },
        { name: "kokoro", type: "text-to-speech", location: "colab", enabled: true, revision: "r2" },
      ],
    }));

    const snap = { members: [], threads: [], runtimes: [] };
    const store = { getSnapshot: () => snap, subscribe: () => () => {} };
    render(<VoiceSettings ui={{ ctx: { backend: { invoke } }, store } as unknown as NexusUi} />);
    await waitFor(() => expect(screen.getByText("Speech to text")).toBeTruthy());
    expect(screen.getByText("Text to speech")).toBeTruthy();
    expect(screen.queryByText(/speech-to-text/i)).toBeNull();
    expect(screen.queryByText(/· local\b/)).toBeNull();
  });

  it("capitalizes and clarifies Phone Agent sheet states (Paused / Status unavailable)", () => {
    expect(phoneAgentStateLabel({ id: "held", label: "held", tone: "warning" })).toBe("Paused");
    expect(phoneAgentStateLabel({ id: "unknown", label: "status unknown", tone: "neutral" })).toBe("Status unavailable");
    expect(phoneAgentStateLabel({ id: "unknown", label: "Gateway offline", tone: "neutral" })).toBe("Gateway offline");
    expect(phoneAgentStateLabel({ id: "working", label: "working", tone: "positive" })).toBe("Working");
    expect(phoneAgentStateLabel({ id: "waiting", label: "waiting on you", tone: "warning" })).toBe("Waiting on you");

    expect(formatPhoneAgentSubtitle("Claude Code · held")).toBe("Claude Code · Paused");
    expect(formatPhoneAgentSubtitle("Claude Code · status unknown")).toBe("Claude Code · Status unavailable");

    render(
      <PhoneAgentTitle
        agent={{ key: "k1", subtitle: "Claude Code · held", settings: <span>Settings</span> }}
        surfaceId="s1"
        title="scout"
        identity={{ title: "scout" }}
        files={vi.fn()}
        tabs={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Agent settings: scout" }));
    expect(screen.getByText("Claude Code · Paused")).toBeTruthy();
    expect(screen.queryByText(/held/)).toBeNull();
  });

  it("omits READY / TOKENS footer status bar on phone layouts", () => {
    document.documentElement.setAttribute("data-lens-mobile", "true");
    document.documentElement.setAttribute("data-lens-phone", "");
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      media: "(max-width: 760px)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "pane", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit() {} },
    });
    const footerStatus = {
      contract: {
        ...buildFooterStatusContract({ chat: contract, emptyDraft: false, stalled: false, tokenMode: "current" }),
        placement: "below-composer" as const,
      },
    };

    const view = render(
      <ChatPanel contract={contract} composer={<div>Input</div>} footerStatus={footerStatus} />,
    );
    expect(view.container.querySelector(".lens-chat-shell-status-bar")).toBeNull();
    expect(view.container.textContent).not.toMatch(/READY|TOKENS/i);
  });

  it("enforces responsive 390px CSS contracts for Action Board titles, narrow chat header/composer, and phone footer", () => {
    const boardCss = readFileSync("src/ui/extensions/action-board/action-board.css", "utf8");
    const boardListCss = readFileSync("src/ui/extensions/action-board/action-board-list.css", "utf8");
    const shellBaseCss = readFileSync("src/app/styles/shell-base.css", "utf8");
    const composerCss = readFileSync("src/ui/features/chat/composer/composer.css", "utf8");
    const chatShellCss = readFileSync("src/ui/features/chat/chat-shell.css", "utf8");
    const mobileCss = readFileSync("src/app/mobile.css", "utf8");

    expect(boardCss).toMatch(/\.lens-board-triage\s*\{[^}]*container:\s*triage\s*\/\s*inline-size/);
    expect(boardCss).toMatch(/@container triage \(max-width:\s*520px\)[\s\S]*\.lens-board-triage-title[\s\S]*flex:\s*1 0 100%/);
    expect(boardListCss).toMatch(/@container abl \(max-width:\s*440px\)[\s\S]*\.lens-abl-title[\s\S]*flex:\s*1 0 100%/);
    expect(shellBaseCss).toMatch(/@container lens-header-right-zone \(width < 22rem\)[\s\S]*\.lens-header-mode-select[\s\S]*display:\s*none\s*!important/);
    expect(composerCss).toMatch(/@container \(max-width:\s*26rem\)[\s\S]*\.lens-composer-chrome:not\(\[data-phone-composer\]\)[\s\S]*flex-wrap:\s*wrap/);

    // Verify chat-shell.css parses cleanly and hides status bar/dock at phone width without altering base rules.
    const chatRoot = postcss.parse(chatShellCss);
    let hidesStatusAtNarrow = false;
    chatRoot.walkAtRules("container", (atRule) => {
      if (atRule.params.includes("max-width: 26rem")) {
        atRule.walkRules((rule) => {
          if (rule.selector.includes(".lens-chat-shell-status-bar") && rule.toString().includes("display: none")) {
            hidesStatusAtNarrow = true;
          }
        });
      }
    });
    expect(hidesStatusAtNarrow).toBe(true);
    expect(mobileCss).toContain(":is(.lens-chat-shell-status-bar, .lens-chat-shell-status-dock) { display: none; }");
  });
});
