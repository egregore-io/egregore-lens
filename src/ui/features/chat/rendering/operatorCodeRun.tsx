import { createContext, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { Root } from "mdast";
import type { Plugin } from "unified";
import { visit } from "unist-util-visit";
import type { LayoutPort } from "@/ports";
import type { TerminalRunLanguage, TerminalRunResult } from "@/types/electron";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { toast } from "@/stores/toasts";
import { prepareOperatorSessionShellDrawer } from "@/ui/scaffolds/shell/prepareOperatorSessionShell";
import { selectOperatorShellSession, selectedOperatorShellSession, useOperatorShellOpener } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "@/ui/terminal/provider/electronTerminalProvider";
import { LOCAL_SHELL_CWD_FAILED_REASON, LOCAL_SHELL_CWD_PENDING_REASON, useOperatorShellCwd } from "@/ui/terminal/useLocalShellCwd";

export type OperatorChatRunScope = Readonly<{
  sessionKey: string;
  frame: string;
  chatId: string;
  projectId?: string | null;
  localSessionFolder?: string;
  projectIsCurrent?(): boolean;
  sourceKey?: string;
  sourceKeyNow?(): string | undefined;
}>;
export const OperatorChatTranscript = createContext<OperatorChatRunScope | null>(null);
export const OperatorShellFence = createContext<{ nonce: string; transcript: OperatorChatRunScope } | null>(null);

const SUBMISSION_UNKNOWN = "Could not confirm execution. Check Shell before trying again.";
const DRAWER_UNAVAILABLE = "Could not open this session’s Shell. Check its folder and the bottom drawer.";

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

function focusDrawerTerminal(doc: Document, surfaceId: string) {
  const frame = Array.from(doc.querySelectorAll<HTMLElement>('[data-region="bottom-wrap"] [data-surface-id]'))
    .find((element) => element.dataset.surfaceId === surfaceId);
  const input = frame?.querySelector<HTMLTextAreaElement>("[data-lens-terminal-input] textarea");
  if (!input || input.disabled || input.closest("[inert], [hidden]")) return false;
  input.focus({ preventScroll: true });
}

function chatSourceIsCurrent(scope: OperatorChatRunScope): boolean {
  return (!scope.projectIsCurrent || scope.projectIsCurrent()) &&
    (!scope.sourceKeyNow || (Boolean(scope.sourceKey) && scope.sourceKeyNow() === scope.sourceKey));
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
  const cwd = useOperatorShellCwd(layout, scope?.projectId, scope?.localSessionFolder);
  const visit = useRef<object | null>(null);
  const pending = useRef(false);
  const opener = useMemo(() => {
    if (!scope || !layout) return null;
    return {
      sessionKey: scope.sessionKey,
      async open() {
        const bridge = window.lensElectron;
        if (!bridge?.terminalPrepareSessionShell || pending.current || !chatSourceIsCurrent(scope)) return;
        if (cwd.status !== "ready" || !cwd.cwd) {
          if (cwd.status === "failed") cwd.retry();
          toast({ kind: "error", message: cwd.status === "pending" ? LOCAL_SHELL_CWD_PENDING_REASON : LOCAL_SHELL_CWD_FAILED_REASON });
          return;
        }
        const selection = selectChatShell(layout, scope);
        if (!selection) return;
        pending.current = true;
        const startedUnder = visit.current;
        const isCurrent = () => visit.current === startedUnder && cwd.isCurrent() &&
          chatSourceIsCurrent(scope) && selectedOperatorShellSession(layout) === selection;
        try {
          const drawer = await prepareOperatorSessionShellDrawer({
            layout, sessionKey: scope.sessionKey, cwd: cwd.cwd, isCurrent,
            prepare: (input) => bridge.terminalPrepareSessionShell!(input),
          });
          if (drawer && isCurrent()) focusDrawerTerminal(document, drawer.surfaceId);
        } catch {
          if (isCurrent()) toast({ kind: "error", message: DRAWER_UNAVAILABLE });
        } finally {
          pending.current = false;
        }
      },
    };
  }, [scope, cwd, layout?.getState]);
  useLayoutEffect(() => {
    visit.current = opener;
    return () => { visit.current = null; };
  }, [opener]);
  useOperatorShellOpener(scope?.frame, opener);
}

/** One trusted click: prepare, reveal, and submit once into that exact Shell. */
export async function runOperatorCodeBlock({
  layout, command, language, cwd, sessionKey, doc, isCurrent, prepare, run,
}: {
  layout: LayoutPort;
  command: string;
  language: TerminalRunLanguage;
  cwd: string;
  sessionKey: string;
  doc: Document;
  isCurrent(): boolean;
  prepare(input: { endpointId: string; cwd: string }): Promise<{ started: boolean }>;
  run(input: { command: string; language: TerminalRunLanguage; endpointId: string }): Promise<TerminalRunResult>;
}) {
  let submitted = false;
  try {
    if (!isCurrent() || !layout.getState) return;
    const drawer = await prepareOperatorSessionShellDrawer({ layout, cwd, sessionKey, isCurrent, prepare });
    if (!drawer) return;
    const sameDrawerIsActive = () => {
      const state = layout.getState!();
      const bottom = state.regions.bottom;
      const endpoint = state.surfaces[drawer.surfaceId]?.terminalBinding?.endpoint;
      const metadata = endpoint?.metadata;
      return bottom.mode === "open" && bottom.activeSurfaceId === drawer.surfaceId &&
        state.activeRegionId === "bottom" && state.activeSurfaceId === drawer.surfaceId &&
        endpoint?.providerId === LOCAL_ELECTRON_TERMINAL_PROVIDER_ID &&
        endpoint.endpointId === drawer.endpointId &&
        metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) &&
        metadata.operatorDrawer === true;
    };
    if (!isCurrent() || !sameDrawerIsActive()) return;
    submitted = true;
    const outcome = await run({ command, language, endpointId: drawer.endpointId });
    if (outcome.status === "submitted") {
      if (isCurrent() && sameDrawerIsActive()) focusDrawerTerminal(doc, drawer.surfaceId);
    } else if (isCurrent()) {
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
  const cwd = useOperatorShellCwd(layout, transcript.projectId, transcript.localSessionFolder);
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
  }, [bridge, command, cwd, language, layout?.openSurface, layout?.getState, transcript]);

  if (!bridge?.terminalPrepareSessionShell || !bridge.terminalRunBlock || !layout?.getState) return null;
  const run = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const button = event.currentTarget;
    const visit = currentVisit.current;
    if (!event.nativeEvent.isTrusted || !visit || !button.isConnected || busy.current ||
        cwd.status !== "ready" || !cwd.cwd) return;
    const sourceIsCurrent = () => currentVisit.current === visit && button.isConnected &&
      cwd.isCurrent() && chatSourceIsCurrent(transcript);
    if (!sourceIsCurrent()) return;
    const selection = selectChatShell(layout, transcript);
    if (!selection) return;
    busy.current = true;
    setPending(true);
    try {
      await runOperatorCodeBlock({
        layout,
        command,
        language,
        cwd: cwd.cwd,
        sessionKey: transcript.sessionKey,
        doc: button.ownerDocument,
        isCurrent: () => sourceIsCurrent() && selectedOperatorShellSession(layout) === selection,
        prepare: (input) => bridge.terminalPrepareSessionShell!(input),
        run: (input) => bridge.terminalRunBlock!(input),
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
        disabled={pending || cwd.status !== "ready"}
        title={cwd.status === "failed" ? LOCAL_SHELL_CWD_FAILED_REASON
          : cwd.status === "pending" ? LOCAL_SHELL_CWD_PENDING_REASON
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
