import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const REPO = process.cwd();

// A minimal installed tree copied from the real npm install: the lock, the
// approved tarball, npm's hidden lockfile, the adapter, the core, state and view.
export function fixtureTree(): string {
  const root = mkdtempSync(path.join(tmpdir(), "lens-vim-core-tree-"));
  const copy = (relative: string) => {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(path.join(REPO, relative), target, { recursive: true, dereference: true });
  };
  copy("package-lock.json");
  copy("vendor/codemirror-vim-core/replit-codemirror-vim-core-0.1.0-lens.tgz");
  copy("node_modules/.package-lock.json");
  copy("node_modules/@replit/codemirror-vim/package.json");
  copy("node_modules/@replit/codemirror-vim-core/package.json");
  copy("node_modules/@replit/codemirror-vim-core/vim.js");
  copy("node_modules/@codemirror/state/package.json");
  copy("node_modules/@codemirror/view/package.json");
  return root;
}
