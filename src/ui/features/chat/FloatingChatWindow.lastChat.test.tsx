// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

const mockRuntime = {
  projects: { get: vi.fn(async () => ({ sessions: [] })) },
  events: { subscribe: vi.fn(async () => () => {}) },
};

vi.mock("@/runtime", () => ({
  useLensRuntime: () => mockRuntime,
}));

vi.mock("@/stores/session/chatPanes/useEgregoreSessionChatPane", () => ({
  useEgregoreSessionChatPane: ({ title }: { title?: string }) => ({
    core: {
      title: title ?? "Chat",
      lifecycle: { inFlight: false },
      messages: [],
    },
  }),
}));

vi.mock("./conciergeWikiLinks", () => ({
  useConciergeWikiMarkdown: () => ({
    assistantMarkdownComponents: undefined,
    assistantMarkdownTransform: undefined,
  }),
}));

vi.mock("./ChatPanel", () => ({
  ChatPanel: ({ surfaceId }: { surfaceId: string }) => (
    <div data-testid="mock-chat-panel">{surfaceId}</div>
  ),
}));

vi.mock("./composer/ComposerInput", () => ({
  ComposerInput: () => <div data-testid="mock-composer" />,
}));

import { FloatingChatWindow } from "./FloatingChatWindow";

afterEach(cleanup);

describe("FloatingChatWindow last-chat mode (T-594)", () => {
  it("renders a compact non-concierge card for last-chat sessions with minimize, dock right, and Escape", () => {
    const onClose = vi.fn();
    const onDockRight = vi.fn();
    const onPromote = vi.fn();

    render(
      <FloatingChatWindow
        target={{
          id: "sess-42",
          title: "Architecture notes",
          profileName: "Default",
          projectId: null,
          kind: "last-chat",
        }}
        onClose={onClose}
        onDockRight={onDockRight}
        onPromote={onPromote}
      />,
    );

    const card = screen.getByTestId("floating-chat-window");
    expect(card.getAttribute("data-compact")).toBe("true");
    expect(card.textContent).toContain("Architecture notes");
    expect(card.textContent).not.toContain("Concierge");
    expect(card.textContent).not.toContain("multiplex:");

    // Minimize hides body, restore shows it again.
    fireEvent.click(screen.getByLabelText("Minimize floating chat"));
    expect(card.getAttribute("data-minimized")).toBe("true");
    expect(screen.queryByTestId("mock-chat-panel")).toBeNull();

    fireEvent.click(screen.getByLabelText("Restore floating chat"));
    expect(card.getAttribute("data-minimized")).toBe("false");
    expect(screen.getByTestId("mock-chat-panel")).not.toBeNull();

    // Dock right passes the active target.
    fireEvent.click(screen.getByLabelText("Dock floating chat to the right panel"));
    expect(onDockRight).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sess-42", kind: "last-chat" }),
    );

    // Escape closes.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reuses FloatingChatWindow chrome for extension chat surfaces (e.g. Nexus) with dock right and Escape", () => {
    const onClose = vi.fn();
    const onDockRight = vi.fn();
    const onPromote = vi.fn();
    const surface: SurfaceInstance = {
      id: "floating-last-chat:rook",
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      presentation: "chat",
      title: "rook",
      closePolicy: "close-leaf",
      params: { mode: "session", target: "rook" },
      regionAffinity: "main",
    };

    render(
      <FloatingChatWindow
        surfaceTarget={{
          key: "lens.nexus:nexus-conversation:rook",
          title: "rook",
          subtitle: "Nexus",
          surface,
        }}
        renderSurface={(s) => (
          <div data-testid="floating-extension-body">{s.title}</div>
        )}
        onClose={onClose}
        onDockRight={onDockRight}
        onPromote={onPromote}
      />,
    );

    const card = screen.getByTestId("floating-chat-window");
    expect(card.getAttribute("data-compact")).toBe("true");
    expect(screen.getByTestId("floating-extension-body").textContent).toBe("rook");

    // Maximize then minimize clears maximized state and tucks flush to the bottom-right corner.
    fireEvent.click(screen.getByLabelText("Maximize floating chat"));
    expect(card.getAttribute("data-maximized")).toBe("true");
    fireEvent.click(screen.getByLabelText("Minimize floating chat"));
    expect(card.getAttribute("data-minimized")).toBe("true");
    expect(card.getAttribute("data-maximized")).toBe("false");
    expect(screen.queryByTestId("floating-extension-body")).toBeNull();

    // Restore brings the surface body back.
    fireEvent.click(screen.getByLabelText("Restore floating chat"));
    expect(card.getAttribute("data-minimized")).toBe("false");
    expect(screen.getByTestId("floating-extension-body")).toBeTruthy();

    // Narrow viewport resize clamps card so right edge never clips off-screen.
    Object.defineProperty(window, "innerWidth", { value: 630, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 640, configurable: true });
    fireEvent(window, new Event("resize"));
    const match = card.style.transform.match(/translate3d\(([^p]+)px,\s*([^p]+)px/);
    expect(match).toBeTruthy();
    expect(Number(match![1]) + 416).toBeLessThanOrEqual(630 - 8);

    // Dock right forwards surface target.
    fireEvent.click(screen.getByLabelText("Dock floating chat to the right panel"));
    expect(onDockRight).toHaveBeenCalledWith(
      expect.objectContaining({ title: "rook", surface }),
    );

    // Escape closes.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
