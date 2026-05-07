import { useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  FileText,
  Forward,
  Loader2,
  MoreHorizontal,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { FileBlock, FileManagerState, ToolCallChip } from "@/lib/types";
import {
  useScaffold,
  useWorkspace,
  type PendingMessage,
} from "@/workspace/WorkspaceProvider";

interface AuxiliaryChatBarProps {
  className?: string;
  forceVisible?: boolean;
  showWorkingState?: boolean;
  transcriptOpen?: boolean;
  onToggleTranscript?: () => void;
}

export function AuxiliaryChatBar({
  className,
  forceVisible = false,
  showWorkingState = false,
  transcriptOpen = false,
  onToggleTranscript,
}: AuxiliaryChatBarProps) {
  const { inFlight, pending, toolCalls, actions } = useWorkspace();
  const fm = useScaffold("file_manager");
  const fmState = fm?.state as FileManagerState | undefined;
  const files = useMemo(
    () => Object.values(fmState?.files ?? {}),
    [fmState?.files],
  );
  const modifiedFiles = useMemo(
    () => files.filter((file) => file.modified),
    [files],
  );
  const runningTerminals = useMemo(
    () =>
      toolCalls.filter(
        (call) =>
          call.status === "running" &&
          call.name.toLowerCase().includes("shell"),
      ),
    [toolCalls],
  );
  const elapsed = useElapsed(inFlight);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const hasContent =
    pending.length > 0 ||
    runningTerminals.length > 0 ||
    (showWorkingState && inFlight);

  useEffect(() => {
    if (!hasContent) setDetailsOpen(false);
  }, [hasContent]);

  if (!hasContent && !forceVisible) return null;

  const primary = getPrimaryState({
    elapsed,
    files,
    inFlight,
    modifiedFiles,
    pending,
    runningTerminals,
    showWorkingState,
  });
  const canShowDetails =
    pending.length > 1 ||
    runningTerminals.length > 0 ||
    modifiedFiles.length > 0 ||
    files.length > 0;

  const steerQueued = async (message: PendingMessage) => {
    if (!inFlight) return;
    await actions.sendNow(message.content);
    actions.removeQueued(message.id);
  };

  return (
    <div
      className={cn(
        "relative z-0 mx-auto -mb-3 w-[calc(100%-2.75rem)] max-w-[42rem] overflow-hidden rounded-t-[20px] border border-b-0 border-border/70 bg-card/80 pb-3 shadow-[0_-18px_38px_-24px_rgba(0,0,0,0.9)] ring-1 ring-black/25 backdrop-blur-xl",
        className,
      )}
    >
      <div className="flex min-h-10 items-center gap-2 px-3 pb-3 pt-2 text-xs">
        <AuxIcon state={primary.kind} />
        <button
          type="button"
          onClick={onToggleTranscript}
          disabled={!onToggleTranscript}
          className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
          title={primary.title}
        >
          <span className="min-w-0 truncate text-foreground/90">
            {primary.label}
          </span>
          {primary.meta && (
            <span className="hidden shrink-0 text-muted-foreground sm:inline">
              {primary.meta}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
          {pending.length > 0 && inFlight && (
            <button
              type="button"
              onClick={() => steerQueued(pending[0])}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 hover:bg-accent hover:text-foreground"
              title="Steer the current turn with the next queued message"
            >
              <Forward className="size-3" />
              <span>Steer</span>
            </button>
          )}
          {pending.length > 0 && (
            <button
              type="button"
              onClick={() => actions.removeQueued(pending[0].id)}
              className="flex size-6 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
              title="Remove queued message"
              aria-label="Remove queued message"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
          {showWorkingState && inFlight && pending.length === 0 && (
            <button
              type="button"
              onClick={() => actions.stop()}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 hover:bg-accent hover:text-foreground"
              title="Stop the running turn"
            >
              <Square className="size-3" />
              <span>Stop</span>
            </button>
          )}
          {canShowDetails && (
            <button
              type="button"
              onClick={() => setDetailsOpen((open) => !open)}
              className="flex size-6 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
              title={detailsOpen ? "Hide auxiliary details" : "Show auxiliary details"}
              aria-label="Toggle auxiliary details"
            >
              <MoreHorizontal className="size-3.5" />
            </button>
          )}
          {onToggleTranscript && (
            <button
              type="button"
              onClick={onToggleTranscript}
              className="flex size-6 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
              title={transcriptOpen ? "Hide transcript" : "Show transcript"}
              aria-label="Toggle transcript"
            >
              <ChevronRight
                className={cn(
                  "size-3.5 transition-transform duration-200",
                  transcriptOpen && "rotate-90",
                )}
              />
            </button>
          )}
        </div>
      </div>

      <div
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
          detailsOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <AuxDetails
            files={files}
            modifiedFiles={modifiedFiles}
            pending={pending}
            runningTerminals={runningTerminals}
            onClearQueued={actions.clearQueued}
            onRemoveQueued={actions.removeQueued}
            onSteerQueued={steerQueued}
            canSteer={inFlight}
          />
        </div>
      </div>
    </div>
  );
}

type PrimaryKind = "queued" | "working" | "terminal" | "changes" | "files" | "transcript";

interface PrimaryState {
  kind: PrimaryKind;
  label: string;
  meta?: string;
  title?: string;
}

function getPrimaryState({
  elapsed,
  files,
  inFlight,
  modifiedFiles,
  pending,
  runningTerminals,
  showWorkingState,
}: {
  elapsed: number;
  files: FileBlock[];
  inFlight: boolean;
  modifiedFiles: FileBlock[];
  pending: PendingMessage[];
  runningTerminals: ToolCallChip[];
  showWorkingState: boolean;
}): PrimaryState {
  if (pending.length > 0) {
    const first = pending[0];
    return {
      kind: "queued",
      label: first.content,
      meta: pending.length === 1 ? "queued" : `${pending.length} queued`,
      title: first.content,
    };
  }

  if (runningTerminals.length > 0) {
    const first = runningTerminals[0];
    const command = terminalLabel(first);
    return {
      kind: "terminal",
      label: command,
      meta:
        runningTerminals.length === 1
          ? `running for ${formatElapsed(elapsed)}`
          : `${runningTerminals.length} terminals`,
      title: command,
    };
  }

  if (showWorkingState && inFlight) {
    return {
      kind: "working",
      label: `Working for ${formatElapsed(elapsed)}`,
      meta: "agent active",
    };
  }

  if (modifiedFiles.length > 0) {
    return {
      kind: "changes",
      label: `${modifiedFiles.length} file${modifiedFiles.length === 1 ? "" : "s"} changed`,
      meta: "+0 -0",
    };
  }

  if (files.length > 0) {
    return {
      kind: "files",
      label: `${files.length} file${files.length === 1 ? "" : "s"} in context`,
      meta: formatTokenTotal(files),
    };
  }

  return {
    kind: "transcript",
    label: "Show transcript",
  };
}

function AuxIcon({ state }: { state: PrimaryKind }) {
  const cls = "size-3.5 shrink-0 text-muted-foreground";
  if (state === "queued") return <Forward className={cls} />;
  if (state === "terminal") return <Terminal className={cls} />;
  if (state === "changes" || state === "files") return <FileText className={cls} />;
  if (state === "working") return <Loader2 className={cn(cls, "animate-spin")} />;
  return <ChevronRight className={cls} />;
}

function AuxDetails({
  canSteer,
  files,
  modifiedFiles,
  onClearQueued,
  onRemoveQueued,
  onSteerQueued,
  pending,
  runningTerminals,
}: {
  canSteer: boolean;
  files: FileBlock[];
  modifiedFiles: FileBlock[];
  pending: PendingMessage[];
  runningTerminals: ToolCallChip[];
  onClearQueued: () => void;
  onRemoveQueued: (id: string) => void;
  onSteerQueued: (message: PendingMessage) => Promise<void>;
}) {
  return (
    <div className="flex max-h-[34dvh] flex-col gap-2 overflow-y-auto border-t border-border/45 px-3 py-2 text-xs">
      {pending.length > 0 && (
        <section className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-muted-foreground">
            <span>Queued messages</span>
            {pending.length > 1 && (
              <button
                type="button"
                onClick={onClearQueued}
                className="rounded px-1 hover:bg-accent hover:text-foreground"
              >
                clear
              </button>
            )}
          </div>
          {pending.map((message) => (
            <QueuedMessageRow
              key={message.id}
              canSteer={canSteer}
              message={message}
              onRemove={() => onRemoveQueued(message.id)}
              onSteer={() => onSteerQueued(message)}
            />
          ))}
        </section>
      )}

      {runningTerminals.length > 0 && (
        <section className="flex flex-col gap-1">
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
            Running terminals
          </div>
          {runningTerminals.map((terminal) => (
            <div
              key={terminal.id}
              className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 font-mono text-[11px] text-foreground"
              title={terminalLabel(terminal)}
            >
              <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" />
              <span className="truncate">{terminalLabel(terminal)}</span>
            </div>
          ))}
        </section>
      )}

      {modifiedFiles.length > 0 && (
        <section className="flex flex-col gap-1">
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
            Changes
          </div>
          <FilePillList files={modifiedFiles} />
        </section>
      )}

      {files.length > 0 && (
        <section className="flex flex-col gap-1">
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
            Files in context
          </div>
          <FilePillList files={files} />
        </section>
      )}
    </div>
  );
}

function QueuedMessageRow({
  canSteer,
  message,
  onRemove,
  onSteer,
}: {
  canSteer: boolean;
  message: PendingMessage;
  onRemove: () => void;
  onSteer: () => Promise<void>;
}) {
  return (
    <div className="group flex min-h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent/45">
      <span className="min-w-0 flex-1 truncate text-foreground/90" title={message.content}>
        {message.content}
      </span>
      {canSteer && (
        <button
          type="button"
          onClick={onSteer}
          className="rounded px-1.5 text-[10px] text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover:opacity-100"
        >
          Steer
        </button>
      )}
      <button
        type="button"
        onClick={onRemove}
        className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover:opacity-100"
        aria-label="Remove queued message"
      >
        <Trash2 className="size-3" />
      </button>
    </div>
  );
}

function FilePillList({ files }: { files: FileBlock[] }) {
  return (
    <div className="flex flex-wrap gap-1">
      {files.map((file) => {
        const path = file.path ?? "";
        const name = path.split("/").pop() || path || "untitled";
        return (
          <span
            key={path || name}
            title={path}
            className="inline-flex h-5 max-w-full items-center gap-1 rounded-md bg-secondary/70 px-1.5 text-[11px] text-foreground"
          >
            <span className="truncate">{name}</span>
            {file.tokens != null && (
              <span className="shrink-0 font-mono text-[9px] text-muted-foreground">
                {formatTokens(file.tokens)}
              </span>
            )}
          </span>
        );
      })}
    </div>
  );
}

function terminalLabel(chip: ToolCallChip): string {
  const command = chip.params?.command;
  if (typeof command === "string" && command.trim()) return command;
  try {
    return JSON.stringify(chip.params);
  } catch {
    return chip.name;
  }
}

function formatTokenTotal(files: FileBlock[]): string | undefined {
  const total = files.reduce((sum, file) => sum + (file.tokens ?? 0), 0);
  if (total <= 0) return undefined;
  return formatTokens(total);
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1000).toFixed(0)}k`;
}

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
