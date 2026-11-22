// The ONLY production importer of @replit/codemirror-vim (and so of the
// Lens-patched vim core): one literal dynamic import, compiled away in release
// builds (__LENS_EDITOR_PREVIEW__ is false there), so no vim chunk, import or
// preload is emitted. Nothing else may import the package (boundary test in
// vimSettings.test.ts).
export type VimModule = typeof import("@replit/codemirror-vim");

export function loadVimModule(): Promise<VimModule> {
  return __LENS_EDITOR_PREVIEW__
    ? import("@replit/codemirror-vim")
    : Promise.reject(new Error("Vim is not part of this build"));
}
