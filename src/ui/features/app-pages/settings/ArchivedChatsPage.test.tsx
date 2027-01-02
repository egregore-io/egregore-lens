// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createMockChatPort, type ProjectMeta, type SessionMeta } from "@/ports";
import { ArchivedChatsPage, ArchivedTranscriptView } from "./ArchivedChatsPage";

const {
  archivePort,
  logInteractionMock,
  toastMock,
} = vi.hoisted(() => ({
  archivePort: {
    archiveSession: vi.fn(),
    deleteSession: vi.fn(),
    getSessionTranscript: vi.fn(),
    listProjects: vi.fn(),
    listSessions: vi.fn(),
  },
  logInteractionMock: vi.fn(),
  toastMock: vi.fn(),
}));

vi.mock("@/stores/session/sessionArchive", () => ({
  useSessionArchivePort: () => archivePort,
}));

vi.mock("@/lib/useSubscribe", () => ({
  useSubscribe: vi.fn(),
}));

vi.mock("@/stores/toasts", () => ({
  toast: toastMock,
}));

vi.mock("@/lib/interactionLog", () => ({
  logInteraction: logInteractionMock,
}));

vi.mock("@/ui/features/chat/lens-copilot", () => ({
  chatPortToContract: (chat: unknown) => ({ chat }),
  LensChatHistory: () => <div className="lens-copilot">lens-copilot</div>,
}));

function archivedSession(patch: Partial<SessionMeta>): SessionMeta {
  return {
    id: "arch-1",
    title: "Archived chat",
    provider: "opencode-go",
    scaffolds: [],
    created_at: 1,
    updated_at: 2,
    archived_at: 3,
    is_current: false,
    ...patch,
  };
}

function project(patch: Partial<ProjectMeta>): ProjectMeta {
  return {
    id: "project-1",
    name: "Project",
    description: "",
    created_at: 1,
    session_count: 0,
    updated_at: 2,
    ...patch,
  };
}

describe("archived transcript renders via LensChatHistory", () => {
  it("renders a readonly mock port through ArchivedTranscriptView (the migrated component)", () => {
    const messages = [
      { id: "m1", role: "user" as const, content: "hello", timestamp: 1 },
      { id: "m2", role: "assistant" as const, content: "hi back", timestamp: 2 },
    ];
    const chat = createMockChatPort({
      sessionId: "arch-1",
      status: "ready",
      ready: true,
      messages,
      // rows must be populated so chatRowsToRenderableTurns sees hasItems=true
      // and skips the EmptyState path (EmptyState calls useChatPort() via a hook)
      rows: messages.map((m) => ({ ...m, kind: "message" as const })),
    });
    const html = renderToStaticMarkup(<ArchivedTranscriptView chat={chat} />);
    expect(html).toContain("lens-copilot"); // LensChatHistory's output marker
  });
});

describe("ArchivedChatsPage silent-failure surfacing", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    archivePort.listSessions.mockResolvedValue([]);
    archivePort.listProjects.mockResolvedValue([]);
    archivePort.getSessionTranscript.mockResolvedValue([]);
    archivePort.archiveSession.mockResolvedValue(null);
    archivePort.deleteSession.mockResolvedValue(undefined);
  });

  it("filters by project and title and allows retrying a failed transcript", async () => {
    archivePort.listSessions.mockResolvedValueOnce([
      archivedSession({ id: "a", title: "Roadmap", project_id: "p" }),
      archivedSession({ id: "b", title: "Release" }),
    ]);
    archivePort.listProjects.mockResolvedValueOnce([project({ id: "p", name: "Atlas" })]);
    archivePort.getSessionTranscript.mockRejectedValueOnce(new Error("offline"));
    render(<ArchivedChatsPage />);
    const input = await screen.findByRole("searchbox");
    fireEvent.change(input, { target: { value: "atlas" } });
    expect(screen.queryByText("Release")).toBeNull();
    fireEvent.click(screen.getByText("Roadmap"));
    fireEvent.click(await screen.findByText("Retry"));
    expect(await screen.findByText("No cached transcript for this chat.")).toBeTruthy();
    expect(archivePort.getSessionTranscript).toHaveBeenCalledTimes(2);
    fireEvent.change(input, { target: { value: "rele" } });
    expect(screen.getByText("Release")).toBeTruthy();
    expect(screen.queryByText("Roadmap")).toBeNull();
  });

  it("surfaces project-list failures while preserving archived sessions", async () => {
    archivePort.listSessions.mockResolvedValueOnce([
      archivedSession({ id: "arch-1", title: "Archived one", project_id: "p1" }),
    ]);
    archivePort.listProjects.mockRejectedValueOnce(new Error("projects bridge down"));

    render(<ArchivedChatsPage />);

    expect(await screen.findByText("Archived one")).toBeTruthy();
    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message: "Could not load archived chat projects. projects bridge down",
      });
    });
    expect(screen.getByText(/Could not load archived chat projects/)).toBeTruthy();
    expect(logInteractionMock).toHaveBeenCalledWith(
      "settings.archived",
      "projects.list:error",
      expect.objectContaining({ error: "Error: projects bridge down" }),
    );
  });

  it("reports partial failures when deleting all archived chats", async () => {
    archivePort.listSessions.mockResolvedValue([
      archivedSession({ id: "arch-1", title: "Archived one", project_id: "p1" }),
      archivedSession({ id: "arch-2", title: "Archived two", project_id: "p2" }),
    ]);
    archivePort.listProjects.mockResolvedValue([
      project({ id: "p1", name: "Project one" }),
      project({ id: "p2", name: "Project two" }),
    ]);
    archivePort.deleteSession.mockImplementation(async (sessionId: string) => {
      if (sessionId === "arch-2") throw new Error("delete denied");
    });

    render(<ArchivedChatsPage />);

    await screen.findByText("Archived one");
    fireEvent.click(screen.getAllByRole("button", { name: /delete all/i })[0]);
    fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));

    await waitFor(() => {
      expect(archivePort.deleteSession).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message:
          "Could not delete all archived chats. 1 of 2 delete requests failed. delete denied",
      });
    });
    expect(logInteractionMock).toHaveBeenCalledWith(
      "settings.archived",
      "delete-all:error",
      expect.objectContaining({ failed_count: 1, target_count: 2 }),
    );
  });

  it("shows row placeholders on initial mount and lets the user retry a failed list load", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    archivePort.listSessions.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectFirst = reject; }),
    );
    archivePort.listSessions.mockResolvedValueOnce([
      archivedSession({ id: "arch-retry", title: "Recovered chat" }),
    ]);

    render(<ArchivedChatsPage />);

    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(status.getAttribute("data-shape")).toBe("rows");
    expect(status.textContent).toContain("Loading archived chats…");
    expect(screen.queryByText("No archived chats.")).toBeNull();

    rejectFirst(new Error("storage offline"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("storage offline");
    expect(screen.queryByText("No archived chats.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered chat")).toBeTruthy();
    expect(archivePort.listSessions).toHaveBeenCalledTimes(2);
  });
});
