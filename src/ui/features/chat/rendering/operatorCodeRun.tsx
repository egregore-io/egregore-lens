import { createContext, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { Root } from "mdast";
import type { Plugin } from "unified";
import { visit } from "unist-util-visit";
import type { LayoutPort } from "@/ports";
import type { TerminalRunLanguage, TerminalRunResult, TerminalShellPreparation, TerminalShellPreparationDecision } from "@/types/electron";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { toast } from "@/stores/toasts";
import { prepareOperatorSessionShellTab } from "@/ui/scaffolds/shell/prepareOperatorSessionShell";
import { selectOperatorShellSession, selectedOperatorShellSession, useOperatorShellOpener } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "@/ui/terminal/provider/electronTerminalProvider";
import { captureOperatorShellFocus, operatorShellAttachmentId } from "@/ui/terminal/terminalSessionRegistry";
import { localShellsAvailable } from "@/ui/terminal/localShell";
import { isShellTabShowing, sessionShellTitleFor } from "@/ui/terminal/shellTabs";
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
const SHELL_TAB_UNAVAILABLE = "Could not open this session’s Shell. Check its folder.";
const SHELL_START_TIMEOUT = 5000;

export function isTerminalRunLanguage(value: unknown): value is TerminalRunLanguage {
  return value === "bash" || value === "zsh" || value === "sh" || value === "shell";
}

/** True when an untagged code block uses Claude Code's `! ` shell prefix on every non-empty line. */
export function isBangPrefixedShellBlock(code: string): boolean {
  const nonEmpty = code.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return false;
  return (
    nonEmpty.every((line) => line.startsWith("! ")) &&
    nonEmpty.some((line) => line.slice(2).trim().length > 0)
  );
}

/** Strip a leading `! ` (Claude Code shell prefix) per line before execution. */
export function stripBangShellPrefix(code: string): string {
  return code
    .split(/\r?\n/)
    .map((line) => (line.startsWith("! ") ? line.slice(2) : line))
    .join("\n");
}

// Programs whose name hardly begins a sentence. A word that does (make, find, go, test) is left out.
const COMMAND = /^(?:[A-Za-z_]\w*=\S*\s+)*(?:(?:sudo|git|gh|npm|npx|pnpm|yarn|bun|node|python3?|pip3?|uv|cargo|rustup|docker|podman|kubectl|systemctl|journalctl|apt|apt-get|dnf|brew|curl|wget|ssh|scp|rsync|cd|ls|mkdir|chmod|chown|tar|unzip|bash|sh|zsh|nexus|lens-cmd|claude|codex)(?=\s|$)|export\s+[A-Za-z_]\w*=)/;
// What these programs print themselves: "npm error code ENOENT", "yarn run v1.22".
const PRINTED = /^\S+\s+(?:(?:error|err!|warn|warning|notice|verbose|sill)(?=[\s:]|$)|(?:run|install)\s+v\d)/i;
// A script by its name or its options. "./README.md" and "./src/ui" are only places.
const SCRIPT_HERE = /^\.\/(?:[^\s/.]+(?=\s|$)|\S+\.(?:sh|bash|zsh|run|AppImage)(?=\s|$)|\S+\s+--?\w)/;

/** True when every line of an untagged block begins with a command; comments and continued lines do not count. */
export function isCommandBlock(code: string): boolean {
  const lines = code
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  return lines.length > 0 && lines.every((line) => (COMMAND.test(line) && !PRINTED.test(line)) ||
    // Several bare paths are a list of files.
    (SCRIPT_HERE.test(line) && (lines.length === 1 || /\s/.test(line))));
}

/** Resolve the Run shell dialect for a fenced block (tagged shell dialect, or untagged commands). */
export function resolveOperatorRunLanguage(lang: unknown, code: string): TerminalRunLanguage | null {
  const normalized = typeof lang === "string" ? lang.trim().toLowerCase() : "";
  if (isTerminalRunLanguage(normalized)) {
    return stripBangShellPrefix(code).trim().length > 0 ? normalized : null;
  }
  if (!normalized && (isBangPrefixedShellBlock(code) || isCommandBlock(code))) {
    return "shell";
  }
  return null;
}

const LENS_SELF_STOP_PATTERNS: readonly RegExp[] = [
  /\bsystemctl\b[^\n;&|]*\b(?:stop|restart|kill|reload-or-restart|try-restart|try-reload-or-restart)\b[^\n;&|]*(?:\blens[-a-z0-9_.*@]*|\begregore-lens[-a-z0-9_.*@]*)/i,
  /\b(?:pkill|killall)\b[^\n;&|]*(?:\begregore-lens\b|\blens-projects-run\b|\blens\.electron_bridge\b|\blens\b|\belectron\b)/i,
  /\bkill\b[^\n;&|]*(?:\$PPID|\$\{PPID\}|\$\(\s*pgrep[^\n)]*(?:lens|electron)|`\s*pgrep[^`]*(?:lens|electron))/i,
];

/** Return a human warning if a canonical shell command appears to stop, kill, or restart Lens itself. */
export function detectLensSelfStopCommand(command: string): string | null {
  const executable = command
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith("#");
    })
    .join("\n");
  if (!executable) return null;
  if (LENS_SELF_STOP_PATTERNS.some((pattern) => pattern.test(executable))) {
    return "Warning: this command would stop or restart Lens itself and interrupt your session.";
  }
  return null;
}

/** Extract the real host refusal reason from an Electron IPC rejection. */
export function formatTerminalRunError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const cleaned = raw
    .replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/i, "")
    .replace(/^(?:TerminalAccessError|Error):\s*/, "")
    .trim();
  return cleaned || SUBMISSION_UNKNOWN;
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
      if (!resolveOperatorRunLanguage(node.lang, node.value)) return;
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
          const drawer = await prepareOperatorSessionShellTab({
            layout, sessionKey: scope.sessionKey, title: sessionShellTitleFor(layout, scope.frame), cwd: folder, isCurrent,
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
          if (isCurrent()) toast({ kind: "error", message: SHELL_TAB_UNAVAILABLE });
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
  layout, command, language, cwd, sessionKey, title, focus, isCurrent, startupFolderIsCurrent, prepare, finish, run, onNeedsFolder,
}: {
  layout: LayoutPort;
  command: string;
  language: TerminalRunLanguage;
  cwd?: string;
  sessionKey: string;
  /** The session Shell tab's name ("Sender · Shell"). */
  title?: string;
  focus: ReturnType<typeof captureOperatorShellFocus>;
  isCurrent(): boolean;
  startupFolderIsCurrent?(): boolean;
  prepare(input: { endpointId: string; cwd?: string }): Promise<TerminalShellPreparation>;
  finish(input: TerminalShellPreparationDecision): Promise<boolean>;
  run(input: { command: string; language: TerminalRunLanguage; endpointId: string; attachId: string }): Promise<TerminalRunResult>;
  onNeedsFolder?(): void;
}) {
  let phase: "prepare" | "run" = "prepare";
  let handedOff = false;
  try {
    if (!isCurrent() || !layout.getState) return;
    const drawer = await prepareOperatorSessionShellTab({
      layout, cwd, sessionKey, title, isCurrent, startupFolderIsCurrent, prepare, finish,
    });
    if (!drawer) return;
    if ("needsFolder" in drawer) {
      onNeedsFolder?.();
      return;
    }
    // Run submits only into the exact Shell tab the user sees now.
    const sameShellTabIsShowing = () => {
      const state = layout.getState!();
      const endpoint = state.surfaces[drawer.surfaceId]?.terminalBinding?.endpoint;
      const metadata = endpoint?.metadata;
      return isShellTabShowing(state, drawer.surfaceId) &&
        endpoint?.providerId === LOCAL_ELECTRON_TERMINAL_PROVIDER_ID &&
        endpoint.endpointId === drawer.endpointId &&
        metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) &&
        metadata.operatorDrawer === true;
    };
    const viewIsCurrent = () => isCurrent() && sameShellTabIsShowing();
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
        phase = "run";
        outcome = await run({ command, language, endpointId: drawer.endpointId, attachId });
        if (outcome.status !== "starting") break;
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
  } catch (error) {
    if (phase === "run") {
      toast({
        kind: "error",
        message: formatTerminalRunError(error),
      });
    } else if (isCurrent()) {
      toast({
        kind: "error",
        message: SHELL_TAB_UNAVAILABLE,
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
  const [confirmingSelfStop, setConfirmingSelfStop] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const busy = useRef(false);
  const mounted = useRef(false);
  const currentVisit = useRef<object | null>(null);
  // Single canonical normalization boundary: strip at most one leading `! ` per line
  // from the authored fence text, then inspect and dispatch those exact bytes.
  const canonicalCommand = useMemo(() => stripBangShellPrefix(command), [command]);
  const selfStopWarning = useMemo(() => detectLensSelfStopCommand(canonicalCommand), [canonicalCommand]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    currentVisit.current = {};
    setConfirmingSelfStop(false);
    return () => { currentVisit.current = null; };
  }, [
    bridge, command, language, layout?.openSurface, layout?.getState,
    transcript.frame, transcript.chatId, transcript.sessionKey, transcript.sourceKey,
  ]);

  if (!localShellsAvailable() || !bridge?.terminalPrepareSessionShell || !bridge.terminalFinishSessionShell ||
    !bridge.terminalRunBlock || !layout?.getState) return null;
  const execute = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const button = event.currentTarget;
    const anchor = anchorRef.current;
    const visit = currentVisit.current;
    if (
      !event.nativeEvent.isTrusted ||
      !visit ||
      !button.isConnected ||
      !anchor?.isConnected ||
      busy.current
    ) return;
    // Close over the persistent mounted anchor (not the transient Run-anyway button)
    // so dismissing the confirmation banner does not cancel an approved execution.
    const sourceIsCurrent = () => currentVisit.current === visit && anchor.isConnected &&
      chatSourceIsCurrent(transcript);
    if (!sourceIsCurrent()) return;
    setConfirmingSelfStop(false);
    const focus = captureOperatorShellFocus(anchor.ownerDocument);
    const selection = selectChatShell(layout, transcript);
    if (!selection) { focus.cancel(); return; }
    busy.current = true;
    setPending(true);
    try {
      const folder = startupFolder(transcript, cwd);
      await runOperatorCodeBlock({
        layout,
        command: canonicalCommand,
        language,
        cwd: folder,
        sessionKey: transcript.sessionKey,
        title: sessionShellTitleFor(layout, transcript.frame),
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
  const onRunClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (
      !event.nativeEvent.isTrusted ||
      !currentVisit.current ||
      !event.currentTarget.isConnected ||
      !anchorRef.current?.isConnected ||
      busy.current
    ) return;
    if (selfStopWarning && !confirmingSelfStop) {
      setConfirmingSelfStop(true);
      return;
    }
    void execute(event);
  };

  return (
    <span ref={anchorRef} className="lens-chat-code__run-anchor">
      {confirmingSelfStop && selfStopWarning ? (
        <span
          className="lens-chat-code__run-warning"
          data-testid="chat-code-run-warning"
          role="alertdialog"
          aria-label="Confirm stopping Lens"
        >
          <span>{selfStopWarning}</span>
          <button
            className="lens-chat-code__copy lens-chat-code__open"
            data-testid="chat-code-run-confirm"
            disabled={pending}
            type="button"
            onClick={(event) => { void execute(event); }}
          >
            Run anyway
          </button>
          <button
            className="lens-chat-code__copy"
            data-testid="chat-code-run-cancel"
            disabled={pending}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setConfirmingSelfStop(false);
            }}
          >
            Cancel
          </button>
        </span>
      ) : (
        <button
          className="lens-chat-code__copy lens-chat-code__open"
          data-testid="chat-code-run"
          disabled={pending}
          title={cwd.status !== "ready" ? "Run in your existing Shell; starting one requires a verified folder"
            : selfStopWarning ?? "Run this command in your session Shell"}
          type="button"
          onClick={onRunClick}
        >
          Run
        </button>
      )}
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
    </span>
  );
}
