import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { createUserActionId, emitUserAction, runTrackedUserAction } from "@/stores/userActions";
import { toast } from "@/stores/toasts";
import { fileSaveFailureMessage, withoutBom, type OpenFileEdit, type SaveFileEdit } from "@/stores/workbench/explorer";
import { boxOnLine, sameBox, setBox } from "./checks";

export type ReadingChecks = Readonly<{
  /** Why no box can be ticked, or null. */
  reason: string | null;
  /** The box on this line of the shown text; null when there is none one can tick. */
  box(line: number): { checked: boolean; words: string } | null;
  tick(line: number, checked: boolean): void;
}>;

/** Given by a pane whose reading view takes ticks. */
export const ReadingChecksContext = createContext<ReadingChecks | null>(null);

type Tick = Readonly<{ id: number; path: string; shown: string; line: number; checked: boolean; words: string }>;

/** The door's own sentence, without what it says to somebody who was typing. */
const plain = (error: unknown) => fileSaveFailureMessage(error).replace(/^Could not save file edit\. (?=\S)|\s*Your text is still here\./g, "");

const nameOf = (path: string) => path.split(/[\\/]/).pop() || path;

/**
 * Ticking a box while reading. Each tick is an edit of its own through the
 * same doors as any other: a grant for the text on disk now, the one
 * character, a save that only goes over that text. They go one after the
 * other, in the order they were clicked.
 */
export function useReadingChecks({ file, reason, open, save, refresh, unsaved }: {
  file: WorkspaceFileReadResult | null;
  reason: string | null;
  open?: OpenFileEdit;
  save?: SaveFileEdit;
  /** Reads the shown file again when it is not what the disk has. */
  refresh?: (file: WorkspaceFileReadResult) => Promise<void>;
  /** Text of this file that is not saved: a tick goes into it, and is saved with it. */
  unsaved: { text: string; write(text: string): void } | null;
}): ReadingChecks & { pending: boolean } {
  const [waiting, setWaiting] = useState<readonly Tick[]>([]);
  const queue = useRef<Tick[]>([]);
  const running = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const latest = useRef({ file, open, save, refresh, unsaved });
  latest.current = { file, open, save, refresh, unsaved };

  /** Null when it is in the file, else one sentence. */
  const write = useCallback(async (tick: Tick, target: WorkspaceFileReadResult): Promise<{ problem: string | null; file: WorkspaceFileReadResult; final?: boolean }> => {
    const doors = latest.current;
    const failed = (why: string) => ({ problem: `“${tick.words}” was not ticked in ${nameOf(tick.path)}. ${why}`, file: target });
    if (!doors.open || !doors.save) return failed("It cannot be edited here.");
    let binding;
    try {
      binding = await doors.open(target);
    } catch (error) {
      return failed(plain(error));
    }
    const base = binding.baseContents;
    const text = withoutBom(base);
    const box = sameBox(withoutBom(tick.shown), tick.line, text);
    if (!box) return { ...failed("The file changed meanwhile, and this item could not be found in it for certain."), final: true };
    if (box.checked === tick.checked) {
      if (withoutBom(target.contents) !== text) void doors.refresh?.(target).catch(() => undefined);
      return { problem: null, file: target };
    }
    const contents = base.slice(0, base.length - text.length) + setBox(text, box, tick.checked);
    const actionId = createUserActionId();
    const fact = {
      actionId,
      action: "file.edit",
      area: "files",
      sessionId: binding.writer === "session" ? binding.sessionId : null,
      target: { kind: "file", id: tick.path },
      details: { source: "reading-check", mode: binding.writer } as Record<string, unknown>,
    } as const;
    emitUserAction({ ...fact, phase: "intent" });
    let why = "";
    const saved = await runTrackedUserAction(async () => {
      const result = await doors.save!(binding, contents, actionId);
      if (result.durability === "unknown") fact.details.status = "durability-unknown";
      return result;
    }, { ...fact, toast: false, message: plain, setError: (message) => { why = message ?? ""; } });
    return saved ? { problem: null, file: saved } : failed(why);
  }, []);

  const run = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    // What the last save left, until the pane shows it (or something newer).
    let left: { over: WorkspaceFileReadResult | null; file: WorkspaceFileReadResult } | null = null;
    while (queue.current.length) {
      const tick = queue.current[0]!;
      let problem: string | null = `“${tick.words}” was not ticked: ${nameOf(tick.path)} was closed first.`;
      for (let turn = 0; turn < 3; turn += 1) {
        const shown = latest.current.file;
        const target: WorkspaceFileReadResult | null = left && left.over === shown ? left.file : shown;
        if (!alive.current || !target || shown?.path !== tick.path) break;
        const result = await write(tick, target);
        problem = result.problem;
        if (!problem) {
          left = { over: shown, file: result.file };
          break;
        }
        // Somebody else wrote it in between: once more, over what is there now.
        left = null;
        await latest.current.refresh?.(target).catch(() => undefined);
        if (result.final) break;
        // Until the pane shows what was read.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (problem) toast({ kind: "error", message: problem });
      queue.current.shift();
      if (alive.current) setWaiting([...queue.current]);
    }
    running.current = false;
  }, [write]);

  const shown = unsaved?.text ?? file?.contents ?? "";
  const path = file?.path ?? "";
  const box = useCallback((line: number) => {
    const found = boxOnLine(withoutBom(shown), line);
    if (!found) return null;
    let { checked } = found;
    for (const tick of waiting) {
      if (tick.path === path && sameBox(withoutBom(tick.shown), tick.line, withoutBom(shown))?.at === found.at) checked = tick.checked;
    }
    return { checked, words: found.words };
  }, [path, shown, waiting]);

  const last = useRef(0);
  const tick = useCallback((line: number, checked: boolean) => {
    const { file: target, unsaved: draft } = latest.current;
    if (!target) return;
    const text = draft?.text ?? target.contents;
    const found = boxOnLine(withoutBom(text), line);
    if (!found) return;
    if (draft) {
      draft.write(setBox(withoutBom(text), found, checked));
      return;
    }
    queue.current.push({ id: (last.current += 1), path: target.path, shown: text, line, checked, words: found.words });
    setWaiting([...queue.current]);
    void run();
  }, [run]);

  return useMemo(() => ({ reason, box, tick, pending: waiting.length > 0 }), [box, reason, tick, waiting.length]);
}
