import type { ReactNode } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { Button } from "@/ui/design/primitives";
import { paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";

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
    <div className="lens-explorer-tab-bar" {...paneTabStripShortcuts()}>
      <div className="lens-explorer-tab-group">
        {CONTEXT_EXPLORER_TABS.filter((tab) => egregoreChatEnabled || tab.id !== "bus").map((tab) => (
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
        className="lens-explorer-expand-btn"
        data-active={expandAllTrees ? "true" : "false"}
      >
        {expandAllTrees ? "Compact" : "Expand all"}
      </Button>
      {activeTab === "context" && (
        <div className="lens-explorer-pact-mode-switcher">
          <Button
            type="button"
            onClick={() => onPactViewModeChange("realtime")}
            variant="ghost"
            size="xs"
            className="lens-explorer-pact-mode-btn"
            data-active={pactViewMode === "realtime" ? "true" : "false"}
          >
            Realtime PACT
          </Button>
          <Button
            type="button"
            onClick={() => onPactViewModeChange("traditional")}
            variant="ghost"
            size="xs"
            className="lens-explorer-pact-mode-btn"
            data-active={pactViewMode === "traditional" ? "true" : "false"}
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
      className="lens-explorer-tab-btn"
      data-active={active ? "true" : "false"}
    >
      {children}
    </Button>
  );
}
