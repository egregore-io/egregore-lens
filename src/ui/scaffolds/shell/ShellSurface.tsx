import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Loader, Maximize2, Minimize2, PanelBottom } from "lucide-react";
import {
  IconButton,
  Input,
} from "@/ui/design/primitives";
import { useScaffoldPort } from "@/stores/ai/scaffolds";
import { OverseeToggle, type OverseeMode } from "@/ui/scaffolds/_shared/OverseeToggle";
import { useLayoutMax } from "@/stores/workbench/layout";
import type { ShellCommandEntry, ShellState } from "@/lib/types";

// Shell scaffold UI counterpart. Renders the scaffold's `command_history`
// as a terminal transcript and exposes a live prompt at the bottom that
// invokes `shell.execute` on Enter. Both agent-issued and user-issued
// commands appear in the same stream — `source === "external"` marks the
// user-driven ones with a small "you" tag.
//
// Dual-use: oversee toggle is presentational for now. Once egregore
// surfaces a non-context-bleed read channel, "detached" will route
// through that instead of `shell.execute`.

export function ShellSurface() {
  const scaffolds = useScaffoldPort();
  const data = scaffolds.getScaffold("shell");
  const state = data?.state as ShellState | undefined;
  const history = state?.command_history ?? [];
  const cwd = state?.current_directory ?? "~";
  const tokens = state?.tokens ?? null;
  const [mode, setMode] = useState<OverseeMode>("oversee");
  const { maximized, toggle, toggleDock } = useLayoutMax();
  const isMaximized = maximized === "dock";

  const [draft, setDraft] = useState("");
  const [running, setRunning] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Stick-to-bottom unless the user scrolled up to read.
  const stickRef = useRef(true);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 32;
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [history.length, running]);

  const submit = useCallback(async () => {
    const command = draft.trim();
    if (!command || running) return;
    setDraft("");
    setRunning(true);
    try {
      await scaffolds.invoke({
        scaffoldType: "shell",
        operation: "execute",
        params: { command },
      });
    } catch (e) {
      console.error("shell.execute failed", e);
    } finally {
      setRunning(false);
      // Refocus so the user can keep typing without re-clicking.
      inputRef.current?.focus();
    }
  }, [scaffolds, draft, running]);

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div
      className="flex h-full w-full flex-col bg-card"
      onClick={() => inputRef.current?.focus()}
    >
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-2 text-xs">
        <span className="font-medium">Shell</span>
        <span className="truncate text-muted-foreground">{cwd}</span>
        <div className="flex-1" />
        <OverseeToggle mode={mode} onChange={setMode} compact />
        {tokens != null && (
          <span
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
            title="Scaffold tokens"
          >
            {formatTokens(tokens)} tok
          </span>
        )}
        <ChromeIcon
          title={isMaximized ? "Restore" : "Maximize"}
          onClick={() => toggle("dock")}
        >
          {isMaximized ? (
            <Minimize2 className="size-3.5" />
          ) : (
            <Maximize2 className="size-3.5" />
          )}
        </ChromeIcon>
        <ChromeIcon title="Hide terminal" onClick={toggleDock}>
          <PanelBottom className="size-3.5" />
        </ChromeIcon>
      </div>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-2 font-mono text-xs leading-relaxed"
      >
        {history.length === 0 && (
          <div className="text-muted-foreground">
            No commands yet — type a command below.
          </div>
        )}

        {history.map((entry, i) => (
          <CommandBlock key={i} entry={entry} />
        ))}

        <LivePrompt
          cwd={cwd}
          draft={draft}
          running={running}
          onChange={setDraft}
          onKey={onKey}
          inputRef={inputRef}
        />
      </div>
    </div>
  );
}

function CommandBlock({ entry }: { entry: ShellCommandEntry }) {
  const cwd = entry.working_directory || "~";
  const isExternal = entry.source === "external";
  const failed =
    typeof entry.exit_code === "number" && entry.exit_code !== 0;
  return (
    <div className="mb-2 min-w-0">
      <div className="flex flex-wrap items-baseline gap-1.5">
        <Prompt cwd={cwd} />
        <span
          className={`min-w-0 break-all ${isExternal ? "text-foreground" : "text-muted-foreground"}`}
        >
          {entry.input}
        </span>
        {isExternal && (
          <span className="rounded bg-secondary px-1 text-[9px] uppercase tracking-wider text-muted-foreground">
            you
          </span>
        )}
      </div>
      {entry.output && (
        <pre className="whitespace-pre-wrap break-all text-muted-foreground">
          {entry.output}
        </pre>
      )}
      {entry.error && (
        <pre className="whitespace-pre-wrap break-all text-destructive">
          {entry.error}
        </pre>
      )}
      {failed && (
        <div className="text-[10px] text-destructive">
          exit {entry.exit_code}
        </div>
      )}
    </div>
  );
}

function LivePrompt({
  cwd,
  draft,
  running,
  onChange,
  onKey,
  inputRef,
}: {
  cwd: string;
  draft: string;
  running: boolean;
  onChange: (v: string) => void;
  onKey: (e: KeyboardEvent<HTMLInputElement>) => void;
  inputRef: React.MutableRefObject<HTMLInputElement | null>;
}) {
  // Auto-focus the live prompt when the surface mounts so the user can
  // start typing immediately (matches the "click anywhere to focus"
  // behavior of a real terminal).
  useEffect(() => {
    inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="flex min-w-0 items-baseline gap-1.5">
      <Prompt cwd={cwd} />
      <Input
        ref={inputRef}
        type="text"
        value={draft}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKey}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        disabled={running}
        className="min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-xs leading-relaxed text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60"
      />
      {running && (
        <Loader className="size-3 animate-spin text-muted-foreground" />
      )}
    </div>
  );
}

function Prompt({ cwd }: { cwd: string }) {
  return (
    <span className="shrink-0">
      <span className="text-emerald-400">user</span>
      <span className="text-muted-foreground">:</span>
      <span className="text-sky-400">{shorten(cwd)}</span>
      <span className="text-muted-foreground">$ </span>
    </span>
  );
}

function shorten(cwd: string): string {
  const home = cwd.match(/^\/home\/[^/]+|^\/Users\/[^/]+/);
  return home ? cwd.replace(home[0], "~") : cwd;
}

function ChromeIcon({
  children,
  title,
  onClick,
}: {
  children: React.ReactNode;
  title: string;
  onClick?: () => void;
}) {
  return (
    <IconButton
      type="button"
      title={title}
      aria-label={title}
      variant="ghost"
      size="icon-xs"
      onClick={onClick}
      className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {children}
    </IconButton>
  );
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
