// @vitest-environment jsdom
// The file reader host picks whose agents a file's comments go to: the
// project whose linked folder holds the file, else the window's active
// project once the backend has said the file is in none.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentFileOwnerView, CommentsPort } from "@/ports/comments/CommentsPort";
import type { FileCommentPanelProps } from "@/ui/features/comments/fileReader";
import { fileFrameDeclaration } from "./fileFrameHeader";
import { splitFoldedItems } from "@/ui/workbench/frame/SurfaceFrameRow";
import { commentablePath, fileCommentProjectId, useFileReaderComments } from "./useFileReaderComments";

const PATH = "/home/user/Downloads/temp/recap.md";

const hoisted = vi.hoisted(() => ({
  port: null as unknown,
  runtime: null as unknown,
  integrations: [] as unknown[],
  layout: {
    state: {
      regions: {
        main: { activeSurfaceId: null as string | null },
        right: { activeSurfaceId: null as string | null },
      },
      surfaces: {} as Record<string, unknown>,
    },
  },
  session: {
    sessionId: null as string | null,
    activeSessionMeta: null as unknown,
    toolCalls: [] as unknown[],
  },
  deliveryFor: [] as Array<string | null>,
  panelProps: [] as unknown[],
  barElements: [] as unknown[],
}));

vi.mock("@/runtime", () => ({
  lensRuntimeVisit: () => 1,
  useLensRuntimeOptional: () => hoisted.runtime,
}));

vi.mock("@/stores/extensions/extensionHost", () => ({
  listRegisteredProjectIntegrations: () => hoisted.integrations,
  registeredExtensionsRevision: () => 0,
  subscribeRegisteredExtensions: () => () => undefined,
}));

vi.mock("@/ports/comments/runtimeCommentsPort", () => ({
  useRuntimeCommentsPort: () => hoisted.port,
}));

vi.mock("@/stores/extensions/commentDelivery", () => ({
  useProjectCommentDelivery: ({ projectId }: { projectId: string | null }) => {
    hoisted.deliveryFor.push(projectId);
    return { projectId, targets: [], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null };
  },
}));

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => hoisted.layout,
}));

vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => hoisted.session,
}));

vi.mock("@/ui/features/comments/fileReader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/features/comments/fileReader")>()),
  FileCommentPanel: (props: FileCommentPanelProps) => {
    hoisted.panelProps.push(props);
    return null;
  },
}));

function portWith(projectId: string | null, observed: Promise<void> = Promise.resolve()): CommentsPort {
  return {
    listThreads: vi.fn(async () => ({ threads: [], olderThreads: null })),
    observeFile: vi.fn(async (path: string) => {
      await observed;
      return { path, tracked: false, exists: true, changed: false, projectId, change: null };
    }),
    subscribe: vi.fn(() => () => undefined),
  } as unknown as CommentsPort;
}

function mainSurface(surface: Record<string, unknown>) {
  hoisted.layout.state.regions.main.activeSurfaceId = "main";
  hoisted.layout.state.surfaces = { main: { id: "main", ...surface } };
}

const file = { path: PATH, contents: "# Recap\n\nText\n", lines: 3, tokens: 3, size_bytes: 15, truncated: false, binary: false };

function renderReader() {
  return renderHook(() => useFileReaderComments({ file, historical: false, refreshFile: async () => undefined }));
}

function openPanel(result: ReturnType<typeof renderReader>["result"]) {
  act(() => {
    result.current.margin?.onFocus({
      kind: "place",
      path: PATH,
      block: { start: 3, end: 3, kind: "paragraph" },
      blocks: [{ start: 3, end: 3, kind: "paragraph" }],
      placement: { startLine: 3, endLine: 3, block: "paragraph", anchor: "Text" },
    });
  });
  render(<>{result.current.panel}</>);
  return hoisted.panelProps.at(-1) as FileCommentPanelProps;
}

beforeEach(() => {
  hoisted.runtime = null;
  hoisted.integrations = [];
  hoisted.layout.state.regions.main.activeSurfaceId = null;
  hoisted.layout.state.regions.right.activeSurfaceId = null;
  hoisted.layout.state.surfaces = {};
  hoisted.session.sessionId = null;
  hoisted.session.activeSessionMeta = null;
  hoisted.session.toolCalls = [];
  hoisted.deliveryFor.length = 0;
  hoisted.panelProps.length = 0;
});

afterEach(() => {
  cleanup();
});

describe("the reader's comment panel", () => {
  it("does not turn an outdated comment into a fresh writable placement when toggled open", async () => {
    const port = portWith(null);
    vi.mocked(port.listThreads).mockResolvedValue({
      threads: [{
        thread: {
          id: "first", alias: "TH-1", title: null, state: "open", subjectAlias: null, entryCount: 1, createdAt: 1, closedAt: null,
          location: {
            path: PATH, block: "paragraph", startLine: 3, endLine: 3, placedStartLine: 3, placedEndLine: 3,
            anchor: "Removed original paragraph", state: "drifted", changeAlias: null,
          },
        }, entries: [], olderEntries: null,
      }], olderThreads: null,
    });
    hoisted.port = port;
    const { result } = renderReader();
    await waitFor(() => expect(result.current.margin?.marks).toHaveLength(1));
    act(() => result.current.togglePanel());
    render(<>{result.current.panel}</>);
    const exposed = hoisted.panelProps.at(-1) as FileCommentPanelProps | undefined;
    if (exposed) expect(exposed.focus.originalOnly).toBe(true);
    else expect(result.current.margin?.focus?.kind).not.toBe("place");
  });

  it("keeps a drifted (outdated) list item in the margin instead of detaching it from the file", async () => {
    const port = portWith(null);
    port.listFileChanges = vi.fn(async () => ({ path: PATH, changes: [], olderChanges: null }));
    vi.mocked(port.listThreads).mockResolvedValue({
      threads: [{
        thread: {
          id: "first", alias: "TH-1", title: null, state: "open", subjectAlias: null, entryCount: 1, createdAt: 1, closedAt: null,
          location: {
            path: PATH, block: "list_item", startLine: 3, endLine: 3, placedStartLine: 3, placedEndLine: 4,
            anchor: "- Original item\n  saved detail", state: "drifted", changeAlias: null,
          },
        }, entries: [], olderEntries: null,
      }], olderThreads: null,
    });
    hoisted.port = port;
    const { result } = renderReader();
    await waitFor(() => expect(result.current.margin?.marks).toHaveLength(1));
    act(() => result.current.margin!.onFocus({ kind: "thread", path: PATH, threadAlias: "TH-1" }));
    expect(result.current.margin?.focus).toEqual({ kind: "thread", path: PATH, threadAlias: "TH-1" });
  });

  it("says a change log's thread is not among the loaded threads instead of showing nothing", async () => {
    hoisted.port = portWith(null);
    const { result } = renderReader();
    await waitFor(() => expect(result.current.margin).not.toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => result.current.margin?.onFocus({ kind: "thread", path: PATH, threadAlias: "TH-404" }));
    render(<>{result.current.panel}</>);
    expect(screen.getByRole("status").textContent).toContain("TH-404");
  });

  it("hands the viewer's refusal to the panel, so a panel opened earlier refuses at save", async () => {
    hoisted.port = portWith(null);
    const { result } = renderReader();
    await waitFor(() => expect(result.current.margin).not.toBeNull());
    act(() => result.current.margin?.onSourceBlock?.("Save the file to comment on its lines"));
    expect(openPanel(result).sourceBlocked).toBe("Save the file to comment on its lines");
  });
});

describe("file comment recipients", () => {
  it("a retired visit's pending list cannot suppress the new visit's first project answer", async () => {
    let finishOld!:()=>void, finishNew!:()=>void;
    const first=portWith("p-old"), second=portWith("p-new",new Promise<void>(r=>{finishNew=r;}));
    vi.mocked(first.listThreads).mockImplementation(async()=>{await new Promise<void>(r=>{finishOld=r;});return {threads:[],olderThreads:null};});
    hoisted.port=first;
    const {result,rerender}=renderReader();
    await waitFor(()=>expect(first.listThreads).toHaveBeenCalled());
    hoisted.port=second;
    rerender();
    await waitFor(()=>expect(second.observeFile).toHaveBeenCalledTimes(1));
    await act(async()=>finishOld());
    await act(async()=>finishNew());
    expect((openPanel(result).delivery as unknown as {projectId:string}|null)?.projectId).toBe("p-new");
  });
  it("does not reuse the first port's no-project answer on a second port which cannot observe the same path", async () => {
    const first = portWith(null);
    hoisted.port = first;
    mainSurface({kind:"extension",extensionId:"lens.projects",params:{projectId:"p-active"}});
    const {result,rerender} = renderReader();
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-active"));
    const second = portWith(null);
    delete (second as {observeFile?:unknown}).observeFile;
    hoisted.port = second;
    rerender();
    await waitFor(() => expect(second.listThreads).toHaveBeenCalled());
    expect(openPanel(result).delivery).toBeNull();
  });
  it("uses the active project's agents for a file outside every linked folder", async () => {
    hoisted.port = portWith(null);
    mainSurface({ kind: "extension", extensionId: "lens.projects", params: { projectId: "p-active" } });
    const { result } = renderReader();
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-active"));
    const props = openPanel(result);
    expect((props.delivery as unknown as { projectId: string }).projectId).toBe("p-active");
    // A new thread names that project, so the backend can admit its agents.
    expect(props.projectId).toBe("p-active");
  });

  it("follows the chat session shown in the main region", async () => {
    hoisted.port = portWith(null);
    hoisted.session.sessionId = "s-1";
    hoisted.session.activeSessionMeta = { id: "s-1", project_id: "p-chat", updated_at: 1 };
    mainSurface({ kind: "chat", sessionId: "s-1" });
    renderReader();
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-chat"));
  });

  it("keeps the file's own project when a linked folder holds it", async () => {
    hoisted.port = portWith("p-file");
    mainSurface({ kind: "extension", extensionId: "lens.projects", params: { projectId: "p-active" } });
    const { result } = renderReader();
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-file"));
    expect(hoisted.deliveryFor).not.toContain("p-active");
    // The folder's project is the backend's to find: the subject names none.
    expect(openPanel(result).projectId).toBeNull();
  });

  it("offers no agent before the file's project is known", async () => {
    let release = () => undefined as void;
    hoisted.port = portWith("p-file", new Promise<void>((resolve) => {
      release = resolve;
    }));
    mainSurface({ kind: "extension", extensionId: "lens.projects", params: { projectId: "p-active" } });
    const { result } = renderReader();
    await waitFor(() => expect(hoisted.port && (hoisted.port as CommentsPort).observeFile).toHaveBeenCalled());
    expect(openPanel(result).delivery).toBeNull();
    expect(hoisted.deliveryFor).not.toContain("p-active");
    await act(async () => release());
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-file"));
  });

  it.each([
    ["observing the file fails", () => Promise.reject(new Error("store busy"))],
    ["the answer does not say whether the file has a project", () => Promise.resolve(undefined)],
  ])("never falls back to the active project when %s", async (_case, answer) => {
    const port = portWith(null);
    vi.mocked(port.observeFile!).mockImplementation(async (path: string) => {
      const projectId = await answer();
      return { path, tracked: false, exists: true, changed: false, projectId, change: null } as never;
    });
    hoisted.port = port;
    mainSurface({ kind: "extension", extensionId: "lens.projects", params: { projectId: "p-active" } });
    const { result } = renderReader();
    await waitFor(() => expect(port.observeFile).toHaveBeenCalled());
    await act(async () => undefined);
    expect(hoisted.deliveryFor).not.toContain("p-active");
    const props = openPanel(result);
    expect(props.delivery).toBeNull();
    expect(props.projectId).toBeNull();
  });

  it("never falls back to the active project when the port cannot observe files", async () => {
    const port = portWith(null);
    delete (port as { observeFile?: unknown }).observeFile;
    hoisted.port = port;
    mainSurface({ kind: "extension", extensionId: "lens.projects", params: { projectId: "p-active" } });
    const { result } = renderReader();
    await waitFor(() => expect(port.listThreads).toHaveBeenCalled());
    await act(async () => undefined);
    expect(hoisted.deliveryFor).not.toContain("p-active");
    expect(openPanel(result).delivery).toBeNull();
  });

  it("does not reuse the first port's answer when the second port's first observation fails", async () => {
    hoisted.port = portWith(null);
    mainSurface({ kind: "extension", extensionId: "lens.projects", params: { projectId: "p-active" } });
    const { result, rerender } = renderReader();
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-active"));
    const second = portWith(null);
    vi.mocked(second.observeFile!).mockRejectedValue(new Error("store busy"));
    hoisted.port = second;
    rerender();
    await waitFor(() => expect(second.observeFile).toHaveBeenCalled());
    await act(async () => undefined);
    expect(openPanel(result).delivery).toBeNull();
  });

  it("hides a replaced port's marks and project at once, before the new one answers", async () => {
    const first = portWith("p-file");
    vi.mocked(first.listThreads).mockResolvedValue({
      threads: [{
        thread: { id: "t1", alias: "TH-1", state: "open", title: null, subjectAlias: null, entryCount: 1, createdAt: 1, closedAt: null },
        entries: [], olderEntries: null,
      }],
      olderThreads: null,
    });
    hoisted.port = first;
    const { result, rerender } = renderReader();
    await waitFor(() => expect(result.current.margin?.marks).toHaveLength(1));
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-file"));
    const second = portWith("p-file", new Promise<void>(() => undefined));
    vi.mocked(second.listThreads).mockReturnValue(new Promise(() => undefined));
    hoisted.port = second;
    hoisted.deliveryFor.length = 0;
    rerender();
    // The same render that sees the new port: nothing of the first visit is shown.
    expect(result.current.margin?.marks).toEqual([]);
    expect(hoisted.deliveryFor.at(-1)).toBeNull();
  });

  it("keeps only the latest of overlapping observations in one visit", async () => {
    const answers: Array<(projectId: string | null) => void> = [];
    const port = portWith(null);
    vi.mocked(port.observeFile!).mockImplementation((path: string) => new Promise((resolve) => {
      answers.push((projectId) => resolve({ path, tracked: true, exists: true, changed: false, projectId, change: null }));
    }));
    hoisted.port = port;
    renderReader();
    await waitFor(() => expect(answers).toHaveLength(1));
    // A thread opened: a second observation starts while the first is out.
    const listener = vi.mocked(port.subscribe).mock.calls[0]![0];
    await act(async () => listener({ threadId: "t", subjectKind: "file", subjectKey: PATH, change: "opened" }));
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[1]!("p-new"));
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-new"));
    await act(async () => answers[0]!("p-old"));
    await act(async () => undefined);
    expect(hoisted.deliveryFor.at(-1)).toBe("p-new");
    expect(hoisted.deliveryFor).not.toContain("p-old");
  });

  it("starts a new visit when the reader comes back to the same file", async () => {
    const other = { ...file, path: "/home/user/Downloads/temp/other.md" };
    const port = portWith(null);
    let pending: Promise<void> | null = null;
    vi.mocked(port.observeFile!).mockImplementation(async (path: string) => {
      if (pending) await pending;
      return { path, tracked: false, exists: true, changed: false, projectId: path === PATH ? "p-first-visit" : null, change: null };
    });
    hoisted.port = port;
    const view = renderHook(
      ({ shown }: { shown: typeof file }) => useFileReaderComments({ file: shown, historical: false, refreshFile: async () => undefined }),
      { initialProps: { shown: file } },
    );
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-first-visit"));
    pending = new Promise<void>(() => undefined);
    view.rerender({ shown: other });
    view.rerender({ shown: file });
    // Back on the first file, its observation has not answered for this visit.
    expect(hoisted.deliveryFor.at(-1)).toBeNull();
    expect(openPanel(view.result).delivery).toBeNull();
  });

  it("keeps the file's project after a later observation fails", async () => {
    const port = portWith("p-file");
    hoisted.port = port;
    const { result } = renderReader();
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-file"));
    vi.mocked(port.observeFile!).mockRejectedValue(new Error("store busy"));
    // A later observation (a thread opened) fails: the earlier answer stands.
    const listener = vi.mocked(port.subscribe).mock.calls[0]![0];
    await act(async () => listener({ threadId: "t", subjectKind: "file", subjectKey: PATH, change: "opened" }));
    await act(async () => undefined);
    expect(hoisted.deliveryFor.at(-1)).toBe("p-file");
    expect((openPanel(result).delivery as unknown as { projectId: string }).projectId).toBe("p-file");
  });

  it("saves only when the file is in no project and no project is active", async () => {
    hoisted.port = portWith(null);
    const { result } = renderReader();
    await waitFor(() => expect((hoisted.port as CommentsPort).observeFile).toHaveBeenCalled());
    await act(async () => undefined);
    expect(openPanel(result).delivery).toBeNull();
  });
});

describe("fileCommentProjectId", () => {
  it("carries comments on Markdown and on files shown in the code view, never a past version or a binary", () => {
    const file = (path: string, binary = false) => ({ path, contents: "", binary } as never);
    expect(commentablePath(file("/home/u/notes.md"), false)).toBe("/home/u/notes.md");
    expect(commentablePath(file("/home/u/.claude/statusline-command.sh"), false)).toBe("/home/u/.claude/statusline-command.sh");
    expect(commentablePath(file("/home/u/src/app.ts"), false)).toBe("/home/u/src/app.ts");
    expect(commentablePath(file("/home/u/src/app.ts"), true)).toBeNull();
    expect(commentablePath(file("/home/u/photo.png"), false)).toBeNull();
    expect(commentablePath(file("/home/u/blob.bin", true), false)).toBeNull();
    expect(commentablePath(file("relative.ts"), false)).toBeNull();
  });

  it("prefers the file's project, then the active one once settled", () => {
    expect(fileCommentProjectId({ fileProjectId: "f", settled: false, activeProjectId: "a" })).toBe("f");
    expect(fileCommentProjectId({ fileProjectId: null, settled: false, activeProjectId: "a" })).toBeNull();
    expect(fileCommentProjectId({ fileProjectId: null, settled: true, activeProjectId: "a" })).toBe("a");
    expect(fileCommentProjectId({ fileProjectId: null, settled: true, activeProjectId: null })).toBeNull();
  });
});

describe("cross-project discovery, 3-tier auto-pick, and narrow header folding", () => {
  const PY_PATH = "/home/user/Downloads/temp/python-refresher.py";
  const pyFile = {
    path: PY_PATH,
    contents: "print('hi')\n",
    lines: 1,
    tokens: 3,
    size_bytes: 12,
    truncated: false,
    binary: false,
  };

  function setupCrossProjectRuntime() {
    const nelRecipient = {
      projectId: "proj-a",
      kind: "nexus_agent",
      source: "http://127.0.0.1:8788",
      targetId: "a_nel",
    };
    const peerRecipient = {
      projectId: "proj-b",
      kind: "nexus_agent",
      source: "http://127.0.0.1:8788",
      targetId: "a_organizer",
    };
    hoisted.integrations = [
      {
        extension: { id: "lens.nexus" },
        integration: {
          fleetDeclaration: { kinds: ["nexus_agent"] },
          fleet: {
            getSnapshot: (links: Array<{ id: string; target_id: string }>) =>
              links.map((l) => ({
                linkId: l.id,
                label: l.target_id === "a_nel" ? "nel" : "organizer",
                state: "online",
              })),
            subscribe: () => () => undefined,
            refresh: async () => undefined,
          },
          commentDelivery: { send: vi.fn(async () => ({ status: "accepted", messageId: "m-1" })) },
        },
      },
    ];
    hoisted.runtime = {
      projects: {
        list: vi.fn(async () => ({
          projects: [
            { id: "proj-a", name: "Proj A" },
            { id: "proj-b", name: "Proj B" },
          ],
        })),
        get: vi.fn(async (id: string) =>
          id === "proj-a"
            ? {
                project: { id: "proj-a", name: "Proj A" },
                runtime_links: [
                  {
                    id: "link-nel",
                    project_id: "proj-a",
                    kind: "nexus_agent",
                    source: "http://127.0.0.1:8788",
                    target_id: "a_nel",
                    metadata: { label: "nel" },
                  },
                ],
              }
            : {
                project: { id: "proj-b", name: "Proj B" },
                runtime_links: [
                  {
                    id: "link-organizer",
                    project_id: "proj-b",
                    kind: "nexus_agent",
                    source: "http://127.0.0.1:8788",
                    target_id: "a_organizer",
                    metadata: { label: "organizer" },
                  },
                ],
              },
        ),
      },
    };
    return { nelRecipient, ottoRecipient: peerRecipient };
  }

  it("gives each projectless PDF its own persisted owner even beside an active project", async () => {
    const { ottoRecipient } = setupCrossProjectRuntime();
    const firstFile = { ...pyFile, path: "/tmp/first.pdf", binary: true };
    const secondFile = { ...firstFile, path: "/tmp/second.pdf" };
    const projectFile = { ...firstFile, path: "/project/inside.pdf" };
    const saved = new Map<string, CommentFileOwnerView | null>();
    const port = portWith(null);
    const record = async (path: string) => ({
      path,
      storageKind: "record" as const,
      owner: saved.get(path) ?? null,
      source: saved.has(path) ? ("record" as const) : ("none" as const),
      projectId: path === projectFile.path ? "p-file" : null,
    });
    port.getFileOwner = vi.fn(record);
    port.setFileOwner = vi.fn(async (path, owner) => {
      saved.set(path, owner);
      return record(path);
    });
    hoisted.port = port;
    mainSurface({ kind: "extension", extensionId: "lens.projects", params: { projectId: "p-active" } });

    const view = renderHook(
      ({ current }) => useFileReaderComments({ file: current, historical: false, refreshFile: async () => undefined }),
      { initialProps: { current: firstFile } },
    );
    expect(view.result.current.standaloneAgent).toBeNull();
    await waitFor(() => expect(view.result.current.standaloneAgent?.delivery?.targets).toHaveLength(2));
    expect(view.result.current.standaloneAgent?.target).toBeNull();
    expect(hoisted.deliveryFor).not.toContain("p-active");
    await act(async () => view.result.current.standaloneAgent?.selectOwner("link-organizer"));
    expect(port.setFileOwner).toHaveBeenCalledWith(firstFile.path, {
      kind: "agent", id: "organizer", label: "organizer", recipient: ottoRecipient,
    });
    expect(view.result.current.standaloneAgent?.target?.linkId).toBe("link-organizer");

    view.rerender({ current: secondFile });
    expect(view.result.current.standaloneAgent?.target).not.toBeTruthy();
    await waitFor(() => expect(view.result.current.standaloneAgent?.path).toBe(secondFile.path));
    expect(view.result.current.standaloneAgent?.target).toBeNull();

    view.rerender({ current: projectFile });
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-file"));
    expect(view.result.current.standaloneAgent).toBeNull();

    view.rerender({ current: firstFile });
    await waitFor(() => expect(view.result.current.standaloneAgent?.target?.linkId).toBe("link-organizer"));
  });

  it("discovers cross-project targets for project-less files with auto-pick gated OFF (manual owner pick works cleanly)", async () => {
    const { ottoRecipient, nelRecipient } = setupCrossProjectRuntime();
    let storedOwner: { kind: "agent"; id: string; label: string; recipient: typeof nelRecipient } | null = null;
    const port = portWith(null);
    port.getFileOwner = vi.fn(async () => ({
      path: PY_PATH,
      storageKind: "record" as const,
      owner: storedOwner,
      source: storedOwner ? ("record" as const) : ("none" as const),
      projectId: null,
      explicitlyCleared: false,
      lastWriter: null,
    }));
    port.setFileOwner = vi.fn(async (_path, next) => {
      storedOwner = next as typeof storedOwner;
      return {
        path: PY_PATH,
        storageKind: "record" as const,
        owner: storedOwner,
        source: storedOwner ? ("record" as const) : ("none" as const),
        projectId: null,
        explicitlyCleared: next === null,
        lastWriter: null,
      };
    });
    vi.mocked(port.listThreads).mockResolvedValue({
      threads: [],
      olderThreads: null,
      lastSent: { ...ottoRecipient, label: "organizer", sentAt: 100 },
    });
    hoisted.port = port;
    // Active Nexus DM + completed tool call + lastSent are all present, yet auto-pick stays gated OFF.
    mainSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "dm", target: "nel", agentId: "a_nel", gatewayUrl: "http://127.0.0.1:8788" },
    });
    hoisted.session.sessionId = "s-organizer";
    hoisted.session.activeSessionMeta = {
      id: "s-organizer",
      agent_id: "a_organizer",
      agent_name: "organizer",
      project_id: "proj-b",
    };
    hoisted.session.toolCalls = [
      {
        id: "tc-1",
        kind: "tool_call",
        name: "write_file",
        params: { path: PY_PATH },
        status: "done",
        timestamp: 200,
        sessionId: "s-organizer",
      },
    ];

    const view = renderHook(() =>
      useFileReaderComments({ file: pyFile, historical: false, refreshFile: async () => undefined }),
    );
    await waitFor(() => {
      act(() => {
        view.result.current.margin?.onFocus({
          kind: "place",
          path: PY_PATH,
          exact: true,
          block: { start: 1, end: 1, kind: "code" },
          blocks: [{ start: 1, end: 1, kind: "code" }],
          placement: { startLine: 1, endLine: 1, block: "code", anchor: "print('hi')" },
        });
      });
    });
    // successor: the panel's draft owner pill is retired; the settled
    // owner is the file owner chip's, and the panel's delivery names it as its owner.
    const shown = () => <>{view.result.current.ownerControl}{view.result.current.panel}</>;
    const rendered = render(shown());
    await waitFor(() => {
      rendered.rerender(shown());
      const props = hoisted.panelProps.at(-1) as FileCommentPanelProps | undefined;
      expect(props?.delivery?.targets.map((t) => t.label)).toEqual(["nel", "organizer"]);
      expect(screen.getByRole("button", { name: "File owner: Unassigned" })).toBeTruthy();
    });

    const initialProps = hoisted.panelProps.at(-1) as FileCommentPanelProps;
    expect(initialProps.delivery?.ownerLinkId).toBeNull();
    expect(initialProps.delivery?.projectManagerLinkId).toBeNull();

    // Manual 1-click owner selection assigns the exact target cleanly.
    fireEvent.click(screen.getByRole("button", { name: "File owner: Unassigned" }));
    rendered.rerender(shown());
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /@nel/i }));
    await waitFor(() => {
      rendered.rerender(shown());
      const props = hoisted.panelProps.at(-1) as FileCommentPanelProps | undefined;
      expect(props?.delivery?.ownerLinkId).toBe("link-nel");
      expect(props?.delivery?.targets.find((t) => t.linkId === "link-nel")?.recipient).toEqual(expect.objectContaining(nelRecipient));
      expect(screen.getByRole("button", { name: "File owner: @nel" })).toBeTruthy();
    });
  });

  it.each([
    ["remote/local ID collision", { target: "nel@peer", node: "peer", agentId: "a_nel", gatewayUrl: "http://127.0.0.1:8788" }],
    ["other Gateway", { target: "nel", agentId: "a_nel", gatewayUrl: "http://other-gateway.test" }],
    ["retired explicit agent ID", { target: "nel", agentId: "a_retired", gatewayUrl: "http://127.0.0.1:8788" }],
    ["name-only DM missing agentId and gatewayUrl", { target: "nel" }],
  ])("does not auto-pick a different agent from an active DM: %s", async (_case, params) => {
    setupCrossProjectRuntime();
    const port = portWith(null);
    port.getFileOwner = vi.fn(async () => ({
      path: PY_PATH, storageKind: "record" as const, owner: null, source: "none" as const,
      projectId: null, explicitlyCleared: false, lastWriter: null,
    }));
    hoisted.port = port;
    mainSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "dm", ...params },
    });
    const view = renderHook(() =>
      useFileReaderComments({ file: pyFile, historical: false, refreshFile: async () => undefined }),
    );
    await waitFor(() => expect(view.result.current.margin).toBeTruthy());
    act(() => {
      view.result.current.margin?.onFocus({
        kind: "place", path: PY_PATH, exact: true,
        block: { start: 1, end: 1, kind: "code" },
        blocks: [{ start: 1, end: 1, kind: "code" }],
        placement: { startLine: 1, endLine: 1, block: "code", anchor: "print('hi')" },
      });
    });
    // successor: the settled owner is the file owner chip's; the panel's delivery has no owner.
    const shown = () => <>{view.result.current.ownerControl}{view.result.current.panel}</>;
    const rendered = render(shown());
    await waitFor(() => {
      rendered.rerender(shown());
      const props = hoisted.panelProps.at(-1) as FileCommentPanelProps | undefined;
      expect(props?.delivery?.targets.map((target) => target.label)).toEqual(["nel", "organizer"]);
      expect(screen.getByRole("button", { name: "File owner: Unassigned" })).toBeTruthy();
    });
    const props = hoisted.panelProps.at(-1) as FileCommentPanelProps;
    expect(props.delivery?.ownerLinkId).toBeNull();
  });

  it("keeps choices available but suppresses legacy handle-only owner hints as resolved/default recipients in cross-project mode until explicit pick", async () => {
    const LEGACY_PATH = "/home/user/Downloads/temp/legacy-owned.py";
    const legacyFile = {
      path: LEGACY_PATH,
      contents: "print('legacy')\n",
      lines: 1,
      tokens: 3,
      size_bytes: 16,
      truncated: false,
      binary: false,
    };
    const { nelRecipient } = setupCrossProjectRuntime();
    let storedOwner: CommentFileOwnerView | null = {
      kind: "agent",
      id: "nel",
      label: "nel",
      recipient: null,
    };
    let storedSource: "mockup_owner" | "record" | "none" = "mockup_owner";
    const port = portWith(null);
    port.getFileOwner = vi.fn(async () => ({
      path: LEGACY_PATH,
      storageKind: "record" as const,
      owner: storedOwner,
      source: storedSource,
      projectId: null,
      explicitlyCleared: false,
      lastWriter: null,
    }));
    port.setFileOwner = vi.fn(async (_path, next) => {
      storedOwner = next;
      storedSource = next ? "record" : "none";
      return {
        path: LEGACY_PATH,
        storageKind: "record" as const,
        owner: storedOwner,
        source: storedSource,
        projectId: null,
        explicitlyCleared: next === null,
        lastWriter: null,
      };
    });
    vi.mocked(port.listThreads).mockResolvedValue({
      threads: [
        {
          thread: {
            id: "t-legacy",
            alias: "TH-1",
            title: null,
            state: "open",
            subjectAlias: null,
            entryCount: 1,
            createdAt: 10,
            closedAt: null,
            location: {
              path: LEGACY_PATH,
              block: "code",
              startLine: 1,
              endLine: 1,
              placedStartLine: 1,
              placedEndLine: 1,
              anchor: "print('legacy')",
              state: "placed",
              changeAlias: null,
            },
          },
          entries: [
            {
              id: "e-legacy-1",
              alias: "TH-1#1",
              threadId: "t-legacy",
              number: 1,
              author: { kind: "user", label: "Host" },
              provenance: "local",
              body: "Check legacy owner",
              createdAt: 10,
              delivery: [],
            },
          ],
          olderEntries: null,
        },
      ],
      olderThreads: null,
    });
    hoisted.port = port;

    const view = renderHook(() =>
      useFileReaderComments({ file: legacyFile, historical: false, refreshFile: async () => undefined }),
    );
    await waitFor(() => expect(view.result.current.margin?.marks).toHaveLength(1));

    act(() => {
      view.result.current.margin?.onFocus({
        kind: "place",
        path: LEGACY_PATH,
        exact: true,
        block: { start: 1, end: 1, kind: "code" },
        blocks: [{ start: 1, end: 1, kind: "code" }],
        placement: { startLine: 1, endLine: 1, block: "code", anchor: "print('legacy')" },
      });
    });

    const rendered = render(
      <>
        {view.result.current.ownerControl}
        {view.result.current.ownershipBar}
        {view.result.current.panel}
      </>,
    );

    await waitFor(() => {
      rendered.rerender(
        <>
          {view.result.current.ownerControl}
          {view.result.current.ownershipBar}
          {view.result.current.panel}
        </>,
      );
      const props = hoisted.panelProps.at(-1) as FileCommentPanelProps | undefined;
      expect(props?.delivery?.targets.map((t) => t.label)).toEqual(["nel", "organizer"]);
      expect(screen.getByRole("button", { name: "File owner: @nel" })).toBeTruthy();
    });

    // successor: the handle-only owner @nel is shown on the chip but does not resolve,
    // so the panel's delivery has no owner (no default recipient) until an explicit pick.
    const unresolvedProps = hoisted.panelProps.at(-1) as FileCommentPanelProps;
    expect(unresolvedProps.delivery?.targets.map((t) => t.label)).toEqual(["nel", "organizer"]);
    expect(unresolvedProps.delivery?.ownerLinkId).toBeNull();
    expect(unresolvedProps.delivery?.projectManagerLinkId).toBeNull();

    const chip = screen.getByRole("button", { name: "File owner: @nel" });
    expect(chip.getAttribute("data-tone")).toBe("warning");
    expect(screen.getByRole("button", { name: "Pick owner to send 1 comment" })).toBeTruthy();
    // nothing goes to the unresolved owner (only to whom a comment mentions).
    expect(screen.queryByRole("button", { name: "Send 1 comment to @nel" })).toBeNull();

    // Open the picker: both cross-project options are available, and @nel is NOT pre-checked.
    fireEvent.click(chip);
    // The controlled picker state lives in the hook's separate render root.
    rendered.rerender(
      <>
        {view.result.current.ownerControl}
        {view.result.current.ownershipBar}
        {view.result.current.panel}
      </>,
    );
    const nelOption = await screen.findByRole("menuitemradio", { name: /@nel/i });
    expect(nelOption.getAttribute("aria-checked")).toBe("false");
    expect(await screen.findByRole("menuitemradio", { name: /@organizer/i })).toBeTruthy();

    // Explicit pick binds exact recipient identity and resolves cleanly.
    fireEvent.click(nelOption);

    await waitFor(() => {
      rendered.rerender(
        <>
          {view.result.current.ownerControl}
          {view.result.current.ownershipBar}
          {view.result.current.panel}
        </>,
      );
      const props = hoisted.panelProps.at(-1) as FileCommentPanelProps | undefined;
      expect(props?.delivery?.ownerLinkId).toBe("link-nel");
      expect(port.setFileOwner).toHaveBeenLastCalledWith(LEGACY_PATH, expect.objectContaining({ recipient: nelRecipient }));
    });

    const resolvedProps = hoisted.panelProps.at(-1) as FileCommentPanelProps;
    expect(resolvedProps.delivery?.projectManagerLinkId).toBeNull();
    expect(screen.getByRole("button", { name: "File owner: @nel" }).getAttribute("data-tone")).toBe("agent");
    expect(screen.getByRole("button", { name: "Send 1 comment to @nel" })).toBeTruthy();
  });

  it("inspects regions.right active surface for project scope when main has none", async () => {
    hoisted.port = portWith(null);
    hoisted.layout.state.regions.right.activeSurfaceId = "right-nx";
    hoisted.layout.state.surfaces = {
      "right-nx": {
        id: "right-nx",
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        params: { mode: "dm", target: "nel", projectId: "p-right" },
      },
    };
    renderReader();
    await waitFor(() => expect(hoisted.deliveryFor.at(-1)).toBe("p-right"));
  });

  it("keeps file owner control in the header row at narrow (<= 520px) fold level without creating a disabled More row", () => {
    const decl = fileFrameDeclaration({
      path: PY_PATH,
      editing: false,
      dirty: false,
      findAvailable: true,
      ownerControl: <span data-testid="owner-chip">Owner</span>,
      onFind: () => undefined,
    });
    const { shown, folded } = splitFoldedItems(decl.items ?? [], 1);
    expect(shown.some((item) => item.id === "owner")).toBe(true);
    expect(folded.some((item) => item.id === "owner")).toBe(false);
  });

  it("focuses the requested file comment thread when requestedThreadFocus matches the active file path and ignores mismatched paths", async () => {
    hoisted.port = portWith(null);
    const { result, rerender } = renderHook(
      ({ requestedThreadFocus }: { requestedThreadFocus: { path: string; threadAlias: string; nonce: number } | null }) =>
        useFileReaderComments({
          file,
          historical: false,
          refreshFile: async () => undefined,
          requestedThreadFocus,
        }),
      { initialProps: { requestedThreadFocus: { path: "/other/file.md", threadAlias: "TH-99", nonce: 1 } } },
    );

    expect(result.current.margin?.focus).toBeNull();

    rerender({ requestedThreadFocus: { path: file.path, threadAlias: "TH-398", nonce: 2 } });
    await waitFor(() =>
      expect(result.current.margin?.focus).toEqual({
        kind: "thread",
        path: file.path,
        threadAlias: "TH-398",
      }),
    );
  });
});
