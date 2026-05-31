import type { ComponentType, SVGProps } from "react";
import type { SlotKind } from "@/workbench/protocol";

export type SurfaceIcon = ComponentType<SVGProps<SVGSVGElement>>;

// A surface is anything mountable in a workbench pane:
//   - "primary" surfaces: chat, projects rail (Lens-shell concerns)
//   - "scaffold" surfaces: UI counterparts to egregore scaffolds
//     (file_manager, internal_notes, shell, task_list)
//
// Surface ids are flat — there is no namespace separating primaries from
// scaffolds. Scaffold surface ids match egregore's scaffold registry keys
// exactly (e.g. "file_manager"), so layout authors only think in one space.

export type SurfaceKind = "primary" | "scaffold";

export interface SurfaceRenderProps {
  surfaceId: string;
  slot: SlotKind;
  active?: boolean;
}

export interface SurfaceDef {
  id: string;
  kind: SurfaceKind;
  title: string;
  // Tab-strip glyph. Lucide-style — receives a className with a size class.
  Icon?: SurfaceIcon;
  // Dual-use scaffolds (file_manager, shell) get the oversee/detached toggle.
  dualUse?: boolean;
  Render: ComponentType<SurfaceRenderProps>;
}

const registry = new Map<string, SurfaceDef>();

export function registerSurface(def: SurfaceDef): void {
  registry.set(def.id, def);
}

export function getSurface(id: string): SurfaceDef | undefined {
  return registry.get(id);
}

export function listSurfaces(): SurfaceDef[] {
  return Array.from(registry.values());
}
