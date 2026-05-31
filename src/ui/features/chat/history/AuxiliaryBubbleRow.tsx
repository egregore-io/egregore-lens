import { ChevronRight, Eye, Minus } from "lucide-react";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";
import type { AuxiliaryItem } from "./types";

export function AuxiliaryBubbleRow({
  item,
  minimized,
  onInspectAuxiliary,
  onMinimizedChange,
}: {
  item: AuxiliaryItem;
  minimized: boolean;
  onInspectAuxiliary: (sessionId: string) => Promise<void>;
  onMinimizedChange: (minimized: boolean) => void;
}) {
  const inspectSessionId = auxiliaryInspectSessionId(item);
  const statusClass =
    item.status === "error"
      ? "border-destructive/50 bg-destructive/10 text-destructive"
      : item.status === "running"
        ? "border-amber-400/35 bg-amber-400/10 text-amber-200"
        : "border-amber-400/25 bg-amber-400/5 text-amber-100";

  if (minimized) {
    return (
      <div className="flex justify-end">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={`inline-flex h-8 max-w-full items-center gap-2 rounded-full border px-3 text-xs shadow-sm transition hover:border-amber-300/60 ${statusClass}`}
          onClick={() => onMinimizedChange(false)}
          title={`Show ${item.name}`}
        >
          <Eye className="size-3.5 shrink-0" />
          <span className="font-medium">{item.name}</span>
          <span className="text-muted-foreground">watched</span>
          <ChevronRight className="size-3 shrink-0" />
        </Button>
      </div>
    );
  }

  return (
    <section className="max-w-[760px] rounded-xl border border-amber-400/35 bg-amber-400/[0.075] px-4 py-3 text-sm shadow-[0_0_30px_rgba(245,158,11,0.10)]">
      <div className="flex items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-amber-400/35 bg-amber-400/15 text-amber-200">
          <Eye className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">{item.name}</span>
            <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] uppercase tracking-wide text-muted-foreground">
              {item.status}
            </span>
          </div>
          {item.detail ? (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {item.detail}
            </div>
          ) : null}
        </div>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
          onClick={() => onMinimizedChange(true)}
          title={`Minimize ${item.name}`}
        >
          <Minus className="size-3.5" />
        </IconButton>
        {inspectSessionId ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-amber-400/25 bg-amber-400/10 px-2 text-xs font-medium text-amber-100 transition hover:border-amber-300/60 hover:bg-amber-400/15"
            onClick={() => void onInspectAuxiliary(inspectSessionId)}
            title={`Inspect ${item.name} branch`}
          >
            Inspect
            <ChevronRight className="size-3" />
          </Button>
        ) : null}
      </div>
      <div className="mt-3 leading-6 text-foreground">{item.summary}</div>
      {item.reason ? (
        <div className="mt-2 rounded-md border border-amber-400/15 bg-background/40 px-3 py-2 text-xs leading-5 text-muted-foreground">
          {item.reason}
        </div>
      ) : null}
    </section>
  );
}

function auxiliaryInspectSessionId(item: AuxiliaryItem): string | null {
  const result = item.result ?? {};
  return (
    item.branchSessionId ??
    stringFromRecord(result, "auxiliary_session_id") ??
    stringFromRecord(result, "auxiliary_branch_id") ??
    stringFromRecord(result, "branch_session_id") ??
    null
  );
}

function stringFromRecord(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : null;
}
