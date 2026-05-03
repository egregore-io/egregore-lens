// Shell scaffold body — terminal aesthetic + a real prompt the user can
// type into. User commands run through invoke_scaffold("shell", "execute"),
// updating the same scaffold state the LLM reads on its next turn.

import { useState, useRef, useEffect } from "react";
import type { ShellCommandEntry, ShellState } from "../../lib/types";
import type { InvokeFn } from "./index";

interface Props {
  summary: string;
  state: ShellState;
  onInvoke?: InvokeFn;
}

export function ShellPanel({ state, onInvoke }: Props) {
  const cwd = state.current_directory || "/";
  const history = state.command_history || [];
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight });
  }, [history.length]);

  const submit = async () => {
    if (!onInvoke || busy) return;
    const cmd = input.trim();
    if (!cmd) return;
    setBusy(true);
    setInput("");
    try {
      await onInvoke("shell", "execute", { command: cmd });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="terminal">
      <div className="terminal-bar" title={cwd}>
        <span className="terminal-dot" data-tone="r" />
        <span className="terminal-dot" data-tone="y" />
        <span className="terminal-dot" data-tone="g" />
        <span className="terminal-bar-cwd">{cwd}</span>
        {(() => {
          // Rough estimate of how much context the shell history is
          // contributing. The scaffold doesn't tokenize itself client-side,
          // so this is chars/4 across all command input/output/error.
          // Useful as a "is the history getting big" indicator.
          let chars = 0;
          for (const c of history) {
            chars += (c.input?.length ?? 0) + (c.output?.length ?? 0) + (c.error?.length ?? 0);
          }
          if (chars === 0) return null;
          const tok = Math.ceil(chars / 4);
          return (
            <span className="terminal-bar-tokens" title="Estimated tokens (chars/4) across the shell history">
              ~{tok} tok
            </span>
          );
        })()}
      </div>

      <div className="terminal-body" ref={bodyRef}>
        {history.length === 0 && !busy && (
          <div className="terminal-line">
            <span className="terminal-prompt">$</span>
            <span className="terminal-cursor">▎</span>
          </div>
        )}
        {history.map((cmd, i) => (
          <CommandBlock key={i} cmd={cmd} />
        ))}
        {busy && (
          <div className="terminal-line">
            <span className="terminal-prompt">$</span>
            <span className="terminal-input">{input || "..."}</span>
            <span className="terminal-cursor">▎</span>
          </div>
        )}
      </div>

      {onInvoke && (
        <form
          className="terminal-input-row"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <span className="terminal-prompt">$</span>
          <input
            className="terminal-input-field"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={busy ? "running…" : "type a command, Enter to run"}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
          />
        </form>
      )}
    </div>
  );
}

function CommandBlock({ cmd }: { cmd: ShellCommandEntry }) {
  const ok = (cmd.exit_code ?? 0) === 0;
  return (
    <div className="terminal-block">
      <div className="terminal-line">
        <span className="terminal-prompt">$</span>
        <span className="terminal-input">{cmd.input}</span>
      </div>
      {cmd.output && <pre className="terminal-output">{cmd.output}</pre>}
      {cmd.error && <pre className="terminal-error">{cmd.error}</pre>}
      {!ok && (
        <div className="terminal-exit">
          exit <span className="terminal-exit-code">{cmd.exit_code}</span>
        </div>
      )}
    </div>
  );
}
