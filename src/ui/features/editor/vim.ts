// The ONLY production importer of @replit/codemirror-vim (and so of the
// Lens-patched vim core): one literal dynamic import, emitted as a lazy chunk
// and verified by vimCoreGuard in every build. Nothing else may import the
// package (boundary test in vimSettings.test.ts).
export type VimModule = typeof import("@replit/codemirror-vim");

export function loadVimModule(): Promise<VimModule> {
  return import("@replit/codemirror-vim");
}
