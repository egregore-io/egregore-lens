import type { ExperimentalSettings } from "@/stores/workbench/appChrome/experimentalSettings";

// Whether this build may offer editor preview features still in preview.
export const PREVIEW_BUILD: boolean = __LENS_EDITOR_PREVIEW__;

/** The editor preview is in effect: a preview build with the preview switch on. */
export function effectivePreview(
  settings: Pick<ExperimentalSettings, "editorPreview">,
  previewBuild: boolean = PREVIEW_BUILD,
): boolean {
  return previewBuild && settings.editorPreview;
}

// Vim is a graduated, opt-in editor preference available in all builds
// (lazy-loaded on demand and guarded by vimCoreGuard).
export function effectiveVim(
  settings: Pick<ExperimentalSettings, "editorVim"> & Partial<ExperimentalSettings>,
): boolean {
  return Boolean(settings.editorVim);
}
