import type { ReactNode } from "react";
import { Button } from "@/ui/design/primitives";

export type ContextExplorerTab =
  | "dashboard"
  | "context"
  | "compare"
  | "tokens"
  | "components"
  | "variables"
  | "bus"
  | "overseer";

export type PactViewMode = "realtime" | "traditional";

const CONTEXT_EXPLORER_TABS: Array<{
  id: ContextExplorerTab;
  label: string;
}> = [
  { id: "dashboard", label: "Dashboard" },
  { id: "context", label: "PACT / Request" },
  { id: "compare", label: "Compare" },
  { id: "tokens", label: "Tokens" },
  { id: "components", label: "Components" },
  { id: "variables", label: "Variables" },
  { id: "bus", label: "Bus" },
  { id: "overseer", label: "Overseer" },
];

export function ContextExplorerTabBar({
  activeTab,
  expandAllTrees,
  onSelectTab,
  onToggleExpandAll,
  pactViewMode,
  onPactViewModeChange,
}: {
  activeTab: ContextExplorerTab;
  expandAllTrees: boolean;
  onSelectTab: (tab: ContextExplorerTab) => void;
  onToggleExpandAll: () => void;
  pactViewMode: PactViewMode;
  onPactViewModeChange: (mode: PactViewMode) => void;
}) {
  return (
    <div className="mb-3 flex min-w-0 flex-wrap items-end gap-2 border-b border-border/70">
      <div className="flex min-w-0 flex-wrap gap-1">
        {CONTEXT_EXPLORER_TABS.map((tab) => (
          <ContextExplorerTabButton
            key={tab.id}
            active={activeTab === tab.id}
            onClick={() => onSelectTab(tab.id)}
          >
            {tab.label}
          </ContextExplorerTabButton>
        ))}
      </div>
      <Button
        type="button"
        title={
          expandAllTrees ? "Compact context trees" : "Expand all context trees"
        }
        aria-label={
          expandAllTrees ? "Compact context trees" : "Expand all context trees"
        }
        onClick={onToggleExpandAll}
        variant="outline"
        size="xs"
        className={`mb-1 h-7 shrink-0 rounded-md border px-2 text-[11px] transition-colors ${
          expandAllTrees
            ? "border-sky-500/50 bg-sky-500/10 text-sky-200"
            : "border-border/70 text-muted-foreground hover:bg-accent/50 hover:text-foreground"
        }`}
      >
        {expandAllTrees ? "Compact" : "Expand all"}
      </Button>
      {activeTab === "context" && (
        <div className="mb-1 ml-auto flex h-7 shrink-0 items-center rounded-md border border-border/70 bg-background/40 p-0.5 text-[11px]">
          <Button
            type="button"
            onClick={() => onPactViewModeChange("realtime")}
            variant="ghost"
            size="xs"
            className={`h-6 rounded px-2 transition-colors ${
              pactViewMode === "realtime"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Realtime PACT
          </Button>
          <Button
            type="button"
            onClick={() => onPactViewModeChange("traditional")}
            variant="ghost"
            size="xs"
            className={`h-6 rounded px-2 transition-colors ${
              pactViewMode === "traditional"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Traditional
          </Button>
        </div>
      )}
    </div>
  );
}

function ContextExplorerTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      onClick={onClick}
      variant="ghost"
      size="xs"
      className={`-mb-px rounded-t-md border border-transparent px-3 py-1.5 text-xs transition-colors ${
        active
          ? "border-border border-b-background bg-background text-foreground"
          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      }`}
    >
      {children}
    </Button>
  );
}
