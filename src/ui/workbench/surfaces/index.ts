export type { SurfaceContribution, SurfaceRenderInput } from "./types";
export {
  getSurfaceContribution,
  hasSurfaceContribution,
  listSurfaceContributions,
  registerSurface,
  unregisterSurface,
} from "./surfaceRegistry";
export { resolveSurface } from "./SurfaceResolver";
export { registerDefaultSurfaces } from "./defaultSurfaces";
