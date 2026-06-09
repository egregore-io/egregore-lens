import { ExplorerSurface } from "@/ui/features/explorer/ExplorerSurface";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";

export function FileManagerSurface(props: PaneContributionRenderProps) {
  return <ExplorerSurface {...props} />;
}
