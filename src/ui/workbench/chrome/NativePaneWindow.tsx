import { Minus, Square, X } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton } from "@/ui/design/primitives";
import { runNativeWindowCommand } from "@/stores/workbench/windows/nativeDesktop";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  getPaneContribution,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { resolvePane } from "@/ui/workbench/routing/paneResolver";

export function NativePaneWindow() {
  const params = new URLSearchParams(window.location.search);
  const paneId = params.get("pane") || "context_explorer";
  const title = params.get("title") || getPaneContribution(paneId)?.title || "Lens";
  const pane = createNativePane(paneId, title);

  return (
    <div className="lens-app-shell flex h-screen w-screen flex-col bg-background text-foreground">
      <div
        className="flex h-8 shrink-0 select-none items-center border-b border-border bg-card"
        data-tauri-drag-region
      >
        <div
          className="min-w-0 flex-1 truncate px-3 text-xs font-medium text-muted-foreground"
          data-tauri-drag-region
        >
          {title}
        </div>
        <div className="flex shrink-0 items-center">
          <WindowButton command="minimize" title="Minimize">
            <Minus className="size-3.5" />
          </WindowButton>
          <WindowButton command="maximize" title="Maximize">
            <Square className="size-3" />
          </WindowButton>
          <WindowButton command="close" title="Close" danger>
            <X className="size-3.5" />
          </WindowButton>
        </div>
      </div>
      <main className="min-h-0 flex-1 overflow-hidden">{resolvePane(pane)}</main>
    </div>
  );
}

function WindowButton({
  children,
  command,
  danger,
  title,
}: {
  children: ReactNode;
  command: "minimize" | "maximize" | "close";
  danger?: boolean;
  title: string;
}) {
  return (
    <IconButton
      aria-label={title}
      className={`h-8 min-h-8 w-9 min-w-9 rounded-none text-muted-foreground ${
        danger ? "hover:bg-destructive hover:text-destructive-foreground" : ""
      }`}
      onClick={() => void runNativeWindowCommand(command)}
      size="icon-sm"
      title={title}
      variant="ghost"
    >
      {children}
    </IconButton>
  );
}

function createNativePane(paneId: string, title: string): WorkbenchPane {
  const input = createPaneInputForContribution(paneId);
  return {
    active: true,
    chrome: "floating",
    componentId: paneId,
    id: input?.id ?? defaultPaneIdForContribution(paneId),
    kind: input?.kind ?? "tool-detail",
    params: input?.params,
    pinned: input?.pinned,
    slot: input?.slot ?? "right",
    title,
  };
}
