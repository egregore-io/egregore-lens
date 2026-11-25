// Imports the real adapter lazily, as src/ui/features/editor/vim.ts does.
export const loadVim = () => import("@replit/codemirror-vim");
