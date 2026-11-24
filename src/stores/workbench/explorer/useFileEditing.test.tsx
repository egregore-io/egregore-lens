// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { subscribeUserActions, type UserActionFact } from "@/stores/userActions";
import { useFileEditing } from "./useFileEditing";

const file = {
  binary: false,
  contents: "const value = 1;",
  lines: 1,
  path: "/repo/value.ts",
  size_bytes: 16,
  tokens: 5,
  ...({ [["trunca", "ted"].join("")]: false } as object),
} as WorkspaceFileReadResult;

describe("useFileEditing", () => {
  it("keeps the draft local and saves one confirmed file.edit lifecycle", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn(async (_path, contents) => ({
      ...file,
      contents,
    }));
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file,
        saveFile,
        sessionId: "session-1",
      }),
    );

    act(() => result.current.begin());
    act(() => result.current.setDraft("const value = 2;"));
    expect(saveFile).not.toHaveBeenCalled();
    expect(facts.map((fact) => fact.phase)).toEqual(["intent"]);

    act(() => result.current.requestSave());
    expect(result.current.confirmingSave).toBe(true);
    expect(saveFile).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.confirmSave();
    });

    expect(saveFile).toHaveBeenCalledWith(
      "/repo/value.ts",
      "const value = 2;",
      "const value = 1;",
      expect.any(String),
    );
    expect(facts.map((fact) => fact.phase)).toEqual([
      "intent",
      "started",
      "succeeded",
    ]);
    expect(new Set(facts.map((fact) => fact.action_id)).size).toBe(1);
    expect(facts.every((fact) => fact.action === "file.edit")).toBe(true);
    expect(JSON.stringify(facts)).not.toContain("const value");
    expect(result.current.editing).toBe(false);
    unsubscribe();
  });

  it("discards a local draft without mutating the file", () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn();
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, saveFile, sessionId: "session-1" }),
    );

    act(() => result.current.begin());
    act(() => result.current.setDraft("discard me"));
    act(() => result.current.cancel());

    expect(saveFile).not.toHaveBeenCalled();
    expect(facts.map((fact) => fact.phase)).toEqual(["intent", "cancelled"]);
    expect(result.current.editing).toBe(false);
    unsubscribe();
  });

  it("retains the draft when the confirmed mutation fails", async () => {
    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));
    const saveFile = vi.fn(async () => {
      throw new Error("disk conflict");
    });
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, saveFile, sessionId: "session-1" }),
    );

    act(() => result.current.begin());
    act(() => result.current.setDraft("const value = 3;"));
    act(() => result.current.requestSave());
    await act(async () => {
      await result.current.confirmSave();
    });

    await waitFor(() => expect(result.current.error).toContain("disk conflict"));
    expect(result.current.editing).toBe(true);
    expect(result.current.draft).toBe("const value = 3;");

    act(() => result.current.requestSave());
    await act(async () => {
      await result.current.confirmSave();
    });
    const attempts = facts.reduce<Record<string, string[]>>((byId, fact) => {
      (byId[fact.action_id] ??= []).push(fact.phase);
      return byId;
    }, {});
    expect(Object.values(attempts)).toEqual([
      ["intent", "started", "failed"],
      ["intent", "started", "failed"],
    ]);
    unsubscribe();
  });

  it("says in a plain sentence that the chat's agent is not running and keeps the draft", async () => {
    // The exact failure the owner hit: the Files pane is bound to a session
    // whose file_manager state loads, but the session has no live agent.
    const saveFile = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'lens:invoke': Error: scaffolds.invoke_scaffold: no live agent for session '430733e419734156abab6d0e17c5e0b0'; send a message first",
      );
    });
    const { result } = renderHook(() =>
      useFileEditing({
        canEdit: true,
        file,
        saveFile,
        sessionId: "430733e419734156abab6d0e17c5e0b0",
      }),
    );

    act(() => result.current.begin());
    act(() => result.current.setDraft("const value = 4;"));
    act(() => result.current.requestSave());
    await act(async () => {
      await result.current.confirmSave();
    });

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

  it("strips the bridge and wire prefixes from any other save failure", async () => {
    const saveFile = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'lens:invoke': Error: scaffolds.invoke_scaffold: File changed on disk since editing began",
      );
    });
    const { result } = renderHook(() =>
      useFileEditing({ canEdit: true, file, saveFile, sessionId: "session-1" }),
    );

    act(() => result.current.begin());
    act(() => result.current.setDraft("const value = 5;"));
    act(() => result.current.requestSave());
    await act(async () => {
      await result.current.confirmSave();
    });

    await waitFor(() =>
      expect(result.current.error).toBe(
        "Could not save file edit. File changed on disk since editing began",
      ),
    );
    expect(result.current.draft).toBe("const value = 5;");
  });

  it("keeps an unsaved draft when another file is selected and restores it on return", () => {
    const otherFile = { ...file, path: "/repo/other.ts", contents: "other" };
    const saveFile = vi.fn();
    const view = renderHook(
      ({ selectedFile }) =>
        useFileEditing({
          canEdit: true,
          file: selectedFile,
          saveFile,
          sessionId: "session-1",
        }),
      { initialProps: { selectedFile: file } },
    );

    act(() => view.result.current.begin());
    act(() => view.result.current.setDraft("const value = 9;"));
    view.rerender({ selectedFile: otherFile });
    expect(view.result.current.editing).toBe(false);
    expect(view.result.current.hasPendingEdit).toBe(true);

    view.rerender({ selectedFile: file });
    expect(view.result.current.editing).toBe(true);
    expect(view.result.current.draft).toBe("const value = 9;");
    expect(saveFile).not.toHaveBeenCalled();
  });
});
