import type { ExperimentalSettings } from "@/stores/workbench/appChrome/experimentalSettings";

// Whether this build may offer editor preview features (vim). False in release
// builds, where stored preferences are ignored.
export const PREVIEW_BUILD: boolean = __LENS_EDITOR_PREVIEW__;

// Vim runs only in a preview build with both preferences on (both off by
// default). A release build ignores even stored true values.
/** The editor preview is in effect: a preview build with the preview switch on. */
export function effectivePreview(
  settings: Pick<ExperimentalSettings, "editorPreview">,
  previewBuild: boolean = PREVIEW_BUILD,
): boolean {
  return previewBuild && settings.editorPreview;
}

export function effectiveVim(
  settings: Pick<ExperimentalSettings, "editorPreview" | "editorVim">,
  previewBuild: boolean = PREVIEW_BUILD,
): boolean {
  return previewBuild && settings.editorPreview && settings.editorVim;
}
