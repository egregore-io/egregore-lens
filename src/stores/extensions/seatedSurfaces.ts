import { useSyncExternalStore, type ComponentType } from "react";
import type { Params } from "@/plugin/context";
import type { SurfaceSeat } from "@/plugin/manifest";
import { subscribeRegisteredExtensions } from "./extensionHost";

/** What a surface in a seat gets from the page it sits in. */
export type SeatedSurfaceProps = { params: Params };

export type SeatedSurface = Readonly<{
  pluginId: string;
  surfaceId: string;
  label: string;
  showsNotes: readonly string[];
  Render: ComponentType<SeatedSurfaceProps>;
}>;

const EMPTY_SEATED: readonly SeatedSurface[] = Object.freeze([]);
type SeatedSurfaceReader = (seat: SurfaceSeat) => readonly SeatedSurface[];

let activeReader: SeatedSurfaceReader | null = null;

/** Bound by the manifest plugin host on boot; callers read seats without importing the plugin host. */
export function registerSeatedSurfaceReader(reader: SeatedSurfaceReader): void {
  activeReader = reader;
}

export function readSeatedSurfaces(seat: SurfaceSeat): readonly SeatedSurface[] {
  return activeReader ? activeReader(seat) : EMPTY_SEATED;
}

export function useSeatedSurfaces(seat: SurfaceSeat): readonly SeatedSurface[] {
  const read = () => readSeatedSurfaces(seat);
  return useSyncExternalStore(subscribeRegisteredExtensions, read, read);
}
