import { createContext, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { Root } from "mdast";
import type { Plugin } from "unified";
import { visit } from "unist-util-visit";
import type { LayoutPort } from "@/ports";
import type { TerminalRunApproval, TerminalRunLanguage, TerminalRunStageResult } from "@/types/electron";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { toast } from "@/stores/toasts";
import { openOperatorShellDrawer } from "@/ui/scaffolds/shell/openFloatingShell";
import { selectOperatorShellSession, selectedOperatorShellSession } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "@/ui/terminal/provider/electronTerminalProvider";
import { LOCAL_SHELL_CWD_PENDING_REASON, useLocalShellCwdFor } from "@/ui/terminal/useLocalShellCwd";

export type OperatorChatRunScope = Readonly<{
  sessionKey: string;
  frame: string;
  chatId: string;
  projectId?: string | null;
  sourceKey?: string;
  sourceKeyNow?(): string | undefined;
}>;
export const OperatorChatTranscript = createContext<OperatorChatRunScope | null>(null);
export const OperatorShellFence = createContext<{ nonce: string; transcript: OperatorChatRunScope } | null>(null);

const STAGED_MESSAGE = "Command staged in Shell. Press Enter to run.";
const STAGED_NEEDS_FOCUS = "Command staged in Shell. Focus Shell and press Enter to run.";
const STAGE_UNKNOWN = "Could not confirm staging. Check Shell before trying again.";

export function isTerminalRunLanguage(value: unknown): value is TerminalRunLanguage {
  return value === "bash" || value === "zsh" || value === "sh" || value === "shell";
}

/**
 * Only a parsed, closed Markdown fence gets the renderer's private mark. Raw HTML
 * cannot manufacture it with a class or a data-block attribute. This affects only
 * the Run affordance; the native confirmation decides whether bytes may execute.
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

function focusDrawerTerminal(doc: Document, surfaceId: string): boolean {
  const frame = Array.from(doc.querySelectorAll<HTMLElement>('[data-region="bottom-wrap"] [data-surface-id]'))
    .find((element) => element.dataset.surfaceId === surfaceId);
  const input = frame?.querySelector<HTMLTextAreaElement>("[data-lens-terminal-input] textarea");
  if (!input || input.disabled || input.closest("[inert], [hidden]")) return false;
  input.focus({ preventScroll: true });
  return doc.activeElement === input && doc.hasFocus();
}

/** Reveal first, obtain native approval, then stage only into that same drawer.
 * This intentionally does not call terminal input or send Enter. */
export async function stageOperatorCodeRun({
  layout, command, language, cwd, sessionKey, doc, isCurrent, approve, stage,
}: {
  layout: LayoutPort;
  command: string;
  language: TerminalRunLanguage;
  cwd: string | null;
  sessionKey: string;
  doc: Document;
  isCurrent(): boolean;
  approve(input: { command: string; language: TerminalRunLanguage; endpointId: string }): Promise<TerminalRunApproval>;
  stage(approvalId: string): Promise<TerminalRunStageResult>;
}) {
  let step: "drawer" | "approve" | "stage" = "drawer";
  try {
    if (!isCurrent() || !layout.getState) return;
    const drawer = openOperatorShellDrawer(layout, { cwd, sessionKey });
    if (!drawer) {
      toast({ kind: "error", message: "Could not open the Shell drawer. No command was staged." });
      return;
    }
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
    step = "approve";
    const approval = await approve({ command, language, endpointId: drawer.endpointId });
    // The short-lived native receipt is not usable by a retired chat or drawer visit.
    if (approval.status !== "approved" || !isCurrent() || !sameDrawerIsActive()) return;
    step = "stage";
    const outcome = await stage(approval.approvalId);
    if (outcome.status === "staged") {
      const focused = isCurrent() && sameDrawerIsActive() && focusDrawerTerminal(doc, drawer.surfaceId);
      toast({ kind: "success", message: focused ? STAGED_MESSAGE : STAGED_NEEDS_FOCUS });
    } else if (isCurrent()) {
      toast({
        kind: "error",
        message: outcome.status === "busy"
          ? "Shell is busy. No command was staged."
          : STAGE_UNKNOWN,
      });
    }
  } catch {
    if (step === "stage" || isCurrent()) {
      toast({
        kind: "error",
        message: step === "stage"
          ? STAGE_UNKNOWN
          : step === "approve"
            ? "Could not approve the command. Check that the Shell drawer has an empty prompt. Nothing was staged."
            : "Could not open the Shell drawer. No command was staged.",
      });
    }
  }
}

/** Authority to run is the native confirmation, not the Markdown or the renderer. */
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
  const cwd = useLocalShellCwdFor(layout, transcript.projectId);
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

  if (!bridge?.terminalApproveRun || !bridge.terminalStageRun || !layout?.getState) return null;
  const run = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const button = event.currentTarget;
    const visit = currentVisit.current;
    if (!event.nativeEvent.isTrusted || !visit || !button.isConnected || busy.current ||
        cwd.status !== "ready") return;
    const sourceIsCurrent = () => currentVisit.current === visit && button.isConnected &&
      (!transcript.sourceKeyNow ||
        (Boolean(transcript.sourceKey) && transcript.sourceKeyNow() === transcript.sourceKey));
    if (!sourceIsCurrent() || !layout.getState!().surfaces[transcript.frame]) return;
    layout.focusSurface(transcript.frame);
    if (layout.getState!().activeSurfaceId !== transcript.frame) return;
    selectOperatorShellSession(layout, transcript.frame, transcript.sessionKey);
    const selection = selectedOperatorShellSession(layout);
    if (!selection || selection.frame !== transcript.frame || selection.sessionKey !== transcript.sessionKey) return;
    busy.current = true;
    setPending(true);
    try {
      await stageOperatorCodeRun({
        layout,
        command,
        language,
        cwd: cwd.cwd,
        sessionKey: transcript.sessionKey,
        doc: button.ownerDocument,
        isCurrent: () => sourceIsCurrent() && selectedOperatorShellSession(layout) === selection,
        approve: (input) => bridge.terminalApproveRun!(input),
        stage: (approvalId) => bridge.terminalStageRun!(approvalId),
      });
    } finally {
      busy.current = false;
      if (mounted.current) setPending(false);
    }
  };

  return (
    <button
      className="lens-chat-code__copy lens-chat-code__open"
      data-testid="chat-code-run"
      disabled={pending || cwd.status === "pending"}
      title={cwd.status === "pending" ? LOCAL_SHELL_CWD_PENDING_REASON : "Stage this command in your Shell…"}
      type="button"
      onClick={(event) => { void run(event); }}
    >
      Run
    </button>
  );
}
