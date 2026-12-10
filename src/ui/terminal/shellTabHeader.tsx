import { useMemo } from "react";
import { Power } from "lucide-react";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import { surfaceUserActionError } from "@/stores/userActions";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { isMainShellBinding, localSessionShellKey } from "./localShell";
import { endShellTab } from "./shellTabs";

export const END_SHELL_LABEL = "End shell";

/**
 * A Shell tab's row and tab menu (T-910 story 3). Closing the tab only closes the view:
 * the Shell keeps running and its session (or the header) reopens it. "End shell" is the
 * explicit way to stop it. It sits in the row's ⋯ and on the tab's right-click menu.
 */
export function useShellTabHeader(pane: WorkbenchPane): void {
  const layout = useLayoutPortOptional();
  const binding = pane.terminalBinding;
  const surfaceId = pane.surfaceId ?? pane.id;
  const isShellTab = Boolean(localSessionShellKey(binding) || isMainShellBinding(binding));
  const canEnd = typeof window !== "undefined" && typeof window.lensElectron?.terminalClose === "function";
  const decl = useMemo<SurfaceHeaderDeclaration | null>(() => {
    if (!layout || !isShellTab || !canEnd) return null;
    return {
      items: [{
        id: "end-shell",
        label: END_SHELL_LABEL,
        kind: "tool",
        display: "text",
        icon: <Power aria-hidden="true" />,
        fold: "always",
        tabMenu: true,
        onSelect: () => {
          void endShellTab(layout, surfaceId).catch((error) => surfaceUserActionError(error, {
            area: "shell", action: "end", message: "Could not end the Shell.",
          }));
        },
      }],
    };
  }, [canEnd, isShellTab, layout, surfaceId]);
  useSurfaceHeader(decl);
}
