import { createContext, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { Root } from "mdast";
import type { Plugin } from "unified";
import { visit } from "unist-util-visit";
import type { LayoutPort } from "@/ports";
import type { TerminalRunLanguage, TerminalRunResult, TerminalShellPreparation, TerminalShellPreparationDecision } from "@/types/electron";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { toast } from "@/stores/toasts";
import { prepareOperatorSessionShellDrawer } from "@/ui/scaffolds/shell/prepareOperatorSessionShell";
import { selectOperatorShellSession, selectedOperatorShellSession, useOperatorShellOpener } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "@/ui/terminal/provider/electronTerminalProvider";
import { captureOperatorShellFocus, operatorShellAttachmentId } from "@/ui/terminal/terminalSessionRegistry";
import { LOCAL_SHELL_CWD_FAILED_REASON, LOCAL_SHELL_CWD_PENDING_REASON, useOperatorShellCwd, type OperatorShellCwd } from "@/ui/terminal/useLocalShellCwd";

export type OperatorChatRunScope = Readonly<{
  sessionKey: string;
  frame: string;
  chatId: string;
  projectId?: string | null;
  localSessionFolder?: string;
  retryLocalSessionFolder?(): void;
  projectIsCurrent?(): boolean;
  sourceKey?: string;
  sourceKeyNow?(): string | undefined;
}>;
export const OperatorChatTranscript = createContext<OperatorChatRunScope | null>(null);
export const OperatorShellFence = createContext<{ nonce: string; transcript: OperatorChatRunScope } | null>(null);

const SUBMISSION_UNKNOWN = "Could not confirm execution. Check Shell before trying again.";
const DRAWER_UNAVAILABLE = "Could not open this session’s Shell. Check its folder and the bottom drawer.";
const SHELL_START_TIMEOUT = 5000;

export function isTerminalRunLanguage(value: unknown): value is TerminalRunLanguage {
  return value === "bash" || value === "zsh" || value === "sh" || value === "shell";
}

/**
 * Only a parsed, closed Markdown fence gets the renderer's private mark. Raw HTML
 * cannot manufacture it with a class or a data-block attribute. This affects only
 * the Run affordance; a trusted click is required to request execution.
 */
export const remarkOperatorShellFences: Plugin<[string], Root> = function (nonce) {
  return (tree, file) => {
    const source = String(file.value);
    visit(tree, "code", (node) => {
      if (!isTerminalRunLanguage(node.lang) || !node.value.trim()) return;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const written = source.slice(start, end);
      const opening = /^(`{3,}|~{3,})/.exec(written)?.[1];
      const lastBreak = written.lastIndexOf("\n");
      if (!opening || lastBreak < 0) return;
      const closing = /^[> \t]*(`{3,}|~{3,})[ \t\r]*$/.exec(written.slice(lastBreak + 1))?.[1];
      if (!closing || opening[0] !== closing[0] || closing.length < opening.length) return;
      const data = (node.data ??= {});
      data.hProperties = { ...data.hProperties, dataLensShellFence: nonce };
    });
  };
};

function chatSourceIsCurrent(scope: OperatorChatRunScope): boolean {
  return !scope.sourceKeyNow || (Boolean(scope.sourceKey) && scope.sourceKeyNow() === scope.sourceKey);
}

function startupFolder(scope: OperatorChatRunScope, cwd: OperatorShellCwd): string | undefined {
  if (cwd.status === "ready" && cwd.isCurrent() && (!scope.projectIsCurrent || scope.projectIsCurrent())) {
    return cwd.cwd ?? undefined;
  }
}

function missingStartupFolder(cwd: OperatorShellCwd, retry = false) {
  if (retry && cwd.status === "failed") cwd.retry();
  toast({ kind: "error", message: cwd.status === "pending" ? LOCAL_SHELL_CWD_PENDING_REASON : LOCAL_SHELL_CWD_FAILED_REASON });
}

function selectChatShell(layout: LayoutPort, scope: OperatorChatRunScope) {
  if (!layout.getState?.().surfaces[scope.frame]) return;
  layout.focusSurface(scope.frame);
  if (layout.getState().activeSurfaceId !== scope.frame) return;
  selectOperatorShellSession(layout, scope.frame, scope.sessionKey);
  const selection = selectedOperatorShellSession(layout);
  if (selection?.frame === scope.frame && selection.sessionKey === scope.sessionKey) return selection;
}

/** The Shell header uses exactly the same originating session and folder as Run. */
export function useOperatorChatShellOpener(scope: OperatorChatRunScope | null) {
  const layout = useLayoutPortOptional();
  const cwd = useOperatorShellCwd(layout, scope?.projectId, scope?.localSessionFolder, scope?.retryLocalSessionFolder);
  const visit = useRef<object | null>(null);
  const pending = useRef(false);
  const visitKey = useMemo(() => ({}), [scope?.frame, scope?.sessionKey, scope?.chatId, scope?.sourceKey, layout?.getState]);
  const opener = useMemo(() => {
    if (!scope || !layout) return null;
    return {
      sessionKey: scope.sessionKey,
      async open() {
        const bridge = window.lensElectron;
        if (!bridge?.terminalPrepareSessionShell || !bridge.terminalFinishSessionShell ||
          pending.current || !chatSourceIsCurrent(scope)) return;
        const focus = captureOperatorShellFocus(document);
        const selection = selectChatShell(layout, scope);
        if (!selection) { focus.cancel(); return; }
        pending.current = true;
        let handedOff = false;
        const isCurrent = () => visit.current === visitKey &&
          chatSourceIsCurrent(scope) && selectedOperatorShellSession(layout) === selection;
        try {
          const folder = startupFolder(scope, cwd);
          const drawer = await prepareOperatorSessionShellDrawer({
            layout, sessionKey: scope.sessionKey, cwd: folder, isCurrent,
            startupFolderIsCurrent: () => !!folder && startupFolder(scope, cwd) === folder,
            prepare: (input) => bridge.terminalPrepareSessionShell!(input),
            finish: (input) => bridge.terminalFinishSessionShell!(input),
          });
          if (drawer && isCurrent()) {
            if ("needsFolder" in drawer) missingStartupFolder(cwd, true);
            else {
              focus.handoff(drawer, isCurrent);
              handedOff = true;
            }
          }
        } catch {
          if (isCurrent()) toast({ kind: "error", message: DRAWER_UNAVAILABLE });
        } finally {
          pending.current = false;
          if (!handedOff) focus.cancel();
        }
      },
    };
  }, [scope, cwd, layout?.getState, visitKey]);
  useLayoutEffect(() => {
    visit.current = visitKey;
    return () => { visit.current = null; };
  }, [visitKey]);
  useOperatorShellOpener(scope?.frame, opener);
}

/** One trusted click: prepare, reveal, and submit once into that exact Shell. */
export async function runOperatorCodeBlock({
  layout, command, language, cwd, sessionKey, focus, isCurrent, startupFolderIsCurrent, prepare, finish, run, onNeedsFolder,
}: {
  layout: LayoutPort;
  command: string;
  language: TerminalRunLanguage;
  cwd?: string;
  sessionKey: string;
  focus: ReturnType<typeof captureOperatorShellFocus>;
  isCurrent(): boolean;
  startupFolderIsCurrent?(): boolean;
  prepare(input: { endpointId: string; cwd?: string }): Promise<TerminalShellPreparation>;
  finish(input: TerminalShellPreparationDecision): Promise<boolean>;
  run(input: { command: string; language: TerminalRunLanguage; endpointId: string; attachId: string }): Promise<TerminalRunResult>;
  onNeedsFolder?(): void;
}) {
  let submitted = false;
  let handedOff = false;
  try {
    if (!isCurrent() || !layout.getState) return;
    const drawer = await prepareOperatorSessionShellDrawer({
      layout, cwd, sessionKey, isCurrent, startupFolderIsCurrent, prepare, finish,
    });
    if (!drawer) return;
    if ("needsFolder" in drawer) {
      onNeedsFolder?.();
      return;
    }
    const sameDrawerIsActive = () => {
      const state = layout.getState!();
      const bottom = state.regions.bottom;
      const endpoint = state.surfaces[drawer.surfaceId]?.terminalBinding?.endpoint;
      const metadata = endpoint?.metadata;
      return bottom.mode === "open" && bottom.activeSurfaceId === drawer.surfaceId &&
        state.activeRegionId === "bottom" && state.activeSurfaceId === drawer.surfaceId &&
        (!state.maximized || state.maximized.surfaceId === drawer.surfaceId) &&
        endpoint?.providerId === LOCAL_ELECTRON_TERMINAL_PROVIDER_ID &&
        endpoint.endpointId === drawer.endpointId &&
        metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) &&
        metadata.operatorDrawer === true;
    };
    const viewIsCurrent = () => isCurrent() && sameDrawerIsActive();
    if (!viewIsCurrent()) return;
    focus.handoff(drawer, viewIsCurrent);
    handedOff = true;
    const end = Date.now() + SHELL_START_TIMEOUT;
    let firstAttachId: string | undefined;
    let outcome: TerminalRunResult | undefined;
    while (viewIsCurrent() && Date.now() < end) {
      const attachId = operatorShellAttachmentId(drawer.endpointId, drawer.surfaceId);
      if (firstAttachId && firstAttachId !== attachId) return;
      if (attachId) {
        firstAttachId = attachId;
        submitted = true;
        outcome = await run({ command, language, endpointId: drawer.endpointId, attachId });
        if (outcome.status !== "starting") break;
        // Main kept no command. Only this visit may attempt again.
        submitted = false;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
    }
    if (!viewIsCurrent()) return;
    if (!outcome || outcome.status === "starting") {
      toast({ kind: "error", message: "Shell did not reach an empty prompt. The command did not run." });
      return;
    }
    if (outcome.status !== "submitted") {
      toast({
        kind: "error",
        message: outcome.status === "busy"
          ? "Shell is busy. The command did not run."
          : SUBMISSION_UNKNOWN,
      });
    }
  } catch {
    if (submitted || isCurrent()) {
      toast({
        kind: "error",
        message: submitted ? SUBMISSION_UNKNOWN : DRAWER_UNAVAILABLE,
      });
    }
  } finally {
    if (!handedOff) focus.cancel();
  }
}

/** Rendering or synthetically clicking Markdown cannot request command execution. */
export function OperatorCodeRunButton({
  command,
  language,
  transcript,
}: {
  command: string;
  language: TerminalRunLanguage;
  transcript: OperatorChatRunScope;
}) {
  const layout = useLayoutPortOptional();
  const cwd = useOperatorShellCwd(layout, transcript.projectId, transcript.localSessionFolder, transcript.retryLocalSessionFolder);
  const bridge = typeof window === "undefined" ? undefined : window.lensElectron;
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const currentVisit = useRef<object | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    currentVisit.current = {};
    return () => { currentVisit.current = null; };
  }, [
    bridge, command, language, layout?.openSurface, layout?.getState,
    transcript.frame, transcript.chatId, transcript.sessionKey, transcript.sourceKey,
  ]);

  if (!bridge?.terminalPrepareSessionShell || !bridge.terminalFinishSessionShell ||
    !bridge.terminalRunBlock || !layout?.getState) return null;
  const run = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const button = event.currentTarget;
    const visit = currentVisit.current;
    if (!event.nativeEvent.isTrusted || !visit || !button.isConnected || busy.current) return;
    const sourceIsCurrent = () => currentVisit.current === visit && button.isConnected &&
      chatSourceIsCurrent(transcript);
    if (!sourceIsCurrent()) return;
    const focus = captureOperatorShellFocus(button.ownerDocument);
    const selection = selectChatShell(layout, transcript);
    if (!selection) { focus.cancel(); return; }
    busy.current = true;
    setPending(true);
    try {
      const folder = startupFolder(transcript, cwd);
      await runOperatorCodeBlock({
        layout,
        command,
        language,
        cwd: folder,
        sessionKey: transcript.sessionKey,
        focus,
        isCurrent: () => sourceIsCurrent() && selectedOperatorShellSession(layout) === selection,
        startupFolderIsCurrent: () => !!folder && startupFolder(transcript, cwd) === folder,
        prepare: (input) => bridge.terminalPrepareSessionShell!(input),
        finish: (input) => bridge.terminalFinishSessionShell!(input),
        run: (input) => bridge.terminalRunBlock!(input),
        onNeedsFolder: () => missingStartupFolder(cwd),
      });
    } finally {
      busy.current = false;
      if (mounted.current) setPending(false);
    }
  };

  return (
    <>
      <button
        className="lens-chat-code__copy lens-chat-code__open"
        data-testid="chat-code-run"
        disabled={pending}
        title={cwd.status !== "ready" ? "Run in your existing Shell; starting one requires a verified folder"
          : "Run this command in your session Shell"}
        type="button"
        onClick={(event) => { void run(event); }}
      >
        Run
      </button>
      {cwd.status === "failed" && (
        <button
          className="lens-chat-code__copy lens-chat-code__open"
          title={LOCAL_SHELL_CWD_FAILED_REASON}
          type="button"
          onClick={(event) => { event.stopPropagation(); cwd.retry(); }}
        >
          Retry folder lookup
        </button>
      )}
    </>
  );
}
