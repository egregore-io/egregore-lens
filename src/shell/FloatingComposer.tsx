import { useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  FileText,
  Forward,
  Loader,
  Terminal,
  X,
} from "lucide-react";
import { ChatHistory } from "@/surfaces/chat/ChatHistory";
import { ComposerInput } from "@/surfaces/chat/ComposerInput";
import { invokeScaffold } from "@/lib/ipc";
import type { FileBlock, FileManagerState, ToolCallChip } from "@/lib/types";
import {
  useScaffold,
  useWorkspace,
  type PendingMessage,
} from "@/workspace/WorkspaceProvider";
import { useLayoutMax } from "./LayoutMaxContext";

// Floating chat overlay used when a non-center slot is maximized. The
// docked chat panel is hidden — this stack is what the user reaches for to
// keep talking to the agent.
//
// Vocab: "chat bar" = the slim composer pill at the bottom. "Auxiliary
// chat bar" = the centered, slightly narrower bar above it that doubles
// as the drawer handle. Clicking the auxiliary bar pulls the chat
// history up from behind it.
//
//   ╭───────── chat history (drawer) ──────────╮  ← only when open
//   ╰──────────────────────────────────────────╯
//          ╭── auxiliary chat bar  › ──╮          ← centered, narrower
//   ╭──────╯                           ╰──────╮
//   │ +  Ask for follow-up changes        ➤   │   ← chat bar
//   ╰──────────────────────────────────────────╯

export function FloatingComposer() {
  const { maximized } = useLayoutMax();
  const { inFlight, pending, toolCalls } = useWorkspace();
  const fm = useScaffold("file_manager");
  const fmState = fm?.state as FileManagerState | undefined;
  const openedFiles = useMemo(
    () => Object.values(fmState?.files ?? {}),
    [fmState?.files],
  );
  // Background terminals = shell tool calls currently running. The
  // backend's tool name is `shell_execute`; match permissively in case
  // future tool variants share the prefix.
  const runningTerminals = useMemo(
    () =>
      toolCalls.filter(
        (c) => c.status === "running" && c.name.toLowerCase().includes("shell"),
      ),
    [toolCalls],
  );
  const [open, setOpen] = useState(false);
  if (!maximized || maximized === "center") return null;

  // Aux bar surfaces four things — in-flight turn, queued messages,
  // running shell tool calls, or files the agent has open. Hidden only
  // when none apply, so the resting composer is a single pill.
  const showAux =
    inFlight ||
    pending.length > 0 ||
    openedFiles.length > 0 ||
    runningTerminals.length > 0;

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-30 px-4">
      <div className="pointer-events-auto mx-auto flex max-w-2xl flex-col items-stretch">
        {/* Auxiliary chat bar — single container that morphs. Closed: just
            the toggle header (slim pill). Open: the same container expands
            upward, with the toggle staying anchored at the top edge while
            chat history fills in below. Bottom is anchored to the chat bar
            so the growth happens upward. */}
        {showAux && (
          <AuxiliaryChatBar
            open={open}
            onToggle={() => setOpen((v) => !v)}
            openedFiles={openedFiles}
            runningTerminals={runningTerminals}
          />
        )}

        {/* Chat bar — full-width slim composer pill. Solid card so the
            translucent auxiliary bar tucks behind it cleanly. */}
        <div className="relative z-10 rounded-xl border border-border bg-card px-3 shadow-2xl ring-1 ring-black/40">
          <ComposerInput placeholder="Ask for follow-up changes" slim />
        </div>
      </div>
    </div>
  );
}

function AuxiliaryChatBar({
  open,
  onToggle,
  openedFiles,
  runningTerminals,
}: {
  open: boolean;
  onToggle: () => void;
  openedFiles: FileBlock[];
  runningTerminals: ToolCallChip[];
}) {
  const { inFlight, pending, actions } = useWorkspace();
  const elapsed = useElapsed(inFlight);
  // Header label picks the highest-priority active state. Codex parity:
  // a tool currently running takes precedence over a generic
  // in-flight + first-token-pending state.
  const label = runningTerminals.length > 0
    ? `Working · ${runningTerminals.length} terminal${runningTerminals.length === 1 ? "" : "s"} · ${formatElapsed(elapsed)}`
    : inFlight
      ? `Working for ${formatElapsed(elapsed)}`
      : pending.length > 0
        ? `${pending.length} queued`
        : openedFiles.length > 0
          ? `${openedFiles.length} file${openedFiles.length === 1 ? "" : "s"} in context`
          : "Show transcript";

  return (
    <div className="-mb-2 flex w-full max-w-xl flex-col self-center overflow-hidden rounded-t-xl border border-b-0 border-border/60 bg-card/70 pb-2 shadow-[0_-12px_32px_-12px_rgba(0,0,0,0.55)] ring-1 ring-black/30 backdrop-blur-md">
      <button
        type="button"
        onClick={onToggle}
        className="flex h-8 shrink-0 items-center gap-2 px-3 text-xs text-muted-foreground hover:text-foreground"
      >
        <span className="flex-1 truncate text-left">{label}</span>
        <ChevronRight
          className={`size-3.5 transition-transform ${open ? "rotate-90" : "rotate-0"}`}
        />
      </button>
      <div
        className={`flex flex-col transition-[max-height,opacity] duration-200 ease-out ${
          open ? "max-h-[60vh] opacity-100" : "max-h-0 opacity-0"
        }`}
      >
        {runningTerminals.length > 0 && (
          <BackgroundTerminalsPanel terminals={runningTerminals} />
        )}
        {pending.length > 0 && (
          <QueuedFollowUpsPanel
            pending={pending}
            onSteer={actions.sendNow}
            onRemove={actions.removeQueued}
            onClear={actions.clearQueued}
          />
        )}
        {openedFiles.length > 0 && <OpenedFilesPanel files={openedFiles} />}
        <ChatHistory compact />
      </div>
    </div>
  );
}

// Running shell tool calls = background terminals. Informational for
// now — we don't have a per-call cancellation channel; clicking Stop
// would have to interrupt the whole turn, which is what `actions.stop`
// already does at the composer-level Stop button.
function BackgroundTerminalsPanel({
  terminals,
}: {
  terminals: ToolCallChip[];
}) {
  return (
    <div className="flex flex-col gap-1 border-b border-border/40 px-3 py-2">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">
        <Terminal className="size-3" />
        <span>
          Running {terminals.length} terminal{terminals.length === 1 ? "" : "s"}
        </span>
      </div>
      <div className="flex max-h-32 flex-col gap-0.5 overflow-y-auto">
        {terminals.map((t) => (
          <TerminalRow key={t.id} chip={t} />
        ))}
      </div>
    </div>
  );
}

function TerminalRow({ chip }: { chip: ToolCallChip }) {
  const cmd =
    typeof chip.params?.command === "string"
      ? chip.params.command
      : JSON.stringify(chip.params);
  return (
    <div
      title={cmd}
      className="flex h-5 min-w-0 items-center gap-1.5 rounded px-1 font-mono text-[11px]"
    >
      <Loader className="size-3 shrink-0 animate-spin text-muted-foreground" />
      <span className="truncate text-foreground">{cmd}</span>
    </div>
  );
}

// Queued follow-ups — frontend pending list. Each row exposes Steer
// (drain head-of-queue immediately via inject_message("now")) and a
// delete. Codex semantics: Steer = "submit without interrupting the
// model"; while no turn is running, sendNow no-ops, so the row's Steer
// is effectively dimmed in that state.
function QueuedFollowUpsPanel({
  pending,
  onSteer,
  onRemove,
  onClear,
}: {
  pending: PendingMessage[];
  onSteer: (text: string) => Promise<void>;
  onRemove: (id: string) => void;
  onClear: () => void;
}) {
  return (
    <div className="flex flex-col gap-1 border-b border-border/40 px-3 py-2">
      <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <Forward className="size-3" />
          <span>
            {pending.length} queued message{pending.length === 1 ? "" : "s"}
          </span>
        </div>
        {pending.length > 1 && (
          <button
            type="button"
            onClick={onClear}
            title="Drop all queued messages"
            className="rounded px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            clear
          </button>
        )}
      </div>
      <div className="flex max-h-[30dvh] flex-col gap-px overflow-y-auto">
        {pending.map((m) => (
          <QueuedRow
            key={m.id}
            message={m}
            onSteer={() => onSteer(m.content)}
            onRemove={() => onRemove(m.id)}
          />
        ))}
      </div>
    </div>
  );
}

function QueuedRow({
  message,
  onSteer,
  onRemove,
}: {
  message: PendingMessage;
  onSteer: () => Promise<void>;
  onRemove: () => void;
}) {
  const preview =
    message.content.length > 80
      ? message.content.slice(0, 77) + "…"
      : message.content;
  return (
    <div className="group flex h-6 min-w-0 items-center gap-1.5 rounded px-1.5 text-xs hover:bg-accent/40">
      <span className="min-w-0 flex-1 truncate text-foreground" title={message.content}>
        {preview}
      </span>
      <button
        type="button"
        onClick={onSteer}
        title="Submit without interrupting the model — fires at the next yield"
        className="rounded px-1.5 text-[10px] text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover:opacity-100"
      >
        Steer
      </button>
      <button
        type="button"
        onClick={onRemove}
        title="Delete queued message"
        aria-label="Delete queued message"
        className="flex size-4 shrink-0 items-center justify-center rounded opacity-0 transition-opacity hover:bg-background/60 group-hover:opacity-100"
      >
        <X className="size-3" />
      </button>
    </div>
  );
}

// Compact strip listing every file currently in the agent's context
// (file_manager.state.files). Each chip shows the basename + tokens
// and a close button that fires `file_manager.close` to drop it.
function OpenedFilesPanel({ files }: { files: FileBlock[] }) {
  return (
    <div className="flex flex-col gap-1 border-b border-border/40 px-3 py-2">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">
        <FileText className="size-3" />
        <span>Files in agent context</span>
      </div>
      <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
        {files.map((f) => (
          <OpenedFilePill key={f.path ?? "?"} file={f} />
        ))}
      </div>
    </div>
  );
}

function OpenedFilePill({ file }: { file: FileBlock }) {
  const path = file.path ?? "";
  const name = path.split("/").pop() || path;
  const close = async () => {
    if (!path) return;
    try {
      await invokeScaffold("file_manager", "close", { path });
    } catch (e) {
      console.error("file_manager.close failed", e);
    }
  };
  return (
    <span
      title={path}
      className="group flex h-5 max-w-full items-center gap-1 rounded bg-secondary/60 px-1.5 text-[11px] text-foreground"
    >
      <span className="truncate">{name}</span>
      {file.tokens != null && (
        <span className="shrink-0 font-mono text-[9px] text-muted-foreground">
          {formatTokens(file.tokens)}
        </span>
      )}
      <button
        type="button"
        onClick={close}
        title="Drop from agent context"
        aria-label={`Close ${name}`}
        className="flex size-3.5 shrink-0 items-center justify-center rounded opacity-0 transition-opacity group-hover:opacity-100 hover:bg-background/60"
      >
        <X className="size-2.5" />
      </button>
    </span>
  );
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1000).toFixed(0)}k`;
}

// Tracks elapsed seconds while `running` is true; resets on the rising edge.
function useElapsed(running: boolean): number {
  const [start, setStart] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (running && start == null) setStart(Date.now());
    if (!running) setStart(null);
  }, [running, start]);

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);

  if (start == null) return 0;
  return Math.floor((now - start) / 1000);
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}
