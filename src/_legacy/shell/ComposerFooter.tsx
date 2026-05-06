// ComposerFooter — thin status row beneath the composer surface. Codex
// puts only environment context here ("Work locally", branch); Lens
// keeps a slightly fuller set: status dot, cwd basename, cycle counter,
// scaffold token totals, cumulative usage meter.
//
// Model id, API mode, and subscription pill MOVED into the composer
// surface (rendered by ChatPane via the `composerInside` slot).

import type { ContextSnapshot, FileManagerState, ShellState } from "../../lib/types";
import { UsageMeter } from "../UsageMeter";

interface Props {
  bootError: string | null;
  ready: boolean;
  provider: string | null;
  cwd: string | null;
  snapshot: ContextSnapshot | null;
}

function formatTokenCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function deriveShellTokens(snapshot: ContextSnapshot | null): number | null {
  if (!snapshot) return null;
  for (const s of snapshot.scaffolds) {
    if (s.type !== "shell") continue;
    return (s.state as ShellState)?.tokens ?? null;
  }
  return null;
}

function deriveFileManagerTokens(snapshot: ContextSnapshot | null): number | null {
  if (!snapshot) return null;
  for (const s of snapshot.scaffolds) {
    if (s.type !== "file_manager") continue;
    const st = s.state as FileManagerState;
    const files = st?.files || {};
    let total = 0;
    for (const block of Object.values(files)) total += block?.tokens ?? 0;
    return total;
  }
  return null;
}

function shortenPath(path: string): string {
  const home = "/home/";
  if (!path.startsWith(home)) return path;
  const rest = path.slice(home.length);
  const slash = rest.indexOf("/");
  if (slash === -1) return `~`;
  return `~/${rest.slice(slash + 1)}`;
}

export function ComposerFooter({
  bootError,
  ready,
  provider,
  cwd,
  snapshot,
}: Props) {
  const statusLabel = bootError
    ? "Error"
    : ready
    ? "Ready"
    : provider
    ? "Booting…"
    : "Choose a model";
  const statusAccent: "ok" | "warn" | "error" | "muted" = bootError
    ? "error"
    : ready
    ? "ok"
    : "muted";

  const shellTok = deriveShellTokens(snapshot);
  const fmTok = deriveFileManagerTokens(snapshot);

  return (
    <div className="composer-footer" role="contentinfo">
      <div className="composer-footer-left">
        <span
          className={`status-item status-item-${statusAccent}`}
          title={bootError ?? statusLabel}
        >
          <span className="status-dot" data-accent={statusAccent} />
          <span className="composer-footer__label--sm">{statusLabel}</span>
        </span>

        {cwd && (
          <span
            className="status-item status-item-muted composer-footer__label--sm"
            title={cwd}
          >
            {shortenPath(cwd)}
          </span>
        )}

        {snapshot && (
          <span
            className="status-item status-item-muted composer-footer__label--xs"
            title={`Cycle ${snapshot.episode}`}
          >
            cycle {snapshot.episode}
          </span>
        )}

        {shellTok != null && (
          <span
            className="status-item status-item-muted composer-footer__label--sm"
            title="Shell scaffold tokens (chars/4 over the rendered XML)."
          >
            <span className="status-item-label">shell</span>
            <span className="status-item-value">{formatTokenCount(shellTok)}</span>
          </span>
        )}

        {fmTok != null && (
          <span
            className="status-item status-item-muted composer-footer__label--sm"
            title="File-manager tokens (sum of open files)."
          >
            <span className="status-item-label">files</span>
            <span className="status-item-value">{formatTokenCount(fmTok)}</span>
          </span>
        )}
      </div>

      <div className="composer-footer-right">
        <UsageMeter usage={snapshot?.usage} />
      </div>
    </div>
  );
}
