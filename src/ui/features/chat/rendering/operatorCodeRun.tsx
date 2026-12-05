import { createContext, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { Root } from "mdast";
import type { Plugin } from "unified";
import { visit } from "unist-util-visit";
import type { TerminalRunLanguage } from "@/types/electron";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { toast } from "@/stores/toasts";
import {
  isOperatorRunEndpoint,
  LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
} from "@/ui/terminal/provider/electronTerminalProvider";
import { LOCAL_SHELL_CWD_PENDING_REASON, useLocalShellCwdFor } from "@/ui/terminal/useLocalShellCwd";

export const OperatorChatTranscript = createContext<string | null>(null);
export const OperatorShellFence = createContext<{ nonce: string; transcript: string } | null>(null);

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

/** Authority to run is the native confirmation, not the Markdown or the renderer. */
export function OperatorCodeRunButton({
  command,
  language,
  transcript,
}: {
  command: string;
  language: TerminalRunLanguage;
  transcript: string;
}) {
  const layout = useLayoutPortOptional();
  const openSurface = layout?.openSurface;
  const cwd = useLocalShellCwdFor(layout);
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
  }, [bridge, command, cwd, language, openSurface, transcript]);

  if (!bridge?.terminalApproveRun || !bridge.terminalStartRun || !openSurface) return null;
  const run = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const button = event.currentTarget;
    const visit = currentVisit.current;
    if (!event.nativeEvent.isTrusted || !visit || !button.isConnected || busy.current ||
        cwd.status !== "ready") return;
    busy.current = true;
    setPending(true);
    try {
      const approval = await bridge.terminalApproveRun!({
        command,
        language,
        ...(cwd.cwd ? { cwd: cwd.cwd } : {}),
      });
      // A removed fence or a new pane/project visit cannot present a terminal
      // from a held approval. The unattached main-process grant simply expires.
      if (currentVisit.current !== visit || !button.isConnected ||
          approval.status !== "approved") return;
      if (!isOperatorRunEndpoint(approval.endpointId)) {
        throw new Error("Invalid Run endpoint.");
      }
      openSurface({
        kind: "terminal",
        title: "Run command",
        regionAffinity: "right",
        terminalBinding: {
          endpoint: {
            providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
            endpointId: approval.endpointId,
            title: "Run command",
            writable: true,
            resizePty: true,
          },
        },
      });
    } catch {
      if (currentVisit.current === visit) {
        toast({ kind: "error", message: "Could not open the Run terminal. Check the command and try again." });
      }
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
      title={cwd.status === "pending" ? LOCAL_SHELL_CWD_PENDING_REASON : "Run in your own terminal…"}
      type="button"
      onClick={(event) => { void run(event); }}
    >
      Run
    </button>
  );
}
