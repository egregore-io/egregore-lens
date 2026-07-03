import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Loader } from "lucide-react";
import {
  Input,
  SkeletonList,
} from "@/ui/design/primitives";
import { AsyncListBoundary } from "@/ui/design/patterns";
import { useScaffoldPortForSurface } from "@/stores/ai/scaffolds";
import { surfaceUserActionError } from "@/stores/userActions";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import type { ShellCommandEntry, ShellState } from "@/lib/types";
import "../scaffolds.css";

// Shell scaffold UI counterpart. Renders the scaffold's `command_history`
// as a terminal transcript and exposes a live prompt at the bottom that
// invokes `shell.execute` on Enter. Both agent-issued and user-issued
// commands appear in the same stream — `source === "external"` marks the
// user-driven ones with a small "you" tag.
//
// Dual-use: oversee toggle is presentational for now. Once egregore
// surfaces a non-context-bleed read channel, "detached" will route
// through that instead of `shell.execute`.

export function ShellSurface({
  contract,
  pane,
}: Partial<PaneContributionRenderProps>) {
  const scaffolds = useScaffoldPortForSurface(contract, pane, "shell");
  const data = scaffolds.getScaffold("shell");
  const state = data?.state as ShellState | undefined;
  const history = state?.command_history ?? [];
  const cwd = state?.current_directory ?? "~";
  const loading = data?.status === "loading";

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
      surfaceUserActionError(e, {
        area: "shell",
        action: "execute",
        details: { command },
        message: "Shell command failed.",
      });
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
      className="lens-scaffold-shell-root"
      onClick={() => inputRef.current?.focus()}
    >
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="lens-scaffold-shell-scroll"
      >
        <AsyncListBoundary
          loading={loading}
          isEmpty={history.length === 0}
          loadingFallback={<SkeletonList rows={3} rowHeight={28} />}
          emptyFallback={null}
        >
          {history.map((entry, i) => (
            <CommandBlock key={i} entry={entry} />
          ))}
        </AsyncListBoundary>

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
    <div className="lens-scaffold-shell-block">
      <div className="lens-scaffold-shell-input-line">
        <Prompt cwd={cwd} />
        <span
          className="lens-scaffold-shell-cmd-text"
          data-source={isExternal ? "external" : "agent"}
        >
          {entry.input}
        </span>
        {isExternal && (
          <span className="lens-scaffold-shell-you-badge">
            you
          </span>
        )}
      </div>
      {entry.output && (
        <pre className="lens-scaffold-shell-output">
          {entry.output}
        </pre>
      )}
      {entry.error && (
        <pre className="lens-scaffold-shell-error">
          {entry.error}
        </pre>
      )}
      {failed && (
        <div className="lens-scaffold-shell-exit">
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
    <div className="lens-scaffold-shell-prompt-row">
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
        className="lens-scaffold-shell-input"
      />
      {running && (
        <Loader className="lens-scaffold-shell-loader" />
      )}
    </div>
  );
}

function Prompt({ cwd }: { cwd: string }) {
  return (
    <span className="lens-scaffold-shell-prompt-label">
      <span className="lens-scaffold-shell-prompt-user">user</span>
      <span className="lens-scaffold-shell-prompt-sep">:</span>
      <span className="lens-scaffold-shell-prompt-cwd">{shorten(cwd)}</span>
      <span className="lens-scaffold-shell-prompt-sep">$ </span>
    </span>
  );
}

function shorten(cwd: string): string {
  const home = cwd.match(/^\/home\/[^/]+|^\/Users\/[^/]+/);
  return home ? cwd.replace(home[0], "~") : cwd;
}
