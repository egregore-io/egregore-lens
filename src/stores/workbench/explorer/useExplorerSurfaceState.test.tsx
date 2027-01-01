// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { createSurfaceStateStore } from "@/stores/workbench/engine/surfaceStateSlice";
import { filesSurfaceState, readFilesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import { useToasts } from "@/stores/toasts";
import { useFileEditing } from "./useFileEditing";
import {
  createDefaultLayout,
  createIdFactory,
  type SurfaceInstanceStateContract,
} from "@/ui/workbench/protocol";

const {
  mockBeginWorkspaceFileEdit,
  mockProbeNativeFileManager,
  mockFileManagerInvoke,
  mockFileManagerRefresh,
  mockExplorerPort,
  mockReadFile,
  mockReadWorkspaceTree,
  mockSaveWorkspaceFileEdit,
  mockScaffoldMode,
  mockScaffoldState,
} = vi.hoisted(() => ({
  mockBeginWorkspaceFileEdit: vi.fn(),
  mockProbeNativeFileManager: vi.fn(),
  mockFileManagerInvoke: vi.fn(),
  mockFileManagerRefresh: vi.fn(),
  mockExplorerPort: {
    useCurrentSessionId: () => "session-1",
    getUserHomePath: vi.fn(),
    readFile: vi.fn(),
    readWorkspaceTree: vi.fn(),
    beginWorkspaceFileEdit: vi.fn(),
    saveWorkspaceFileEdit: vi.fn(),
    beginBinaryWorkspaceFileEdit: vi.fn(),
    saveBinaryWorkspaceFileEdit: vi.fn(),
    discardBinaryWorkspaceFileEdit: vi.fn(),
    probeNativeFileManager: vi.fn(),
  },
  mockReadFile: vi.fn(),
  mockReadWorkspaceTree: vi.fn(),
  mockSaveWorkspaceFileEdit: vi.fn(),
  // `cold` is what scaffolds.get_scaffold_state returns for a session with no
  // live agent: a successful read of `{}`.
  mockScaffoldMode: { cold: false },
  mockScaffoldState: {
    files: {},
    working_dir: "/repo",
    active_directory: null,
  } as {
    files: Record<string, unknown>;
    working_dir: string | null;
    active_directory: string | null;
  },
}));

vi.mock("@/ports", () => ({
  useExplorerPort: () => mockExplorerPort,
}));

vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldControl: () => ({
    invoke: mockFileManagerInvoke,
    refresh: mockFileManagerRefresh,
  }),
  useScaffoldState: () => ({
    state: mockScaffoldMode.cold ? {} : mockScaffoldState,
    status: "ready",
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useSessionStore: () => ({
    toolCalls: [],
  }),
}));

import { useExplorerSurfaceState } from "./useExplorerSurfaceState";
import { requestExplorerFileOpen } from "./explorerOpenRequests";

let filesSurfaceSequence = 0;

function renderExplorerHook(
  input: Exclude<Parameters<typeof useExplorerSurfaceState>[0], null> = {},
) {
  const { contract } = createFilesStateHarness(
    `files-test-${++filesSurfaceSequence}`,
  );
  return renderHook(() =>
    useExplorerSurfaceState({ ...input, instanceState: contract }),
  );
}

function fileResult(path: string): WorkspaceFileReadResult {
  return {
    binary: false,
    contents: `contents:${path}`,
    lines: 1,
    path,
    size_bytes: path.length,
    tokens: 2,
    ...({ [["trunca", "ted"].join("")]: false } as object),
  } as WorkspaceFileReadResult;
}

// Edit binds only the file of the live selection: show it first, as Files does.
async function show(current: () => { selectOpenFile: (path: string) => Promise<void> }, path: string) {
  await act(async () => {
    await current().selectOpenFile(path);
  });
}

function createFilesStateHarness(surfaceId: string): {
  contract: SurfaceInstanceStateContract;
} {
  const store = createSurfaceStateStore();
  const layout = createDefaultLayout(createIdFactory());
  layout.surfaces = {
    [surfaceId]: {
      closePolicy: "close-region-if-last",
      id: surfaceId,
      kind: "files",
      regionAffinity: "right",
      title: "Files",
    },
  };
  store.getState().reconcile(layout, () => filesSurfaceState);
  return {
    contract: {
      get snapshot() {
        return store.getState().records[surfaceId]!.snapshot;
      },
      patch: (patch) => store.getState().patch(surfaceId, patch),
      reset: () => store.getState().reset(surfaceId),
    },
  };
}

describe("useExplorerSurfaceState", () => {
  it("same pane close completion preserves a newly re-opened tab",async()=>{
    mockReadFile.mockImplementation(async(p:string)=>fileResult(p));
    const a="/repo/A.md";
    mockScaffoldState.files={[a]:{attrs:{path:a},aux:{source:"first",total_lines:1,tokens:1}}};
    const view=switchedPane();
    await show(()=>view.result.current,a);
    let done!:()=>void;mockFileManagerInvoke.mockImplementationOnce(()=>new Promise<void>(r=>{done=r;}));
    let pending!:Promise<void>;act(()=>{pending=view.result.current.closeOpenFile(a);});
    await show(()=>view.result.current,"/repo/B.md");
    await act(async()=>{await view.result.current.openFile({path:a,name:"A.md",is_dir:false});});
    expect(view.result.current.activePath).toBe(a);
    mockScaffoldState.files={};
    await act(async()=>{done();await pending;});
    expect(view.result.current.activePath).toBe(a);
    expect(view.result.current.openPaths).toContain(a);
  });
  it("does not bind a different canonical file after a background admission read",async()=>{
    const selected="/repo/current/notes.md";
    mockScaffoldMode.cold=true;
    let target="/repo/chapter1/notes.md";
    mockReadFile.mockImplementation(async()=>fileResult(target));
    mockBeginWorkspaceFileEdit.mockImplementation(async()=>({editable:true,path:target,grant_id:"new",text:fileResult(target).contents}));
    const {result}=renderExplorerHook();
    await act(async()=>{await result.current.openFile({name:"notes.md",path:selected,is_dir:false});});
    const displayed=result.current.activeFile!;
    expect(displayed.path).toBe(target);
    target="/repo/chapter2/notes.md";
    await expect(result.current.openFileEdit(displayed)).rejects.toThrow();
  });
  it("a close completion cannot remove the rebound session selection",async()=>{
    mockReadFile.mockImplementation(async(p:string)=>fileResult(p));
    mockScaffoldState.files={"/repo/A.md":{attrs:{path:"/repo/A.md"},aux:{source:"first",total_lines:1,tokens:1}}};
    const view=switchedPane();
    await show(()=>view.result.current,"/repo/A.md");
    let done!:()=>void;
    mockFileManagerInvoke.mockImplementationOnce(()=>new Promise<void>(r=>{done=r;}));
    let pending!:Promise<void>;
    act(()=>{pending=view.result.current.closeOpenFile("/repo/A.md");});
    mockScaffoldState.files={};
    view.rerender({id:"second"});
    await show(()=>view.result.current,"/repo/A.md");
    expect(view.result.current.activePath).toBe("/repo/A.md");
    await act(async()=>{done();await pending;});
    expect(view.result.current.activePath).toBe("/repo/A.md");
  });
  it("a context-backed selected file opens on disk when the native manager has gone cold",async()=>{
    mockScaffoldState.files={"/repo/A.md":{attrs:{path:"/repo/A.md"},aux:{source:"baseline",total_lines:1,tokens:1}}};
    mockProbeNativeFileManager.mockResolvedValueOnce("absent");
    mockBeginWorkspaceFileEdit.mockImplementationOnce(async(path:string,visitId:string)=>{
      const admitted = mockReadFile.mock.calls.some(([p,options])=>p===path && options.visitId===visitId);
      return {path,editable:admitted,text:"baseline",grant_id:admitted?"ok":null,reason:"not opened in Files"};
    });
    const view=switchedPane();
    await show(()=>view.result.current,"/repo/A.md");
    expect(view.result.current.activeFile?.contents).toBe("baseline");
    await expect(view.result.current.openFileEdit(view.result.current.activeFile!)).resolves.toMatchObject({writer:"workspace"});
  });
  it("previous: B loading blocks the old A binding",async()=>{
    mockReadFile.mockImplementation(async(p:string)=>fileResult(p));
    const {result}=renderExplorerHook();
    await show(()=>result.current,"/repo/A.md");
    let done!:(v:any)=>void;
    mockReadFile.mockImplementationOnce(()=>new Promise(r=>{done=r;}));
    let pending!:Promise<void>;
    act(()=>{pending=result.current.selectOpenFile("/repo/B.md");});
    expect(result.current.fileLoading).toBe(true);
    expect(result.current.canEditFile).toBe(false);
    await expect(result.current.openFileEdit(result.current.activeFile!)).rejects.toThrow();
    await act(async()=>{done(fileResult("/repo/B.md"));await pending;});
  });
  const switchedPane = () => {
    const { contract } = createFilesStateHarness("review");
    return renderHook(({id}) => useExplorerSurfaceState({
      contextScopeBinding:{mode:"fixed",target:{kind:"egregore.session",id}},
      contextScopeSnapshot:{},instanceState:contract
    }),{initialProps:{id:"first"}});
  };
  it("a completed workspace save must not admit old path into a rebound session visit", async () => {
    mockProbeNativeFileManager.mockResolvedValueOnce("absent");
    mockReadFile.mockImplementation(async (p:string) => fileResult(p));
    const view = switchedPane();
    await show(() => view.result.current,"/repo/A.md");
    const bound = await view.result.current.openFileEdit(view.result.current.activeFile!);
    let done!: (v:any)=>void;
    mockSaveWorkspaceFileEdit.mockImplementationOnce(() => new Promise(resolve => {done = resolve;}));
    const pending = view.result.current.saveFile(bound,"new","test-save");
    view.rerender({id:"second"});
    await show(() => view.result.current,"/repo/B.md");
    const visitB = mockReadFile.mock.calls.at(-1)![1].visitId;
    mockReadFile.mockClear();
    await act(async () => { done({status:"saved"}); await pending; });
    expect(mockReadFile.mock.calls.some(([p,o])=>p==="/repo/A.md" && o.visitId===visitB)).toBe(false);
  });
  it("native save refresh cannot replace same-path preview in different bound session", async () => {
    mockReadFile.mockImplementation(async (p:string) => ({...fileResult(p),contents:"second-session view"}));
    const view = switchedPane();
    await show(() => view.result.current,"/repo/A.md");
    const bound = await view.result.current.openFileEdit(view.result.current.activeFile!);
    expect(bound.writer).toBe("session");
    let done!: (v:any)=>void;
    mockFileManagerRefresh.mockImplementationOnce(() => new Promise(resolve => {done = resolve;}));
    let pending!: Promise<any>;
    await act(async () => {pending = view.result.current.saveFile(bound,"old-session refresh","test-native");});
    view.rerender({id:"second"});
    await show(() => view.result.current,"/repo/A.md");
    expect(view.result.current.activeFile?.contents).toBe("second-session view");
    await act(async () => { done(null); await pending; });
    expect(view.result.current.activeFile?.contents).toBe("second-session view");
  });
  it("new blank tab retires a pending file read", async () => {
    let done!: (v:any)=>void;
    mockReadFile.mockImplementationOnce(() => new Promise(resolve => {done = resolve;}));
    const {result} = renderExplorerHook();
    let pending!: Promise<void>;
    act(() => { pending = result.current.selectOpenFile("/repo/A.md"); });
    act(() => {result.current.startNewFileTab();});
    await act(async () => {done(fileResult("/repo/A.md"));await pending;});
    expect(result.current.activeFile).toBeNull();
  });
  afterEach(cleanup);

  beforeEach(() => {
    vi.clearAllMocks();
    mockScaffoldMode.cold = false;
    mockExplorerPort.readFile = mockReadFile;
    mockExplorerPort.readWorkspaceTree = mockReadWorkspaceTree;
    mockExplorerPort.beginWorkspaceFileEdit = mockBeginWorkspaceFileEdit;
    mockExplorerPort.saveWorkspaceFileEdit = mockSaveWorkspaceFileEdit;
    mockExplorerPort.probeNativeFileManager = mockProbeNativeFileManager;
    // The backend's answer for THIS session at Edit: a live file_manager or none.
    mockProbeNativeFileManager.mockImplementation(async () =>
      mockScaffoldMode.cold ? "absent" : "bound",
    );
    mockBeginWorkspaceFileEdit.mockImplementation(async (path: string) => ({
      path,
      editable: true,
      reason: null,
      grant_id: `grant:${path}`,
      text: "exact on-disk text\n",
      size_bytes: 19,
      sha256: "0".repeat(64),
      line_ending: "lf",
      bom: false,
    }));
    mockSaveWorkspaceFileEdit.mockImplementation(async (input: { path: string }) => ({
      path: input.path,
      status: "saved",
      refusal: null,
      message: null,
      written: true,
      replayed: false,
      size_bytes: 5,
    }));
    mockExplorerPort.getUserHomePath.mockResolvedValue("/home/tester");
    mockScaffoldState.files = {};
    mockScaffoldState.working_dir = "/repo";
    mockFileManagerRefresh.mockResolvedValue({
      state: mockScaffoldState,
      status: "ready",
    });
    mockReadWorkspaceTree.mockResolvedValue({
      root: { name: "repo", path: "/repo", is_dir: true, children: [] },
    });
    mockReadFile.mockResolvedValue({
      binary: false,
      contents: "export const answer = 42;",
      lines: 1,
      path: "/repo/src/example.ts",
      size_bytes: 25,
      tokens: 7,
      truncated: false,
    });
  });

  it("refreshes the exact disk preview only after its metadata revision changes", async () => {
    const path = "/repo/current.txt";
    const file = { ...fileResult(path), contents: "old", file_stamp: "one" };
    const view = renderExplorerHook();
    mockReadFile.mockResolvedValueOnce(file);
    await act(async () => { await view.result.current.selectOpenFile(path); });
    const visit = view.result.current.fileVisit;
    mockReadFile.mockResolvedValueOnce({ ...file, contents: "" });
    await act(async () => { await view.result.current.refreshCleanPreview(file, () => true); });
    expect(mockReadFile).toHaveBeenCalledTimes(2);
    expect(mockReadFile.mock.lastCall).toEqual([path, { cwd: "/repo", expectedPath: path, maxBytes: 0 }]);
    expect(view.result.current.activeFile).toBe(file);

    const changed = { ...file, contents: "new", file_stamp: "two" };
    mockReadFile.mockResolvedValueOnce({ ...changed, contents: "" }).mockResolvedValueOnce(changed);
    await act(async () => { await view.result.current.refreshCleanPreview(file, () => true); });
    expect(mockReadFile.mock.lastCall).toEqual([path, { cwd: "/repo", expectedPath: path }]);
    expect(view.result.current.activeFile).toBe(changed);
    expect(view.result.current.fileVisit).toBe(visit);
  });

  it("drops a late preview when a new tab owns the pane or the reader suspends", async () => {
    const path = "/repo/current.txt";
    const file = { ...fileResult(path), contents: "old", file_stamp: "one" };
    const changed = { ...file, contents: "new", file_stamp: "two" };
    const view = renderExplorerHook();
    mockReadFile.mockResolvedValueOnce(file);
    await act(async () => { await view.result.current.selectOpenFile(path); });

    let stillReading = true;
    let pending!: Promise<void>;
    let complete!: (file: WorkspaceFileReadResult) => void;
    mockReadFile.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    act(() => { pending = view.result.current.refreshCleanPreview(file, () => stillReading); });
    stillReading = false;
    await act(async () => { complete({ ...changed, contents: "" }); await pending; });
    expect(mockReadFile).toHaveBeenCalledTimes(2);
    expect(view.result.current.activeFile).toBe(file);

    mockReadFile.mockResolvedValueOnce({ ...changed, contents: "" });
    mockReadFile.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await act(async () => { pending = view.result.current.refreshCleanPreview(file, () => true); });
    const other = fileResult("/repo/other.txt");
    mockReadFile.mockResolvedValueOnce(other);
    await act(async () => { await view.result.current.selectOpenFile(other.path); });
    await act(async () => { complete(changed); await pending; });
    expect(view.result.current.activeFile).toBe(other);
    await act(async () => { await view.result.current.selectOpenFile(path); });
    expect(view.result.current.activeFile).toBe(file);
  });

  // Reviewer's sequence, verbatim; the assertion marked INVERTED replaces his broken-outcome one.
  // Reviewer's sequence, verbatim; assertions marked INVERTED replace his broken-outcome ones.
  it("S1's pending close leaves S2's independently opened tab at the same path alone",async()=>{
    const {contract}=createFilesStateHarness("old-close");const file=fileResult("/repo/shared.txt");
    mockReadFile.mockImplementation(async()=>file);
    mockScaffoldState.files={[file.path]:{attrs:{path:file.path},aux:{source:"S1",total_lines:1,tokens:2}}};
    const view=renderHook(({id})=>useExplorerSurfaceState({instanceState:contract,contextScopeBinding:{mode:"fixed",target:{kind:"egregore.session",id}},contextScopeSnapshot:{}}),{initialProps:{id:"S1"}});
    await act(async()=>{await view.result.current.selectOpenFile(file.path)});
    let done!:()=>void;mockFileManagerInvoke.mockImplementationOnce(()=>new Promise<void>(r=>{done=r}));
    let pending!:Promise<void>;act(()=>{pending=view.result.current.closeOpenFile(file.path)});
    expect(mockFileManagerInvoke).toHaveBeenCalledWith("close",{path:file.path});
    mockScaffoldState.files={};view.rerender({id:"S2"});
    await act(async()=>{await view.result.current.selectOpenFile(file.path)});
    expect(view.result.current.activeFile?.path).toBe(file.path);
    await act(async()=>{done();await pending});
    // INVERTED: were activePath null and openPaths without the file.
    expect(view.result.current.activePath).toBe(file.path);expect(view.result.current.openPaths).toContain(file.path);
  });
  // Reviewer's sequence; assertions marked INVERTED replace his broken-outcome ones. One
  // SEQUENCE CHANGE: the harness passes owner: host.editOwner, as the real FileViewer does.
  it("rebind to a new session same path keeps the old draft recoverable but neither editable nor sendable",async()=>{
    const {contract}=createFilesStateHarness("draft-rebind");const file=fileResult("/repo/shared.txt");
    mockReadFile.mockImplementation(async()=>file);mockScaffoldMode.cold=true;
    const view=renderHook(({id})=>{
      const host=useExplorerSurfaceState({instanceState:contract,contextScopeBinding:{mode:"fixed",target:{kind:"egregore.session",id}},contextScopeSnapshot:{}});
      const edit=useFileEditing({file:host.activeFile,visit:host.fileVisit,owner:host.editOwner,canEdit:host.canEditFile,openEdit:host.openFileEdit,openWorkspaceEdit:host.openWorkspaceFileEdit,saveFile:host.saveFile});return {host,edit};
    },{initialProps:{id:"S1"}});
    await act(async()=>{await view.result.current.host.selectOpenFile(file.path)});
    await act(async()=>{await view.result.current.edit.begin()});act(()=>view.result.current.edit.setDraft("S1 new text"));
    const oldVisit=mockBeginWorkspaceFileEdit.mock.calls[0]![1];
    view.rerender({id:"S2"});
    await act(async()=>{await view.result.current.host.selectOpenFile(file.path)});
    expect(mockReadFile.mock.lastCall?.[1].visitId).not.toBe(oldVisit);
    // INVERTED: was editing true. The S1 draft is kept (recoverable) but not editable here.
    expect(view.result.current.edit.editing).toBe(false);expect(view.result.current.edit.draft).toBe("S1 new text");
    expect(view.result.current.edit.staleDraft).toBe(true);
    act(()=>view.result.current.edit.requestSave());await act(async()=>{await view.result.current.edit.confirmSave()});
    // INVERTED: was called with the old grant and visit. No port call at all.
    expect(mockSaveWorkspaceFileEdit).not.toHaveBeenCalled();
  });
  // Reviewer's sequence, verbatim; the assertion marked INVERTED replaces his broken-outcome one.
  it("remove-from-context refusal from an unmounted pane publishes no global toast",async()=>{
    const toastView=renderHook(()=>useToasts());let reject!:(e:Error)=>void;
    mockFileManagerInvoke.mockImplementationOnce(()=>new Promise((_r,j)=>{reject=j}));
    const view=renderExplorerHook();let pending!:Promise<void>;
    act(()=>{pending=view.result.current.removeFileFromContext("/repo/fixture.txt")});view.unmount();
    await act(async()=>{reject(new Error("unmounted remove refused"));await pending});
    // INVERTED: was true.
    expect(toastView.result.current.some(t=>t.message.includes("unmounted remove refused"))).toBe(false);
  });
  it("an old native save completes after rebind without replacing the new session's current bytes",async()=>{
    const {contract}=createFilesStateHarness("old-save-visit");
    const file=fileResult("/repo/shared.txt");
    mockReadFile.mockImplementation(async()=>({...file,contents:"current bytes"}));
    let done!:()=>void;
    mockFileManagerInvoke.mockImplementation(async(op:string)=>{if(op==="edit_exact") await new Promise<void>(r=>{done=r})});
    const view=renderHook(({id})=>useExplorerSurfaceState({instanceState:contract,contextScopeBinding:{mode:"fixed",target:{kind:"egregore.session",id}},contextScopeSnapshot:{}}),{initialProps:{id:"old"}});
    await act(async()=>{await view.result.current.selectOpenFile(file.path)});
    const binding=await view.result.current.openFileEdit(view.result.current.activeFile!);
    let save!:Promise<WorkspaceFileReadResult>;await act(async()=>{save=view.result.current.saveFile(binding,"stale old-session text","test-id")});
    view.rerender({id:"new"});await waitFor(()=>expect(view.result.current.sessionId).toBe("new"));
    await act(async()=>{await view.result.current.selectOpenFile(file.path)});
    expect(view.result.current.activeFile?.contents).toBe("current bytes");
    await act(async()=>{done();await save});
    // INVERTED: was "stale old-session text".
    expect(view.result.current.activeFile?.contents).toBe("current bytes");
  });
  // Reviewer's sequence, verbatim; the assertion marked INVERTED replaces his broken-outcome one.
  it("a pending file read does not reopen the file in place of the selected new tab",async()=>{
    const file=fileResult("/repo/pending.md");
    let done!:()=>void;
    mockReadFile.mockImplementationOnce(()=>new Promise(r=>{done=()=>r(file)}));
    const view=renderExplorerHook();
    let pending!:Promise<void>;act(()=>{pending=view.result.current.selectOpenFile(file.path)});
    act(()=>view.result.current.startNewFileTab());
    expect(view.result.current.newFileTabActive).toBe(true);
    expect(view.result.current.activeFile).toBe(null);
    await act(async()=>{done();await pending});
    // INVERTED: was activeFile.path === file.path (the old read reopened the file).
    expect(view.result.current.activeFile).toBe(null);
    expect(view.result.current.newFileTabActive).toBe(true);
  });
  it("keeps Files tabs and active path across renderer remount", async () => {
    const { contract } = createFilesStateHarness("files-right");
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    const first = renderHook(() =>
      useExplorerSurfaceState({ instanceState: contract }),
    );
    await act(async () => {
      await first.result.current.selectOpenFile("/workspace/a.ts");
      await first.result.current.selectOpenFile("/workspace/b.ts");
    });
    act(() => first.result.current.selectOpenFileTab("/workspace/a.ts"));
    act(() => first.result.current.toggleTree());
    first.unmount();

    const second = renderHook(() =>
      useExplorerSurfaceState({ instanceState: contract }),
    );
    expect(second.result.current.openPaths).toEqual([
      "/workspace/a.ts",
      "/workspace/b.ts",
    ]);
    expect(second.result.current.activePath).toBe("/workspace/a.ts");
    expect(second.result.current.treeOpen).toBe(true);
  });

  it("review: a pending B selection does not offer the old A binding", async () => {
    mockReadFile.mockImplementation(async (p: string) => fileResult(p));
    const { result } = renderExplorerHook();
    await act(async () => { await result.current.selectOpenFile("/repo/A.md"); });
    let done!: (value: WorkspaceFileReadResult) => void;
    mockReadFile.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    act(() => { void result.current.selectOpenFile("/repo/B.md"); });
    expect(result.current.activePath).toBe("/repo/B.md");
    expect(result.current.fileLoading).toBe(true);
    const stale = result.current.activeFile;
    let chosen: string | null = null;
    if (stale && result.current.canEditFile) chosen = (await result.current.openFileEdit(stale)).path;
    await act(async () => { done(fileResult("/repo/B.md")); });
    expect(chosen).not.toBe("/repo/A.md");
  });

  it("keeps the files it has shown in order, through going back, closing, another name and a new start", async () => {
    const { contract } = createFilesStateHarness("files-steps");
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    const steps = () => {
      const { visited, visitedAt } = readFilesSurfaceState(contract);
      return [visited.join(" "), visitedAt];
    };
    const first = renderHook(() => useExplorerSurfaceState({ instanceState: contract }));
    for (const path of ["/a", "/b", "/b", "/c"]) await show(() => first.result.current, path);
    expect(steps()).toEqual(["/a /b /c", 2]);
    // One step back is no new step; another file from there drops what lay ahead.
    act(() => contract.patch({ visitedAt: 1 }));
    await show(() => first.result.current, "/b");
    expect(steps()).toEqual(["/a /b /c", 1]);
    await show(() => first.result.current, "/d");
    expect(steps()).toEqual(["/a /b /d", 2]);
    await act(() => first.result.current.renameOpenFile("/d", "/e"));
    expect(steps()).toEqual(["/a /b /e", 2]);
    // Closing leads to the neighbour, and the closed one stays behind it.
    await act(() => first.result.current.closeOpenFile("/e"));
    expect(steps()).toEqual([`/a /b /e ${first.result.current.activePath}`, 3]);
    first.unmount();
    renderHook(() => useExplorerSurfaceState({ instanceState: contract }));
    expect(steps()[1]).toBe(3);
  });

  it("keeps Files state isolated by surface id", async () => {
    const right = createFilesStateHarness("files-right");
    const main = createFilesStateHarness("files-main");
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    const rightHook = renderHook(() =>
      useExplorerSurfaceState({ instanceState: right.contract }),
    );
    const mainHook = renderHook(() =>
      useExplorerSurfaceState({ instanceState: main.contract }),
    );

    await act(async () => {
      await rightHook.result.current.selectOpenFile("/workspace/right.ts");
      await mainHook.result.current.selectOpenFile("/workspace/main.ts");
    });

    expect(right.contract.snapshot.openPaths).toEqual(["/workspace/right.ts"]);
    expect(main.contract.snapshot.openPaths).toEqual(["/workspace/main.ts"]);
  });

  it("rehydrates path-backed tabs when a remounted pane selects them", async () => {
    const { contract } = createFilesStateHarness("files-right");
    contract.patch({
      activePath: "/workspace/a.ts",
      openPaths: ["/workspace/a.ts", "/workspace/b.ts"],
    });
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    const { result } = renderHook(() =>
      useExplorerSurfaceState({ instanceState: contract }),
    );

    await waitFor(() => {
      expect(result.current.activeFile?.path).toBe("/workspace/a.ts");
    });
    act(() => result.current.selectOpenFileTab("/workspace/b.ts"));
    await waitFor(() => {
      expect(result.current.activeFile?.path).toBe("/workspace/b.ts");
    });
    expect(mockReadFile).toHaveBeenCalledWith(
      "/workspace/b.ts",
      expect.any(Object),
    );
  });

  it("adds preview-opened files to the local tab strip without syncing context", async () => {
    const { result } = renderExplorerHook();

    await act(async () => {
      await result.current.openFile({
        name: "example.ts",
        path: "/repo/src/example.ts",
        is_dir: false,
      });
    });

    await waitFor(() => {
      expect(result.current.activeFile?.path).toBe("/repo/src/example.ts");
    });
    // An unbound pane still offers the session-independent workspace edit.
    expect(result.current.canEditFile).toBe(true);
    expect(result.current.fileEditWriter).toBe("workspace");
    expect(result.current.openPaths).toEqual([
      "/repo/src/example.ts",
    ]);
    expect(mockFileManagerInvoke).not.toHaveBeenCalledWith("read", {
      path: "/repo/src/example.ts",
    });
  });

  it("opens a requested file beside existing tabs without syncing context", async () => {
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: "fixed",
        target: { kind: "egregore.session", id: "session-1" },
      },
    });
    await act(async () => {
      await result.current.selectOpenFile("/repo/original.md");
      await result.current.selectOpenFile("/repo/another.md");
    });

    act(() => requestExplorerFileOpen("/repo/linked.md"));

    await waitFor(() => {
      expect(result.current.activeFile?.path).toBe("/repo/linked.md");
    });
    expect(result.current.activePath).toBe("/repo/linked.md");
    expect(result.current.openPaths).toEqual([
      "/repo/original.md",
      "/repo/another.md",
      "/repo/linked.md",
    ]);
    expect(result.current.sessionId).toBe("session-1");
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  it("focuses an already-open requested file without duplicating or rereading it", async () => {
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    const { result } = renderExplorerHook();
    await act(async () => {
      await result.current.selectOpenFile("/repo/linked.md");
      await result.current.selectOpenFile("/repo/original.md");
    });
    mockReadFile.mockClear();

    act(() => requestExplorerFileOpen("/repo/linked.md"));

    await waitFor(() => {
      expect(result.current.activeFile?.path).toBe("/repo/linked.md");
    });
    expect(result.current.activePath).toBe("/repo/linked.md");
    expect(result.current.openPaths).toEqual([
      "/repo/linked.md",
      "/repo/original.md",
    ]);
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  it("consumes a pre-mount file request without replaying it after remount", async () => {
    const { contract } = createFilesStateHarness("files-request-remount");
    contract.patch({
      activePath: "/repo/original.md",
      openPaths: ["/repo/original.md"],
    });
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    requestExplorerFileOpen("/repo/linked.md");
    const first = renderHook(() =>
      useExplorerSurfaceState({ instanceState: contract }),
    );
    await waitFor(() => {
      expect(first.result.current.activeFile?.path).toBe("/repo/linked.md");
    });
    await act(async () => {
      await first.result.current.selectOpenFile("/repo/original.md");
    });
    first.unmount();
    mockReadFile.mockClear();

    const second = renderHook(() =>
      useExplorerSurfaceState({ instanceState: contract }),
    );

    await waitFor(() => {
      expect(second.result.current.activeFile?.path).toBe("/repo/original.md");
    });
    expect(second.result.current.openPaths).toEqual([
      "/repo/original.md",
      "/repo/linked.md",
    ]);
    expect(second.result.current.activePath).toBe("/repo/original.md");
    expect(mockReadFile).not.toHaveBeenCalledWith(
      "/repo/linked.md",
      expect.anything(),
    );
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  // A path clicked in chat while Files is not on screen (an agent's session
  // lane keeps its brief in the right rail) mounts the pane with the request
  // pending. React mounts, unmounts and mounts every new pane in development
  // (StrictMode): the first mount's read was retired and the request already
  // consumed, so the pane showed loading until the path was entered again.
  it("loads a file asked for from chat when that click mounts the pane twice (StrictMode)", async () => {
    const { contract } = createFilesStateHarness("files-request-strict");
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    requestExplorerFileOpen("/repo/notes/design.md");
    const view = renderHook(
      () => useExplorerSurfaceState({ instanceState: contract }),
      { wrapper: StrictMode },
    );
    await waitFor(() => {
      expect(view.result.current.activeFile?.path).toBe("/repo/notes/design.md");
    });
    expect(view.result.current.fileLoading).toBe(false);
    expect(view.result.current.fileError).toBeNull();
    expect(view.result.current.activePath).toBe("/repo/notes/design.md");
    expect(view.result.current.openPaths).toEqual(["/repo/notes/design.md"]);
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  it("loads a chat-requested file beside restored tabs when the pane mounts twice", async () => {
    const { contract } = createFilesStateHarness("files-request-strict-tabs");
    contract.patch({
      activePath: "/repo/original.md",
      openPaths: ["/repo/original.md"],
    });
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    requestExplorerFileOpen("/repo/linked.md");
    const view = renderHook(
      () => useExplorerSurfaceState({ instanceState: contract }),
      { wrapper: StrictMode },
    );
    await waitFor(() => {
      expect(view.result.current.activeFile?.path).toBe("/repo/linked.md");
    });
    expect(view.result.current.fileLoading).toBe(false);
    expect(view.result.current.activePath).toBe("/repo/linked.md");
    expect(view.result.current.openPaths).toEqual([
      "/repo/original.md",
      "/repo/linked.md",
    ]);
  });

  it("shows the error for a missing chat-requested file when the pane mounts twice", async () => {
    const { contract } = createFilesStateHarness("files-request-strict-missing");
    mockReadFile.mockImplementation(async (path: string) => {
      throw new Error(
        `Error invoking remote method 'lens:invoke': Error: workspace.read_workspace_file: No file at ${path}`,
      );
    });
    requestExplorerFileOpen("/repo/missing.md");
    const view = renderHook(
      () => useExplorerSurfaceState({ instanceState: contract }),
      { wrapper: StrictMode },
    );
    await waitFor(() => {
      expect(view.result.current.fileError).not.toBeNull();
    });
    expect(view.result.current.fileError).toBe("No file at /repo/missing.md");
    expect(view.result.current.fileLoading).toBe(false);
    expect(view.result.current.activeFile).toBeNull();
    expect(view.result.current.activePath).toBe("/repo/missing.md");
  });

  it("delivers targetSurfaceId-bound opens only to the addressed Files seat and respects its leave guard", async () => {
    mockReadFile.mockImplementation(async (path: string) => ({
      binary: false,
      contents: `contents:${path}`,
      lines: 1,
      path,
      size_bytes: path.length,
      tokens: 2,
      truncated: false,
    }));
    const mainHarness = createFilesStateHarness("files-main-seat");
    const rightHarness = createFilesStateHarness("files-right-seat");
    let pendingProceed: (() => void) | null = null;
    const rightGuard = vi.fn((_path: string, run: () => void) => {
      pendingProceed = run;
    });

    const mainView = renderHook(() =>
      useExplorerSurfaceState({
        instanceState: mainHarness.contract,
        surfaceId: "files-main-seat",
      }),
    );
    const rightView = renderHook(() =>
      useExplorerSurfaceState({
        instanceState: rightHarness.contract,
        surfaceId: "files-right-seat",
        onExternalFileOpen: rightGuard,
      }),
    );

    await act(async () => {
      await mainView.result.current.selectOpenFile("/repo/deck.pptx");
      await rightView.result.current.selectOpenFile("/repo/dirty-slides.pptx");
    });

    act(() => {
      requestExplorerFileOpen("/repo/notes.md", {
        targetSurfaceId: "files-right-seat",
      });
    });

    // Originating main pane must never consume or replace its own open file.
    expect(mainView.result.current.activePath).toBe("/repo/deck.pptx");
    // Target right seat runs through its leave guard before replacing its dirty file.
    expect(rightGuard).toHaveBeenCalledTimes(1);
    expect(rightGuard).toHaveBeenCalledWith("/repo/notes.md", expect.any(Function));
    expect(rightView.result.current.activePath).toBe("/repo/dirty-slides.pptx");

    // Only after the guard confirms does the target seat switch to the requested file.
    await act(async () => {
      pendingProceed?.();
    });
    await waitFor(() => {
      expect(rightView.result.current.activePath).toBe("/repo/notes.md");
    });
    expect(mainView.result.current.activePath).toBe("/repo/deck.pptx");
  });

  it("starts a path draft without discarding real tabs and materializes the selected file", async () => {
    mockReadFile.mockImplementation(async (path: string) => ({
      binary: false,
      contents: `contents:${path}`,
      lines: 1,
      path,
      size_bytes: path.length,
      tokens: 2,
      truncated: false,
    }));
    const { result } = renderExplorerHook();

    await act(async () => {
      await result.current.selectOpenFile("/repo/first.md");
      await result.current.selectOpenFile("/repo/second.ts");
    });
    expect(result.current.openPaths).toEqual([
      "/repo/first.md",
      "/repo/second.ts",
    ]);

    act(() => result.current.startNewFileTab());
    expect(result.current.newFileTabActive).toBe(true);
    expect(result.current.activePath).toBeNull();
    expect(result.current.activeFile).toBeNull();
    expect(result.current.openPaths).toEqual([
      "/repo/first.md",
      "/repo/second.ts",
    ]);

    await act(async () => {
      await result.current.selectOpenFile("/repo/third.json");
    });
    expect(result.current.newFileTabActive).toBe(false);
    expect(result.current.activePath).toBe("/repo/third.json");
    expect(result.current.activeFile?.path).toBe("/repo/third.json");
    expect(result.current.openPaths).toEqual([
      "/repo/first.md",
      "/repo/second.ts",
      "/repo/third.json",
    ]);
  });

  it("reads the tree from the scaffold working directory when bound", async () => {
    renderExplorerHook();

    await waitFor(() => {
      expect(mockReadWorkspaceTree).toHaveBeenCalledWith("/repo");
    });
  });

  it("roots an unbound file tree at the OS home instead of an empty path", async () => {
    mockScaffoldState.working_dir = null;
    mockScaffoldState.active_directory = null;

    renderExplorerHook();

    await waitFor(() => {
      expect(mockReadWorkspaceTree).toHaveBeenLastCalledWith("/home/tester");
    });
    expect(mockReadWorkspaceTree).not.toHaveBeenCalledWith("");
    expect(mockReadWorkspaceTree).not.toHaveBeenCalledWith("/");
  });

  it("Operator's case: a session whose file_manager reads {} edits through the workspace door, never a scaffold", async () => {
    mockScaffoldMode.cold = true;
    mockReadFile.mockImplementation(async (path: string) => ({
      ...fileResult(path),
      contents: "after",
    }));
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: ["fix", "ed"].join("") as never,
        target: { kind: "egregore.session", id: "430733e419734156abab6d0e17c5e0b0" },
      },
      contextScopeSnapshot: {},
    });
    expect(result.current.sessionId).toBe("430733e419734156abab6d0e17c5e0b0");
    expect(result.current.canEditFile).toBe(true);
    expect(result.current.fileEditWriter).toBeNull();

    let binding: Awaited<ReturnType<typeof result.current.openFileEdit>> | undefined;
    await show(() => result.current, "/notes/notes.md");
    await act(async () => {
      binding = await result.current.openFileEdit(fileResult("/notes/notes.md"));
    });
    expect(binding).toEqual({
      writer: "workspace",
      path: "/notes/notes.md",
      grantId: "grant:/notes/notes.md",
      baseContents: "exact on-disk text\n",
      bom: false,
      visitId: expect.any(String),
      owner: expect.any(String),
    });
    expect(mockProbeNativeFileManager).toHaveBeenCalledWith("430733e419734156abab6d0e17c5e0b0");

    let saved: WorkspaceFileReadResult | undefined;
    await act(async () => {
      saved = await result.current.saveFile(binding!, "after", "action-host");
    });

    expect(mockSaveWorkspaceFileEdit).toHaveBeenCalledTimes(1);
    expect(mockSaveWorkspaceFileEdit).toHaveBeenCalledWith({
      grantId: "grant:/notes/notes.md",
      path: "/notes/notes.md",
      content: "after",
      actionId: "action-host",
      visitId: binding!.writer === "workspace" ? binding!.visitId : null,
    });
    expect(saved?.contents).toBe("after");
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
    expect(mockFileManagerRefresh).not.toHaveBeenCalled();
  });

  it("an unbound pane edits through the workspace door", async () => {
    const { result } = renderExplorerHook();
    expect(result.current.sessionId).toBeNull();
    let binding: Awaited<ReturnType<typeof result.current.openFileEdit>> | undefined;
    await show(() => result.current, "/notes/notes.md");
    await act(async () => {
      binding = await result.current.openFileEdit(fileResult("/notes/notes.md"));
    });
    expect(binding?.writer).toBe("workspace");
    await act(async () => {
      await result.current.saveFile(binding!, "after", "action-unbound");
    });
    expect(mockSaveWorkspaceFileEdit).toHaveBeenCalledTimes(1);
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  // Reviewer's 676,908-byte file saved as the bridge's 500,000-character preview plus its note.
  it("never sends a buffer carrying the transport truncation note to the workspace door", async () => {
    const { result } = renderExplorerHook();
    await show(() => result.current, "/notes/large.ts");
    const binding = await result.current.openFileEdit(fileResult("/notes/large.ts"));
    expect(binding.writer).toBe("workspace");
    const shortened =
      "x".repeat(32) +
      "\n...[truncated 176,908 chars for Electron UI transport; backend data unchanged]" +
      "// new large tail marker";
    await expect(
      result.current.saveFile(binding, shortened, "action-shortened"),
    ).rejects.toThrow(/shortened preview, not the whole file.*Your text is still here/);
    expect(mockSaveWorkspaceFileEdit).not.toHaveBeenCalled();
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  it("refuses Edit on a session preview that carries the transport truncation note", async () => {
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: ["fix", "ed"].join("") as never,
        target: { kind: "egregore.session", id: "session-1" },
      },
      contextScopeSnapshot: {},
    });
    await show(() => result.current, "/repo/large.ts");
    const preview = {
      ...fileResult("/repo/large.ts"),
      contents:
        "y".repeat(32) +
        "\n...[truncated 9 chars for Electron UI transport; backend data unchanged]",
    };
    await expect(result.current.openFileEdit(preview)).rejects.toThrow(/shortened preview/);
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  it("declines to open an edit the door cannot keep byte-exact, with its reason", async () => {
    mockBeginWorkspaceFileEdit.mockResolvedValueOnce({
      path: "/notes/mixed.txt",
      editable: false,
      reason: "This file mixes line endings; editing it here could change them.",
      grant_id: null,
      text: null,
      size_bytes: 9,
      sha256: null,
      line_ending: null,
      bom: false,
    });
    const { result } = renderExplorerHook();
    await show(() => result.current, "/notes/mixed.txt");
    await expect(
      result.current.openFileEdit(fileResult("/notes/mixed.txt")),
    ).rejects.toThrow("mixes line endings");
  });

  it("refuses stale bytes from the workspace door without trying another writer", async () => {
    mockScaffoldMode.cold = true;
    mockSaveWorkspaceFileEdit.mockResolvedValueOnce({
      path: "/notes/notes.md",
      status: "refused",
      refusal: "stale",
      message: "notes.md changed on disk since you started editing. Your text is still here.",
      written: false,
      replayed: false,
      size_bytes: null,
    });
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: ["fix", "ed"].join("") as never,
        target: { kind: "egregore.session", id: "session-1" },
      },
      contextScopeSnapshot: {},
    });
    await show(() => result.current, "/notes/notes.md");
    const binding = await result.current.openFileEdit(fileResult("/notes/notes.md"));

    await expect(
      result.current.saveFile(binding, "my draft", "action-stale"),
    ).rejects.toThrow("changed on disk since you started editing");
    expect(mockSaveWorkspaceFileEdit).toHaveBeenCalledTimes(1);
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  it("a lost reply is retried on the same workspace binding, never on another writer", async () => {
    mockScaffoldMode.cold = true;
    mockSaveWorkspaceFileEdit.mockRejectedValueOnce(
      new Error("Error invoking remote method 'lens:invoke': Error: reply timed out"),
    );
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: ["fix", "ed"].join("") as never,
        target: { kind: "egregore.session", id: "session-1" },
      },
      contextScopeSnapshot: {},
    });
    await show(() => result.current, "/notes/notes.md");
    const binding = await result.current.openFileEdit(fileResult("/notes/notes.md"));

    await expect(
      result.current.saveFile(binding, "after", "attempt-1"),
    ).rejects.toThrow("timed out");
    // The session becomes live meanwhile: the edit still saves on its own writer.
    mockScaffoldMode.cold = false;
    await act(async () => {
      await result.current.saveFile(binding, "after", "attempt-2");
    });

    expect(mockSaveWorkspaceFileEdit.mock.calls.map(([input]) => input.grantId)).toEqual([
      "grant:/notes/notes.md",
      "grant:/notes/notes.md",
    ]);
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  it("refuses a session edit whose binding retired when the pane rebinds, with no second writer", async () => {
    const { contract } = createFilesStateHarness(`files-test-${++filesSurfaceSequence}`);
    const view = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useExplorerSurfaceState({
          contextScopeBinding: {
            mode: ["fix", "ed"].join("") as never,
            target: { kind: "egregore.session", id: sessionId },
          },
          contextScopeSnapshot: {},
          instanceState: contract,
        }),
      { initialProps: { sessionId: "session-1" } },
    );
    expect(view.result.current.fileEditWriter).toBeNull();
    await show(() => view.result.current, "/repo/value.ts");
    const binding = await view.result.current.openFileEdit(fileResult("/repo/value.ts"));
    expect(binding).toMatchObject({ writer: "session", sessionId: "session-1" });

    view.rerender({ sessionId: "session-2" });
    await waitFor(() => expect(view.result.current.sessionId).toBe("session-2"));

    // The pane rebind retires the binding's owner: refused before any port call.
    await expect(
      view.result.current.saveFile(binding, "after", "action-retired"),
    ).rejects.toThrow(/earlier visit|no longer bound/);
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
    expect(mockSaveWorkspaceFileEdit).not.toHaveBeenCalled();
  });

  it("resolves the writer against this session at Edit: a cached files map is not proof", async () => {
    // The cached record still shows a files map, but the backend says no live file_manager now.
    mockProbeNativeFileManager.mockResolvedValueOnce("absent");
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: ["fix", "ed"].join("") as never,
        target: { kind: "egregore.session", id: "session-1" },
      },
      contextScopeSnapshot: {},
    });
    await show(() => result.current, "/notes/notes.md");
    const binding = await result.current.openFileEdit(fileResult("/notes/notes.md"));
    expect(mockProbeNativeFileManager).toHaveBeenCalledWith("session-1");
    expect(binding.writer).toBe("workspace");
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
  });

  it("does not pick a writer when native authority is unknown, and offers disk editing explicitly", async () => {
    mockProbeNativeFileManager.mockRejectedValueOnce(new Error("bridge unavailable"));
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: ["fix", "ed"].join("") as never,
        target: { kind: "egregore.session", id: "session-1" },
      },
      contextScopeSnapshot: {},
    });
    await show(() => result.current, "/notes/notes.md");
    const unknown = await result.current
      .openFileEdit(fileResult("/notes/notes.md"))
      .then(() => null, (error: unknown) => error as { code?: string });
    expect(unknown?.code).toBe("native_unknown");
    expect(mockBeginWorkspaceFileEdit).not.toHaveBeenCalled();
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();

    const chosen = await result.current.openWorkspaceFileEdit(fileResult("/notes/notes.md"));
    expect(chosen.writer).toBe("workspace");
  });

  it("begins on the path the user selected in this visit, not the resolved preview", async () => {
    mockScaffoldMode.cold = true;
    mockReadFile.mockImplementation(async (path: string) => ({
      ...fileResult(path === "/repo/link.md" ? "/repo/target.md" : path),
    }));
    mockBeginWorkspaceFileEdit.mockResolvedValueOnce({
      path: "/repo/link.md",
      editable: false,
      reason: "It is a link. Open the file it points to and edit that.",
      grant_id: null,
      text: null,
      size_bytes: null,
      sha256: null,
      line_ending: null,
      bom: false,
    });
    const { result } = renderExplorerHook();
    await act(async () => {
      await result.current.openFile({ name: "link.md", path: "/repo/link.md", is_dir: false });
    });
    await waitFor(() => expect(result.current.activeFile?.path).toBe("/repo/target.md"));
    const visitId = (mockReadFile.mock.calls[0]![1] as { visitId?: string }).visitId;
    expect(visitId).toEqual(expect.any(String));

    await expect(
      result.current.openFileEdit(result.current.activeFile!),
    ).rejects.toThrow("It is a link");
    expect(mockBeginWorkspaceFileEdit).toHaveBeenCalledWith("/repo/link.md", visitId);
  });

  it("an uncertain workspace save resolves as published with unknown durability", async () => {
    mockScaffoldMode.cold = true;
    mockSaveWorkspaceFileEdit.mockResolvedValueOnce({
      path: "/notes/notes.md",
      status: "uncertain",
      refusal: null,
      message: "notes.md was replaced with your text, but the system could not confirm it reached the disk.",
      written: true,
      replayed: false,
      size_bytes: 5,
    });
    const { result } = renderExplorerHook();
    await show(() => result.current, "/notes/notes.md");
    const binding = await result.current.openFileEdit(fileResult("/notes/notes.md"));
    let saved: (WorkspaceFileReadResult & { durability?: string }) | undefined;
    await act(async () => {
      saved = await result.current.saveFile(binding, "after", "action-uncertain");
    });
    expect(saved?.durability).toBe("unknown");
    expect(mockSaveWorkspaceFileEdit).toHaveBeenCalledTimes(1);
  });

  it("a stale read never publishes over a newer selection", async () => {
    let finishA!: (value: WorkspaceFileReadResult) => void;
    mockReadFile.mockImplementation(async (path: string) =>
      path === "/repo/A.md"
        ? new Promise<WorkspaceFileReadResult>((resolve) => { finishA = resolve; })
        : fileResult(path),
    );
    const { result } = renderExplorerHook();
    let first!: Promise<void>;
    act(() => { first = result.current.selectOpenFile("/repo/A.md"); });
    await act(async () => { await result.current.selectOpenFile("/repo/B.md"); });
    expect(result.current.activeFile?.path).toBe("/repo/B.md");
    await act(async () => { finishA(fileResult("/repo/A.md")); await first; });
    expect(result.current.activeFile?.path).toBe("/repo/B.md");
    expect(result.current.fileLoading).toBe(false);
    expect(result.current.fileError).toBeNull();
  });

  it("closing the active tab retires its pending read", async () => {
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    const { result } = renderExplorerHook();
    await show(() => result.current, "/repo/A.md");
    let finish!: (value: WorkspaceFileReadResult) => void;
    mockReadFile.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let pending!: Promise<void>;
    act(() => { pending = result.current.selectOpenFile("/repo/B.md"); });
    await act(async () => { await result.current.closeOpenFile("/repo/B.md"); });
    await act(async () => { finish(fileResult("/repo/B.md")); await pending; });
    expect(result.current.activeFile?.path).not.toBe("/repo/B.md");
    expect(result.current.openPaths).not.toContain("/repo/B.md");
  });

  it("an uncertain save from a retired visit raises no toast, but still reports its outcome", async () => {
    mockScaffoldMode.cold = true;
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    let finish!: (value: unknown) => void;
    mockSaveWorkspaceFileEdit.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const toasts = renderHook(() => useToasts());
    const { result } = renderExplorerHook();
    await show(() => result.current, "/notes/notes.md");
    const binding = await result.current.openFileEdit(result.current.activeFile!);
    let pending!: Promise<WorkspaceFileReadResult & { durability?: string }>;
    act(() => { pending = result.current.saveFile(binding, "after", "action-old-visit"); });
    await show(() => result.current, "/notes/other.md");
    mockReadFile.mockClear();
    let outcome: (WorkspaceFileReadResult & { durability?: string }) | undefined;
    await act(async () => {
      finish({
        path: "/notes/notes.md",
        status: "uncertain",
        refusal: null,
        message: "old visit could not confirm",
        written: true,
        replayed: false,
        size_bytes: 5,
      });
      outcome = await pending;
    });
    expect(outcome?.durability).toBe("unknown");
    expect(toasts.result.current.some((toast) => toast.message.includes("old visit could not confirm"))).toBe(false);
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(result.current.activeFile?.path).toBe("/notes/other.md");
  });

  it("saveFile refuses a binding from a previous pane owner before any port call", async () => {
    mockScaffoldMode.cold = true;
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    const { contract } = createFilesStateHarness(`files-test-${++filesSurfaceSequence}`);
    const view = renderHook(
      ({ id }: { id: string }) =>
        useExplorerSurfaceState({
          contextScopeBinding: { mode: ["fix", "ed"].join("") as never, target: { kind: "egregore.session", id } },
          contextScopeSnapshot: {},
          instanceState: contract,
        }),
      { initialProps: { id: "S1" } },
    );
    await show(() => view.result.current, "/repo/A.md");
    const binding = await view.result.current.openFileEdit(view.result.current.activeFile!);
    view.rerender({ id: "S2" });
    await show(() => view.result.current, "/repo/A.md");
    mockReadFile.mockClear();
    await expect(view.result.current.saveFile(binding, "after", "stale-owner")).rejects.toThrow("earlier visit");
    expect(mockSaveWorkspaceFileEdit).not.toHaveBeenCalled();
    expect(mockFileManagerInvoke).not.toHaveBeenCalled();
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it("a disk Begin whose grant names another target shows the fresh preview and binds nothing", async () => {
    mockScaffoldMode.cold = true;
    let target = "/repo/chapter1/notes.md";
    mockReadFile.mockImplementation(async () => ({ ...fileResult(target), contents: `text of ${target}` }));
    mockBeginWorkspaceFileEdit.mockImplementation(async () => ({
      editable: true, path: target, grant_id: "g", text: `text of ${target}`, bom: false,
    }));
    const { result } = renderExplorerHook();
    await act(async () => {
      await result.current.openFile({ name: "notes.md", path: "/repo/current/notes.md", is_dir: false });
    });
    const displayed = result.current.activeFile!;
    target = "/repo/chapter2/notes.md";
    let failure: unknown = null;
    await act(async () => {
      await result.current.openFileEdit(displayed).catch((error: unknown) => { failure = error; });
    });
    expect(String(failure)).toContain("Press Edit again");
    // The pane now shows what the path names today; a new explicit Edit is required.
    expect(result.current.activeFile?.path).toBe("/repo/chapter2/notes.md");
    expect(result.current.activeFile?.contents).toBe("text of /repo/chapter2/notes.md");
  });

  it("a close that completes after the user selected another file in the same pane leaves that selection", async () => {
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    mockScaffoldState.files = { "/repo/A.md": { attrs: { path: "/repo/A.md" }, aux: { source: "a", total_lines: 1, tokens: 1 } } };
    const { result } = renderExplorerHook({
      contextScopeBinding: { mode: ["fix", "ed"].join("") as never, target: { kind: "egregore.session", id: "session-1" } },
      contextScopeSnapshot: {},
    });
    await show(() => result.current, "/repo/A.md");
    let done!: () => void;
    mockFileManagerInvoke.mockImplementationOnce(() => new Promise<void>((resolve) => { done = resolve; }));
    let pending!: Promise<void>;
    act(() => { pending = result.current.closeOpenFile("/repo/A.md"); });
    await show(() => result.current, "/repo/B.md");
    mockScaffoldState.files = {}; // the file_manager close takes A out of the context set
    await act(async () => { done(); await pending; });
    expect(result.current.activePath).toBe("/repo/B.md");
    expect(result.current.activeFile?.path).toBe("/repo/B.md");
    // An ordinary close: A was merely deselected, not reopened, so its tab goes.
    expect(result.current.openPaths).not.toContain("/repo/A.md");
  });

  it("a native save whose pane visit ends between its read and its write never sends the write", async () => {
    mockReadFile.mockImplementation(async (path: string) => fileResult(path));
    let readDone!: () => void;
    mockFileManagerInvoke.mockImplementation(async (operation: string) => {
      if (operation === "read") await new Promise<void>((resolve) => { readDone = resolve; });
    });
    const { result } = renderExplorerHook({
      contextScopeBinding: { mode: ["fix", "ed"].join("") as never, target: { kind: "egregore.session", id: "session-1" } },
      contextScopeSnapshot: {},
    });
    await show(() => result.current, "/repo/A.md");
    const binding = await result.current.openFileEdit(result.current.activeFile!);
    expect(binding.writer).toBe("session");
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.saveFile(binding, "after", "native-mid"); });
    await show(() => result.current, "/repo/B.md");
    await act(async () => { readDone(); await pending.catch(() => undefined); });
    expect(mockFileManagerInvoke.mock.calls.map(([operation]) => operation)).toEqual(["read"]);
  });

  it("writes a confirmed edit through the bound file_manager and refreshes it", async () => {
    mockFileManagerRefresh.mockResolvedValueOnce({
      state: {
        ...mockScaffoldState,
        files: {
          "/repo/value.ts": {
            attrs: { path: "/repo/value.ts" },
            aux: { source: "after", total_lines: 1, tokens: 2 },
          },
        },
      },
    });
    mockFileManagerInvoke.mockResolvedValue({ ok: true });
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: ["fix", "ed"].join("") as never,
        target: { kind: "egregore.session", id: "session-1" },
      },
      contextScopeSnapshot: {},
    });
    expect(result.current.canEditFile).toBe(true);
    expect(result.current.fileEditWriter).toBeNull();
    await show(() => result.current, "/repo/value.ts");
    const binding = await result.current.openFileEdit({
      ...fileResult("/repo/value.ts"),
      contents: "before",
    });
    expect(binding).toEqual({
      writer: "session",
      path: "/repo/value.ts",
      sessionId: "session-1",
      baseContents: "before",
      owner: expect.any(String),
    });

    let saved: WorkspaceFileReadResult | undefined;
    await act(async () => {
      saved = await result.current.saveFile(binding, "after", "action-1");
    });

    expect(mockFileManagerInvoke).toHaveBeenCalledWith("read", {
      path: "/repo/value.ts",
    });
    expect(mockFileManagerInvoke).toHaveBeenCalledWith(
      "edit_exact",
      {
        path: "/repo/value.ts",
        expected_content: "before",
        content: "after",
      },
      { actionId: "action-1" },
    );
    expect(saved?.contents).toBe("after");
    expect(mockBeginWorkspaceFileEdit).not.toHaveBeenCalled();
    expect(mockSaveWorkspaceFileEdit).not.toHaveBeenCalled();
  });

  it("blocks an edit when disk content changed since editing began", async () => {
    mockFileManagerInvoke.mockImplementation(async (operation: string) => {
      if (operation === "edit_exact") {
        throw new Error("File changed on disk since editing began");
      }
      return { ok: true };
    });
    const { result } = renderExplorerHook({
      contextScopeBinding: {
        mode: ["fix", "ed"].join("") as never,
        target: { kind: "egregore.session", id: "session-1" },
      },
      contextScopeSnapshot: {},
    });

    await show(() => result.current, "/repo/value.ts");
    const binding = await result.current.openFileEdit({
      ...fileResult("/repo/value.ts"),
      contents: "before",
    });
    await expect(
      result.current.saveFile(binding, "after", "action-2"),
    ).rejects.toThrow("changed on disk");
    expect(mockSaveWorkspaceFileEdit).not.toHaveBeenCalled();
    expect(mockFileManagerInvoke).toHaveBeenCalledWith(
      "edit_exact",
      {
        path: "/repo/value.ts",
        expected_content: "before",
        content: "after",
      },
      { actionId: "action-2" },
    );
  });

  it("clears fileLoading when scaffold file state arrives while rehydration is in flight", async () => {
    const { contract } = createFilesStateHarness("files-rehydrate-scaffold-arrival");
    contract.patch({
      activePath: "/repo/scaffold-arrived.md",
      openPaths: ["/repo/scaffold-arrived.md"],
    });
    mockReadFile.mockImplementation(() => new Promise(() => {}));

    const { result, rerender } = renderHook(() =>
      useExplorerSurfaceState({
        contextScopeBinding: {
          mode: ["fix", "ed"].join("") as never,
          target: { kind: "egregore.session", id: "session-1" },
        },
        contextScopeSnapshot: {},
        instanceState: contract,
      }),
    );

    expect(result.current.fileLoading).toBe(true);

    mockScaffoldState.files = {
      "/repo/scaffold-arrived.md": {
        attrs: { path: "/repo/scaffold-arrived.md" },
        aux: { source: "# Arrived", total_lines: 1, tokens: 2 },
      },
    };
    rerender();

    await waitFor(() => {
      expect(result.current.fileLoading).toBe(false);
    });
    expect(result.current.activeFile?.path).toBe("/repo/scaffold-arrived.md");
    expect(result.current.activeFile?.contents).toBe("# Arrived");
  });

  it("prepareBinaryFileEdit takes a fresh visit-tagged read with the selected spelling and exact pane editOwner", async () => {
    const { contract } = createFilesStateHarness("files-binary-prepare");
    const pdfPreview = {
      path: "/repo/real.pdf",
      contents: "",
      lines: 0,
      tokens: 0,
      binary: true,
      truncated: false,
      size_bytes: 512,
    };
    mockReadFile.mockResolvedValue(pdfPreview);

    const { result } = renderHook(() =>
      useExplorerSurfaceState({
        instanceState: contract,
      }),
    );

    await act(async () => {
      await result.current.openFile({
        name: "link.pdf",
        path: "/repo/link.pdf",
        is_dir: false,
      });
    });

    mockReadFile.mockClear();
    const prepared = await act(async () =>
      result.current.prepareBinaryFileEdit(pdfPreview),
    );

    expect(prepared).toEqual({
      selectedPath: "/repo/link.pdf",
      visitId: result.current.editOwner,
    });
    expect(mockReadFile).toHaveBeenCalledWith(
      "/repo/link.pdf",
      expect.objectContaining({ visitId: result.current.editOwner }),
    );
  });

  it("revealing the exact file already displayed in the addressed Files seat preserves fileVisit without discarding binary staging (I7 P1)", async () => {
    const { contract } = createFilesStateHarness("right-files-same-path");
    const pdf = { ...fileResult("/repo/deck.pdf"), binary: true, contents: "" };
    mockReadFile.mockResolvedValue(pdf);
    const onExternalFileOpen = vi.fn(
      (_path: string, run: () => void, _options?: Record<string, unknown>) => run(),
    );

    const { result } = renderHook(() =>
      useExplorerSurfaceState({
        instanceState: contract,
        surfaceId: "right-files-same-path",
        onExternalFileOpen,
      }),
    );

    await act(async () => {
      await result.current.selectOpenFile("/repo/deck.pdf");
    });
    const visitBefore = result.current.fileVisit;
    expect(result.current.activeFile?.path).toBe("/repo/deck.pdf");
    mockReadFile.mockClear();
    onExternalFileOpen.mockClear();

    // Addressed "Open in right rail" for the exact file already shown there.
    act(() => {
      requestExplorerFileOpen("/repo/deck.pdf", {
        targetSurfaceId: "right-files-same-path",
      });
    });

    expect(result.current.fileVisit).toBe(visitBefore);
    expect(onExternalFileOpen).not.toHaveBeenCalled();
    expect(mockReadFile).not.toHaveBeenCalled();

    // Opening a different file still passes through onExternalFileOpen and advances fileVisit.
    const other = { ...fileResult("/repo/other.pdf"), binary: true, contents: "" };
    mockReadFile.mockResolvedValueOnce(other);
    await act(async () => {
      requestExplorerFileOpen("/repo/other.pdf", {
        targetSurfaceId: "right-files-same-path",
      });
    });
    await waitFor(() =>
      expect(result.current.activeFile?.path).toBe("/repo/other.pdf"),
    );
    expect(onExternalFileOpen).toHaveBeenCalledTimes(1);
    expect(result.current.fileVisit).toBeGreaterThan(visitBefore);
  });

  it("forwards commentThreadRef on both fresh and already-open external file requests without advancing fileVisit on already-open files", async () => {
    const { contract } = createFilesStateHarness("right-files-thread");
    mockReadFile.mockResolvedValue(fileResult("/repo/constitution.md"));
    const onExternalFileOpen = vi.fn(
      (_path: string, run: () => void, _options?: Record<string, unknown>) => run(),
    );
    const { result } = renderHook(() =>
      useExplorerSurfaceState({
        instanceState: contract,
        surfaceId: "right-files-thread",
        onExternalFileOpen,
      }),
    );

    await act(async () => {
      requestExplorerFileOpen("/repo/constitution.md", {
        targetSurfaceId: "right-files-thread",
        commentThreadRef: "TH-398",
      });
    });
    await waitFor(() =>
      expect(result.current.activeFile?.path).toBe("/repo/constitution.md"),
    );
    expect(onExternalFileOpen).toHaveBeenCalledTimes(1);
    expect(onExternalFileOpen.mock.calls[0]?.[2]).toMatchObject({
      commentThreadRef: "TH-398",
    });

    const visitBefore = result.current.fileVisit;
    mockReadFile.mockClear();
    onExternalFileOpen.mockClear();

    act(() => {
      requestExplorerFileOpen("/repo/constitution.md", {
        targetSurfaceId: "right-files-thread",
        commentThreadRef: "TH-401",
      });
    });

    expect(result.current.fileVisit).toBe(visitBefore);
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(onExternalFileOpen).toHaveBeenCalledTimes(1);
    expect(onExternalFileOpen.mock.calls[0]?.[2]).toMatchObject({
      commentThreadRef: "TH-401",
      alreadyOpen: true,
    });
  });
});
