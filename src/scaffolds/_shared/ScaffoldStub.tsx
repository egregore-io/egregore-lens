import type { ScaffoldPanelData } from "@/lib/types";
import { useScaffold } from "@/workspace/WorkspaceProvider";
import { PanelSurface } from "@/shell/PanelSurface";

// Stage 0a stub: placeholder panel for any scaffold UI counterpart.
// Shows name + token counter sourced from egregore-side state. Real
// scaffold UIs (file tree, doc viewer, terminal, task list) replace
// these in Stage 0b.

interface Props {
  scaffoldName: string;
  title: string;
  body?: string;
}

export function ScaffoldStub({ scaffoldName, title, body }: Props) {
  const data = useScaffold(scaffoldName);
  const tokens = pickTokens(data);

  return (
    <PanelSurface>
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border px-3 text-xs">
        <div className="flex items-center gap-2">
          <span className="font-medium">{title}</span>
          {data?.summary && (
            <span className="truncate text-muted-foreground">
              {data.summary}
            </span>
          )}
        </div>
        {tokens != null && (
          <TokenChip tokens={tokens} />
        )}
      </div>
      <div className="flex flex-1 items-center justify-center px-6 text-center text-xs text-muted-foreground">
        {body ?? `${scaffoldName} UI counterpart — Stage 0b.`}
      </div>
    </PanelSurface>
  );
}

function TokenChip({ tokens }: { tokens: number }) {
  return (
    <span
      className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
      title="Scaffold tokens (chars/4 over rendered XML)"
    >
      {formatTokens(tokens)} tok
    </span>
  );
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

// Token field varies by scaffold — egregore reports `tokens` on shell, per-
// file `tokens` summed across `state.files` for file_manager, and a
// `utilization` proxy for internal_notes. task_list doesn't expose one yet.
function pickTokens(data: ScaffoldPanelData | null): number | null {
  if (!data) return null;
  const state = data.state as Record<string, unknown>;
  if (typeof state?.tokens === "number") return state.tokens;
  if (data.type === "file_manager") {
    const files = (state?.files ?? {}) as Record<string, { tokens?: number }>;
    let total = 0;
    for (const block of Object.values(files)) total += block?.tokens ?? 0;
    return total;
  }
  if (data.type === "internal_notes" && typeof state?.utilization === "number") {
    return Math.round(state.utilization as number);
  }
  return null;
}
