// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { subscribeUserActions, type UserActionFact } from "@/stores/userActions";
import { useFileEditing, type FileEditBinding } from "./useFileEditing";

const file = {
  binary: false,
  contents: "const value = 1;",
  lines: 1,
  path: "/repo/value.ts",
  size_bytes: 16,
  tokens: 5,
  ...({ [["trunca", "ted"].join("")]: false } as object),
} as WorkspaceFileReadResult;

function sessionBinding(target: WorkspaceFileReadResult, sessionId = "session-1"): FileEditBinding {
  return {
    writer: "session",
    path: target.path,
    sessionId,
    baseContents: target.contents,
  };
}

function workspaceBinding(target: WorkspaceFileReadResult, baseContents = target.contents): FileEditBinding {
  return {
    writer: "workspace",
    path: target.path,
    grantId: `grant:${target.path}`,
    baseContents,
  };
}

const openAsSession = () => vi.fn(async (target: WorkspaceFileReadResult) => sessionBinding(target));
const openAsWorkspace = () => vi.fn(async (target: WorkspaceFileReadResult) => workspaceBinding(target));

async function begin(result: { current: { begin: () => Promise<void> } }) {
  await act(async () => {
    await result.current.begin();
  });
}

async function confirm(result: { current: { confirmSave: () => Promise<void> } }) {
  await act(async () => {
    await result.current.confirmSave();
  });
}

describe("useFileEditing", () => {
  it("continues with the same native writer and uses the written text for the next exact edit", async () => {
    const openEdit = openAsSession();
    const saveFile = vi.fn(async (_binding: FileEditBinding, contents: string) => ({ ...file, contents }));
    const { result } = renderHook(() => useFileEditing({ canEdit: true, file, openEdit, saveFile }));
    await begin(result);
    await act(async () => { await result.current.saveAndConfirm("first", true); });
    expect(result.current.dirty).toBe(false);
    expect(result.current.editing).toBe(true);
    await act(async () => { await result.current.saveAndConfirm("second"); });
    expect(saveFile).toHaveBeenNthCalledWith(2, { ...sessionBinding(file), baseContents: "first" }, "second", expect.any(String));
    expect(openEdit).toHaveBeenCalledTimes(1);
  });

  it("retires the published edit when the renewed grant has different bytes", async () => {
    const saveFile = vi.fn(async (_binding: FileEditBinding, contents: string) => ({ ...file, contents }));
    const openWorkspaceEdit = vi.fn(async () => workspaceBinding(file, "external text"));
    const { result } = renderHook(() => useFileEditing({ canEdit: true, file, openEdit: openAsWorkspace(), openWorkspaceEdit, saveFile }));
    await begin(result);
    await act(async () => { await result.current.saveAndConfirm("saved", true); });
    expect(result.current.openError).toContain("Saved.");
    expect(result.current.editing).toBe(false);
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it("r7 control: a pending save that fails after the owner changed keeps the text, and only then may it be discarded", async () => {
    const facts: UserActionFact[] = [];
    const off = subscribeUserActions((f) => facts.push(f));
    let fail!: (error: Error) => void;
    const saveFile = vi.fn(() => new Promise<WorkspaceFileReadResult>((_resolve, reject) => { fail = reject; }));
    const openEdit = vi.fn(async () => ({ ...workspaceBinding(file), owner: "p1" }));
    const view = renderHook(({ owner, visit }) => useFileEditing({ canEdit: true, file, owner, visit, openEdit, saveFile }), {
      initialProps: { owner: "p1", visit: 1 },
    });
    await begin(view.result);
    act(() => view.result.current.requestSave("edited"));
    let p!: Promise<void>;
    act(() => { p = view.result.current.confirmSave(); });
    view.rerender({ owner: "p2", visit: 2 });
    expect(view.result.current.retiredDrafts.map((kept) => [kept.text, kept.pending])).toEqual([["edited", true]]);
    act(() => view.result.current.discardRetired("current"));
    // A new Edit cannot bypass the pending-save lock either.
    await begin(view.result);
    expect(openEdit).toHaveBeenCalledTimes(1);
    await act(async () => { fail(new Error("disk full")); await p; });
    expect(facts.map((f) => f.phase)).toEqual(["intent", "started", "failed"]);
    expect(view.result.current.retiredDrafts.map((kept) => [kept.text, kept.pending])).toEqual([["edited", false]]);
    act(() => view.result.current.discardRetired("current"));
    expect(view.result.current.retiredDrafts).toEqual([]);
    // The attempt already ended (failed): discarding its leftover text adds no phase.
    expect(facts.map((f) => f.phase)).toEqual(["intent", "started", "failed"]);
    off();
  });

  it("r7 control: a pending save that succeeds after the owner changed leaves nothing to recover", async () => {
    let done!: (v: WorkspaceFileReadResult) => void;
    const saveFile = vi.fn(() => new Promise<WorkspaceFileReadResult>((resolve) => { done = resolve; }));
    const openEdit = vi.fn(async () => ({ ...workspaceBinding(file), owner: "p1" }));
    const view = renderHook(({ owner, visit }) => useFileEditing({ canEdit: true, file, owner, visit, openEdit, saveFile }), {
      initialProps: { owner: "p1", visit: 1 },
    });
    await begin(view.result);
    act(() => view.result.current.requestSave("edited"));
    let p!: Promise<void>;
    act(() => { p = view.result.current.confirmSave(); });
    view.rerender({ owner: "p2", visit: 2 });
    await act(async () => { done({ ...file, contents: "edited" }); await p; });
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(view.result.current.retiredDrafts).toEqual([]);
    expect(view.result.current.hasPendingEdit).toBe(false);
  });

  it("review r7: a retired banner cannot cancel a write already dispatched", async () => {
    const facts: UserActionFact[] = [];
    const off = subscribeUserActions(f => facts.push(f));
    let done!: (v: WorkspaceFileReadResult) => void;
    const saveFile = vi.fn(() => new Promise<WorkspaceFileReadResult>(r => { done = r; }));
    const openEdit = vi.fn(async () => ({ ...workspaceBinding(file), owner: "p1" }));
    const view = renderHook(({owner,visit}) => useFileEditing({canEdit:true,file,owner,visit,openEdit,saveFile}), {initialProps:{owner:"p1",visit:1}});
    await begin(view.result);
    act(() => view.result.current.requestSave("edited"));
    let p!: Promise<void>;
    act(() => { p = view.result.current.confirmSave(); });
    view.rerender({owner:"p2",visit:2});
    act(() => view.result.current.discardRetired("current"));
    await act(async () => { done(file); await p; });
    off();
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(facts.map(f=>f.phase)).toEqual(["intent","started","succeeded"]);
  });
  it("previous r3: same-file revisit drops late inline failure",async()=>{
    let no!:(e:Error)=>void;
    const saveFile=()=>new Promise<WorkspaceFileReadResult>((_,r)=>{no=r;});
    const view=renderHook(({visit})=>useFileEditing({canEdit:true,file,visit,openEdit:openAsWorkspace(),saveFile}),{initialProps:{visit:1}});
    await begin(view.result); act(()=>view.result.current.requestSave("edit"));
    let p!:Promise<void>;act(()=>{p=view.result.current.confirmSave();});view.rerender({visit:2});
    await act(async()=>{no(new Error("disk full"));await p;});
    expect(view.result.current.error).toBeNull();
  });
  it("review: a late failed save does not publish an inline error on a new visit", async () => {
    let reject!: (error: Error) => void;
    const saveFile = () => new Promise<WorkspaceFileReadResult>((_, no) => { reject = no; });
    const view = renderHook(({visit}) => useFileEditing({canEdit:true,file,visit,openEdit:openAsWorkspace(),saveFile}), {initialProps:{visit:1}});
    await begin(view.result);
    act(() => { view.result.current.requestSave("new text"); });
    let pending!: Promise<void>;
    act(() => { pending = view.result.current.confirmSave(); });
    view.rerender({visit:2});
    await act(async () => { reject(new Error("ordinary save failure")); await pending; });
    expect(view.result.current.error).toBeNull();
  });
  it("review: unmount retires a pending Edit without an intent", async () => {
    let done!: (value: FileEditBinding) => void;
    const openEdit = () => new Promise<FileEditBinding>(resolve => { done = resolve; });
    const facts: UserActionFact[] = [];
    const unsub = subscribeUserActions(fact => facts.push(fact));
    const view = renderHook(() => useFileEditing({canEdit:true, file, visit:1, openEdit, saveFile:vi.fn()}));
    let pending!: Promise<void>;
    act(() => { pending = view.result.current.begin(); });
    view.unmount();
    await act(async () => { done(workspaceBinding(file)); await pending; });
    unsub();
    expect(facts.map(fact => fact.phase)).toEqual([]);
  });
  it("keeps the draft local and saves one confirmed file.edit lifecycle on the session writer", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn(async (_binding: FileEditBinding, contents: string) => ({
      ...file,
      contents,
    }));
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit: openAsSession(), saveFile }),
    );

    await begin(result);
    act(() => result.current.setDraft("const value = 2;"));
    expect(saveFile).not.toHaveBeenCalled();
    expect(facts.map((fact) => fact.phase)).toEqual(["intent"]);

    act(() => result.current.requestSave());
    expect(result.current.confirmingSave).toBe(true);
    expect(saveFile).not.toHaveBeenCalled();

    await confirm(result);

    expect(saveFile).toHaveBeenCalledWith(
      sessionBinding(file),
      "const value = 2;",
      expect.any(String),
    );
    expect(facts.map((fact) => fact.phase)).toEqual([
      "intent",
      "started",
      "succeeded",
    ]);
    expect(new Set(facts.map((fact) => fact.action_id)).size).toBe(1);
    expect(facts.every((fact) => fact.action === "file.edit")).toBe(true);
    expect(facts.every((fact) => fact.session_id === "session-1")).toBe(true);
    expect(facts.every((fact) => fact.details?.mode === "session")).toBe(true);
    expect(JSON.stringify(facts)).not.toContain("const value");
    expect(result.current.editing).toBe(false);
    unsubscribe();
  });

  it("a workspace save emits the same bounded lifecycle with no session identity", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn(async (_binding: FileEditBinding, contents: string) => ({
      ...file,
      contents,
    }));
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file,
        openEdit: openAsWorkspace(),
        saveFile,
      }),
    );

    await begin(result);
    act(() => result.current.setDraft("const value = 7;"));
    act(() => result.current.requestSave());
    await confirm(result);

    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(facts.map((fact) => fact.phase)).toEqual(["intent", "started", "succeeded"]);
    expect(facts.some((fact) => "session_id" in fact)).toBe(false);
    expect(facts.every((fact) => fact.details?.mode === "workspace")).toBe(true);
    unsubscribe();
  });

  it("enters edit mode on the exact text the door opened, not the lossy preview", async () => {
    const saveFile = vi.fn();
    const openEdit = vi.fn(async (target: WorkspaceFileReadResult) =>
      workspaceBinding(target, "const value = 1;\r\n"),
    );
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit, saveFile }),
    );

    await begin(result);
    expect(openEdit).toHaveBeenCalledWith(file);
    expect(result.current.editing).toBe(true);
    expect(result.current.draft).toBe("const value = 1;\r\n");
    expect(result.current.dirty).toBe(false);
  });

  it("a declined open leaves edit mode off and says why", async () => {
    const saveFile = vi.fn();
    const openEdit = vi.fn(async () => {
      throw new Error("Only UTF-8 text files can be edited here.");
    });
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit, saveFile }),
    );

    await begin(result);
    expect(result.current.editing).toBe(false);
    expect(result.current.hasPendingEdit).toBe(false);
    expect(result.current.openError).toBe(
      "Can't edit value.ts here. Only UTF-8 text files can be edited here.",
    );
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("discards a local draft without mutating the file", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn();
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit: openAsSession(), saveFile }),
    );

    await begin(result);
    act(() => result.current.setDraft("discard me"));
    act(() => result.current.cancel());

    expect(saveFile).not.toHaveBeenCalled();
    expect(facts.map((fact) => fact.phase)).toEqual(["intent", "cancelled"]);
    expect(result.current.editing).toBe(false);
    unsubscribe();
  });

  it("retains the draft when the confirmed mutation fails and retries on the same binding", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn(async (_binding: FileEditBinding): Promise<WorkspaceFileReadResult> => {
      throw new Error("disk conflict");
    });
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit: openAsWorkspace(), saveFile }),
    );

    await begin(result);
    act(() => result.current.setDraft("const value = 3;"));
    act(() => result.current.requestSave());
    await confirm(result);

    await waitFor(() => expect(result.current.error).toContain("disk conflict"));
    expect(result.current.editing).toBe(true);
    expect(result.current.draft).toBe("const value = 3;");

    act(() => result.current.requestSave());
    await confirm(result);
    const attempts = facts.reduce<Record<string, string[]>>((byId, fact) => {
      (byId[fact.action_id] ??= []).push(fact.phase);
      return byId;
    }, {});
    expect(Object.values(attempts)).toEqual([
      ["intent", "started", "failed"],
      ["intent", "started", "failed"],
    ]);
    // Never another writer: both attempts used the binding chosen at begin.
    expect(saveFile.mock.calls.map((call) => call[0])).toEqual([
      workspaceBinding(file),
      workspaceBinding(file),
    ]);
    unsubscribe();
  });

  it("a double confirmation saves once", async () => {
    let finish: (value: WorkspaceFileReadResult) => void = () => {};
    const saveFile = vi.fn(
      () => new Promise<WorkspaceFileReadResult>((resolve) => { finish = resolve; }),
    );
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit: openAsWorkspace(), saveFile }),
    );

    await begin(result);
    act(() => result.current.setDraft("const value = 8;"));
    act(() => result.current.requestSave());
    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.confirmSave();
      second = result.current.confirmSave();
    });
    await act(async () => {
      finish({ ...file, contents: "const value = 8;" });
      await Promise.all([first, second]);
    });

    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(result.current.editing).toBe(false);
  });

  it("says in a plain sentence that the chat's agent is not running and keeps the draft", async () => {
    // The exact failure the owner hit before the workspace route existed.
    const saveFile = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'lens:invoke': Error: scaffolds.invoke_scaffold: no live agent for session '430733e419734156abab6d0e17c5e0b0'; send a message first",
      );
    });
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file,
        openEdit: vi.fn(async (target: WorkspaceFileReadResult) =>
          sessionBinding(target, "430733e419734156abab6d0e17c5e0b0"),
        ),
        saveFile,
      }),
    );

    await begin(result);
    act(() => result.current.setDraft("const value = 4;"));
    act(() => result.current.requestSave());
    await confirm(result);

    await waitFor(() =>
      expect(result.current.error).toBe(
        "Could not save: this chat's agent is not running, so the edit was not written. Your text is still here.",
      ),
    );
    expect(result.current.error).not.toMatch(/lens:invoke|invoke_scaffold|430733e4/);
    expect(result.current.editing).toBe(true);
    expect(result.current.dirty).toBe(true);
    expect(result.current.draft).toBe("const value = 4;");
  });

  it("shows the door's own failure sentence without a second prefix", async () => {
    const saveFile = vi.fn(async (_binding: FileEditBinding): Promise<WorkspaceFileReadResult> => {
      throw new Error(
        "Could not save value.ts: File too large. value.ts on disk is unchanged. Your text is still here.",
      );
    });
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit: openAsWorkspace(), saveFile }),
    );
    await begin(result);
    act(() => result.current.setDraft("const value = 11;"));
    act(() => result.current.requestSave());
    await confirm(result);
    await waitFor(() =>
      expect(result.current.error).toBe(
        "Could not save value.ts: File too large. value.ts on disk is unchanged. Your text is still here.",
      ),
    );
  });

  it("strips the bridge and wire prefixes from any other save failure", async () => {
    const saveFile = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'lens:invoke': Error: scaffolds.invoke_scaffold: File changed on disk since editing began",
      );
    });
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit: openAsSession(), saveFile }),
    );

    await begin(result);
    act(() => result.current.setDraft("const value = 5;"));
    act(() => result.current.requestSave());
    await confirm(result);

    await waitFor(() =>
      expect(result.current.error).toBe(
        "Could not save file edit. File changed on disk since editing began",
      ),
    );
    expect(result.current.draft).toBe("const value = 5;");
  });

  it("moves a refused session draft to the workspace writer only on a fresh explicit choice", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn(async (binding: FileEditBinding, text: string) => {
      if (binding.writer === "session") {
        throw new Error("This edit was started in a chat that is no longer bound to this Files pane.");
      }
      return { ...file, contents: text };
    });
    const openWorkspaceEdit = openAsWorkspace();
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file,
        openEdit: openAsSession(),
        openWorkspaceEdit,
        saveFile,
      }),
    );

    await begin(result);
    act(() => result.current.setDraft("const value = 6;"));
    act(() => result.current.requestSave());
    await confirm(result);
    await waitFor(() => expect(result.current.error).toContain("no longer bound"));
    // Nothing re-routed the save on its own.
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(openWorkspaceEdit).not.toHaveBeenCalled();
    expect(result.current.canChooseWorkspaceSave).toBe(true);

    await act(async () => {
      await result.current.chooseWorkspaceSave();
    });
    expect(openWorkspaceEdit).toHaveBeenCalledWith(file);
    expect(result.current.writer).toBe("workspace");
    expect(result.current.draft).toBe("const value = 6;");
    // A fresh confirmation against the named file is still required.
    expect(result.current.confirmingSave).toBe(true);
    expect(saveFile).toHaveBeenCalledTimes(1);

    await confirm(result);
    expect(saveFile).toHaveBeenCalledTimes(2);
    expect(saveFile.mock.calls[1]![0]).toEqual(workspaceBinding(file));
    expect(result.current.editing).toBe(false);
    const workspaceAttempt = facts.filter((fact) => fact.details?.mode === "workspace");
    expect(workspaceAttempt.map((fact) => fact.phase)).toEqual(["intent", "started", "succeeded"]);
    expect(workspaceAttempt.some((fact) => "session_id" in fact)).toBe(false);
    unsubscribe();
  });

  it("refuses the explicit workspace choice when the file changed since the draft began", async () => {
    const saveFile = vi.fn(async (_binding: FileEditBinding): Promise<WorkspaceFileReadResult> => {
      throw new Error("This edit was started in a chat that is no longer bound to this Files pane.");
    });
    const openWorkspaceEdit = vi.fn(async (target: WorkspaceFileReadResult) =>
      workspaceBinding(target, "someone else's text"),
    );
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file,
        openEdit: openAsSession(),
        openWorkspaceEdit,
        saveFile,
      }),
    );

    await begin(result);
    act(() => result.current.setDraft("const value = 6;"));
    act(() => result.current.requestSave());
    await confirm(result);
    await act(async () => {
      await result.current.chooseWorkspaceSave();
    });

    expect(result.current.writer).toBe("session");
    expect(result.current.confirmingSave).toBe(false);
    expect(result.current.error).toBe(
      "Could not switch to saving on disk: value.ts changed on disk since you started editing. Your text is still here.",
    );
    expect(result.current.draft).toBe("const value = 6;");
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it("locks the edit from dispatch to settlement: no typing, discard or new edit", async () => {
    let finish: (value: WorkspaceFileReadResult) => void = () => {};
    const saveFile = vi.fn(
      () => new Promise<WorkspaceFileReadResult>((resolve) => { finish = resolve; }),
    );
    const openEdit = openAsWorkspace();
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit, saveFile }),
    );
    await begin(result);
    act(() => result.current.requestSave("const value = 10;"));
    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.confirmSave(); });
    expect(result.current.savePending).toBe(true);
    act(() => result.current.setDraft("typed while saving"));
    act(() => result.current.cancel());
    await begin(result);
    expect(result.current.draft).toBe("const value = 10;");
    expect(result.current.hasPendingEdit).toBe(true);
    expect(openEdit).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ ...file, contents: "const value = 10;" });
      await pending;
    });
    expect(result.current.editing).toBe(false);
  });

  it("drops an open that completes after the user left and came back to the same path", async () => {
    let opened: (binding: FileEditBinding) => void = () => {};
    const openEdit = vi.fn(
      () => new Promise<FileEditBinding>((resolve) => { opened = resolve; }),
    );
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const view = renderHook(
      ({ visit }) => useFileEditing({ canEdit: true, file, openEdit, saveFile: vi.fn(), visit }),
      { initialProps: { visit: 1 } },
    );
    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = view.result.current.begin(); });
    view.rerender({ visit: 2 }); // same path, a new visit
    await act(async () => {
      opened(workspaceBinding(file));
      await pending;
    });
    expect(view.result.current.editing).toBe(false);
    expect(view.result.current.hasPendingEdit).toBe(false);
    expect(facts).toEqual([]);
    unsubscribe();
  });

  it("when native authority is unknown, edits on disk only on the user's explicit choice", async () => {
    const unknown = Object.assign(new Error("Lens could not confirm whether this chat's file manager is running."), {
      code: "native_unknown",
    });
    const openEdit = vi.fn(async () => { throw unknown; });
    const openWorkspaceEdit = openAsWorkspace();
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit, openWorkspaceEdit, saveFile: vi.fn() }),
    );

    await begin(result);
    expect(result.current.editing).toBe(false);
    expect(openWorkspaceEdit).not.toHaveBeenCalled();
    expect(result.current.diskChoice).toBe(
      "Lens could not confirm whether this chat's file manager is running.",
    );

    await act(async () => {
      await result.current.editOnDisk();
    });
    expect(openWorkspaceEdit).toHaveBeenCalledWith(file);
    expect(result.current.editing).toBe(true);
    expect(result.current.writer).toBe("workspace");
    expect(result.current.diskChoice).toBeNull();
  });

  it("compares a BOM file without its BOM when the user chooses to save on disk", async () => {
    const bomFile = { ...file, contents: "\uFEFFconst value = 1;" };
    const saveFile = vi.fn(async (binding: FileEditBinding, text: string) => {
      if (binding.writer === "session") throw new Error("no longer bound");
      return { ...bomFile, contents: text };
    });
    const openWorkspaceEdit = vi.fn(async (target: WorkspaceFileReadResult) => ({
      ...workspaceBinding(target, "const value = 1;"),
      bom: true,
    }));
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file: bomFile,
        openEdit: vi.fn(async (target: WorkspaceFileReadResult) => sessionBinding(target)),
        openWorkspaceEdit,
        saveFile,
      }),
    );
    await begin(result);
    act(() => result.current.setDraft("\uFEFFconst value = 2;"));
    act(() => result.current.requestSave());
    await confirm(result);
    await act(async () => {
      await result.current.chooseWorkspaceSave();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.writer).toBe("workspace");
    expect(result.current.draft).toBe("const value = 2;");
    await confirm(result);
    expect(saveFile.mock.calls[1]![1]).toBe("const value = 2;");
  });

  it("an uncertain save ends the edit, keeps its warning in the fact, and is not retried", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn(async (_binding: FileEditBinding, text: string) => ({
      ...file,
      contents: text,
      durability: "unknown" as const,
    }));
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit: openAsWorkspace(), saveFile }),
    );
    await begin(result);
    act(() => result.current.setDraft("const value = 12;"));
    act(() => result.current.requestSave());
    await confirm(result);
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(result.current.editing).toBe(false);
    const done = facts.find((fact) => fact.phase === "succeeded");
    expect(done?.details).toMatchObject({ mode: "workspace", status: "durability-unknown" });
    unsubscribe();
  });

  it("a binding from another pane owner is kept recoverable but is neither editable nor sendable", async () => {
    const saveFile = vi.fn();
    const openEdit = vi.fn(async (target: WorkspaceFileReadResult) => ({
      ...workspaceBinding(target),
      owner: "pane-1",
    }));
    const view = renderHook(
      ({ owner }) => useFileEditing({ canEdit: true, file, openEdit, saveFile, owner }),
      { initialProps: { owner: "pane-1" } },
    );
    await begin(view.result);
    act(() => view.result.current.setDraft("pane one text"));
    view.rerender({ owner: "pane-2" });
    expect(view.result.current.editing).toBe(false);
    expect(view.result.current.staleDraft).toBe(true);
    expect(view.result.current.draft).toBe("pane one text");
    act(() => view.result.current.requestSave());
    await confirm(view.result);
    expect(saveFile).not.toHaveBeenCalled();
    // The same owner again (for example history -> Current) is not stale.
    view.rerender({ owner: "pane-1" });
    expect(view.result.current.editing).toBe(true);
    expect(view.result.current.staleDraft).toBe(false);
  });

  it("a new Edit beside a retired draft keeps the retired text until the user discards it", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const other = { ...file, path: "/repo/other.ts", contents: "other" };
    const openEdit = vi.fn(async (target: WorkspaceFileReadResult) => ({
      ...workspaceBinding(target),
      owner: target.path === file.path ? "pane-1" : "pane-2",
    }));
    const view = renderHook(
      ({ owner, target }) => useFileEditing({ canEdit: true, file: target, openEdit, saveFile: vi.fn(), owner }),
      { initialProps: { owner: "pane-1", target: file } },
    );
    await begin(view.result);
    act(() => view.result.current.setDraft("retired text"));
    view.rerender({ owner: "pane-2", target: other });
    expect(view.result.current.hasPendingEdit).toBe(false);
    expect(view.result.current.retiredDrafts.map((kept) => [kept.path, kept.text])).toEqual([
      [file.path, "retired text"],
    ]);
    await begin(view.result);
    expect(view.result.current.editing).toBe(true);
    expect(view.result.current.retiredDrafts.map((kept) => kept.text)).toEqual(["retired text"]);
    act(() => view.result.current.discardRetired(view.result.current.retiredDrafts[0]!.id));
    expect(view.result.current.retiredDrafts).toEqual([]);
    const retiredIntent = facts[0]!.action_id;
    expect(facts.filter((fact) => fact.action_id === retiredIntent).map((fact) => fact.phase)).toEqual([
      "intent",
      "cancelled",
    ]);
    unsubscribe();
  });

  it("an open error and a disk offer from an earlier owner are retired", async () => {
    const unknown = Object.assign(new Error("Lens could not confirm"), { code: "native_unknown" });
    const view = renderHook(
      ({ owner }) =>
        useFileEditing({
          canEdit: true, file, owner, saveFile: vi.fn(),
          openEdit: vi.fn(async () => { throw unknown; }),
          openWorkspaceEdit: openAsWorkspace(),
        }),
      { initialProps: { owner: "pane-1" } },
    );
    await begin(view.result);
    expect(view.result.current.diskChoice).not.toBeNull();
    view.rerender({ owner: "pane-2" });
    expect(view.result.current.diskChoice).toBeNull();
    expect(view.result.current.openError).toBeNull();
  });

  it("keeps an unsaved draft when another file is selected and restores it on return", async () => {
    const otherFile = { ...file, path: "/repo/other.ts", contents: "other" };
    const saveFile = vi.fn();
    const openEdit = openAsWorkspace();
    const view = renderHook(
      ({ selectedFile }) =>
        useFileEditing({
          canEdit: true,
          file: selectedFile,
          openEdit,
          saveFile,
        }),
      { initialProps: { selectedFile: file } },
    );

    await begin(view.result);
    act(() => view.result.current.setDraft("const value = 9;"));
    view.rerender({ selectedFile: otherFile });
    expect(view.result.current.editing).toBe(false);
    expect(view.result.current.hasPendingEdit).toBe(true);

    view.rerender({ selectedFile: file });
    expect(view.result.current.editing).toBe(true);
    expect(view.result.current.draft).toBe("const value = 9;");
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("edits and saves a file outside any project-linked folder and clears dirty state (T-578)", async () => {
    const outsideFile: WorkspaceFileReadResult = {
      ...file,
      path: "/home/earl/Downloads/outside.md",
      contents: "original\n",
    };
    const saveFile = vi.fn(async (_binding: FileEditBinding, contents: string) => ({
      ...outsideFile,
      contents,
    }));
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file: outsideFile,
        openEdit: openAsWorkspace(),
        saveFile,
      }),
    );

    await begin(result);
    expect(result.current.editing).toBe(true);
    expect(result.current.dirty).toBe(false);
    act(() => result.current.setDraft("updated outside\n"));
    expect(result.current.dirty).toBe(true);
    act(() => result.current.requestSave());
    await confirm(result);

    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(saveFile.mock.calls[0]?.[0]).toMatchObject({
      writer: "workspace",
      path: "/home/earl/Downloads/outside.md",
    });
    expect(result.current.editing).toBe(false);
    expect(result.current.dirty).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("formats raw OS permission-denied errors (EACCES/EPERM/EROFS) cleanly without stack traces and keeps the draft (T-578)", async () => {
    const cases: Array<[string, string]> = [
      [
        "Error invoking remote method 'lens:invoke': Error: workspace.save_file_edit: [Errno 13] Permission denied: '/etc/hosts'\nTraceback (most recent call last):\n  File 'file_edit.py', line 773",
        "Could not save file edit. Permission denied. Your text is still here.",
      ],
      [
        "EPERM: operation not permitted, open '/protected/file.txt'\n    at Object.openSync (node:fs:581:18)",
        "Could not save file edit. Permission denied. Your text is still here.",
      ],
      [
        "Error invoking remote method 'lens:invoke': Error: workspace.save_file_edit: [Errno 30] Read-only file system: '/mnt/ro/notes.md'",
        "Could not save file edit. The file system is read-only. Your text is still here.",
      ],
    ];
    for (const [rawError, expectedMessage] of cases) {
      const saveFile = vi.fn(async (): Promise<WorkspaceFileReadResult> => {
        throw new Error(rawError);
      });
      const { result, unmount } = renderHook(() =>
        useFileEditing({ canEdit: true, file, openEdit: openAsWorkspace(), saveFile }),
      );
      await begin(result);
      act(() => result.current.setDraft("unsaved user work"));
      act(() => result.current.requestSave());
      await confirm(result);

      await waitFor(() => expect(result.current.error).toBe(expectedMessage));
      expect(result.current.error).not.toMatch(/Traceback|Errno|node:fs|lens:invoke/);
      expect(result.current.editing).toBe(true);
      expect(result.current.dirty).toBe(true);
      expect(result.current.draft).toBe("unsaved user work");
      unmount();
    }
  });

  it("formats raw OS permission-denied errors cleanly when Edit cannot open a file (T-578)", async () => {
    const saveFile = vi.fn();
    const openEdit = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'lens:invoke': Error: workspace.read_workspace_file: [Errno 13] Permission denied: '/root/secret.txt'",
      );
    });
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, openEdit, saveFile }),
    );

    await begin(result);
    expect(result.current.editing).toBe(false);
    expect(result.current.openError).toBe("Can't edit value.ts here. Permission denied.");
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("negative control: a session-bound agent file_manager permission failure never falls back silently to disk saving (T-578)", async () => {
    const saveFile = vi.fn(async (): Promise<WorkspaceFileReadResult> => {
      throw new Error("Path is outside the agent workspace boundary.");
    });
    const openWorkspaceEdit = openAsWorkspace();
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file,
        openEdit: openAsSession(),
        openWorkspaceEdit,
        saveFile,
      }),
    );

    await begin(result);
    expect(result.current.writer).toBe("session");
    act(() => result.current.setDraft("agent-bound edit"));
    act(() => result.current.requestSave());
    await confirm(result);

    await waitFor(() => expect(result.current.error).toContain("outside the agent workspace boundary"));
    // Still bound to the session writer; workspace opener was never called automatically.
    expect(result.current.writer).toBe("session");
    expect(openWorkspaceEdit).not.toHaveBeenCalled();
    expect(result.current.draft).toBe("agent-bound edit");
    expect(result.current.dirty).toBe(true);
  });
});
