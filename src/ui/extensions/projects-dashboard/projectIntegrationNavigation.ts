import type { ProjectIntegrationOpenTarget } from "@/ports";

/** Longest pane title a provider can set, in code points. */
export const PROJECT_INTEGRATION_TITLE_MAX = 120;
// Unicode category Cc: U+0000-U+001F and U+007F-U+009F.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * A provider-supplied pane title as plain, bounded text: control characters
 * become spaces, whitespace collapses, and it is capped. Nothing usable
 * (absent, not a string, blank) means no title, so the surface keeps its own
 * label exactly as before.
 */
export function projectIntegrationTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  const chars = Array.from(clean);
  return chars.length > PROJECT_INTEGRATION_TITLE_MAX
    ? chars.slice(0, PROJECT_INTEGRATION_TITLE_MAX).join("").trimEnd()
    : clean;
}

/**
 * The canonical navigation request for a project integration's `open`
 * result. Both open consumers (the dashboard panel and the Fleet) use it.
 * The title is display only: canonical navigation keeps it out of the view
 * identity (viewRefKey), so it never affects dedupe or the opened target.
 */
export function projectIntegrationViewRef(target: ProjectIntegrationOpenTarget) {
  const title = projectIntegrationTitle(target.title);
  return {
    kind: "extension-surface" as const,
    extensionId: target.extensionId,
    extensionSurfaceId: target.surfaceId,
    params: target.params,
    ...(title ? { title } : {}),
  };
}
