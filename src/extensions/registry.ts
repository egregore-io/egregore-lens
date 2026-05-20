import type { ComponentType } from "react";
import { ClipboardList } from "lucide-react";
import { ActionBoardSurface } from "./action-board/ActionBoardSurface";

export interface ExtensionSurfaceContribution {
  id: string;
  label: string;
  description: string;
  mount: "extensions";
  Render: ComponentType;
}

export interface BundledExtension {
  id: string;
  name: string;
  description: string;
  status: "installed" | "planned";
  Icon: ComponentType<{ className?: string }>;
  surfaces: ExtensionSurfaceContribution[];
  sources?: Array<{
    id: string;
    label: string;
    status: "manual-link" | "planned-sync";
  }>;
}

const bundledExtensions: BundledExtension[] = [
  {
    id: "lens.action-board",
    name: "Action Board",
    description:
      "A local persisted board for human, agent, workflow, and Linear-linked action items.",
    status: "installed",
    Icon: ClipboardList,
    surfaces: [
      {
        id: "action-board",
        label: "Action Board",
        description:
          "List, Kanban, Calendar, and Projects views over persisted action items.",
        mount: "extensions",
        Render: ActionBoardSurface,
      },
    ],
    sources: [
      { id: "linear", label: "Linear", status: "manual-link" },
      { id: "ticktick", label: "TickTick", status: "planned-sync" },
    ],
  },
];

export function listBundledExtensions(): BundledExtension[] {
  return bundledExtensions;
}

export function listExtensionSurfaces(): Array<{
  extension: BundledExtension;
  surface: ExtensionSurfaceContribution;
}> {
  return bundledExtensions.flatMap((extension) =>
    extension.surfaces.map((surface) => ({ extension, surface })),
  );
}

export function getExtensionSurface(
  extensionId: string,
  surfaceId: string,
): { extension: BundledExtension; surface: ExtensionSurfaceContribution } | null {
  const extension = bundledExtensions.find((item) => item.id === extensionId);
  const surface = extension?.surfaces.find((item) => item.id === surfaceId);
  return extension && surface ? { extension, surface } : null;
}
