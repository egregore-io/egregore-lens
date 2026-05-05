// ComposerFooter — sits beneath the chat input. Absorbs everything the
// old StatusBar carried: status dot, active profile, cwd, cycle,
// shell/files token totals, subscription usage pill, API mode select,
// and the cumulative UsageMeter. Container queries collapse the labels
// at narrow widths (matches Codex's responsive composer footer).
//
// Reads the snapshot directly so it can render the same derivations
// the old StatusBar did, plus a clickable model id that opens Settings.

import type { ContextSnapshot, FileManagerState, ShellState } from "../../lib/types";
import type { SendMode } from "../../lib/ipc";
import { ApiModeSelect } from "../ApiModeSelect";
import { SubscriptionUsage } from "../SubscriptionUsage";
import { UsageMeter } from "../UsageMeter";

interface Props {
  // Status
  bootError: string | null;
  ready: boolean;
  busy: boolean;

  // Identity / context
  activeProfile: { name: string; provider: string; builtin: boolean } | null;
  provider: string | null;
  cwd: string | null;
  snapshot: ContextSnapshot | null;

  // API mode
  apiMode: SendMode;
  onApiModeChange: (m: SendMode) => void;

  // Open settings (model id click)
  onOpenSettings: () => void;
}

function formatTokenCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function formatProviderId(id: string): string {
  if (!id) return "";
  const idx = id.indexOf(":");
  if (idx === -1) return id;
  return `${id.slice(0, idx)} · ${id.slice(idx + 1)}`;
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

export function ComposerFooter({
  bootError,
  ready,
  activeProfile,
  provider,
  snapshot,
  apiMode,
  onApiModeChange,
  busy,
  onOpenSettings,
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
  const modelId = activeProfile?.provider || provider || "";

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
        {modelId && (
          <button
            type="button"
            className="status-item status-item-muted is-clickable"
            title="Running model. Provider + model are stored on the active profile — open Settings to change."
            onClick={onOpenSettings}
          >
            <span className="status-item-label composer-footer__label--xs">model</span>
            <span className="status-model-id">{formatProviderId(modelId)}</span>
          </button>
        )}
        <SubscriptionUsage
          providerKey={modelId}
          refreshKey={snapshot?.episode}
        />
        <ApiModeSelect value={apiMode} onChange={onApiModeChange} disabled={busy} />
        <UsageMeter usage={snapshot?.usage} />
      </div>
    </div>
  );
}
