import { deliberateMainTabActive, openAsTabInMain } from "@/stores/workbench/layout/deliberateMainTab";
import { getLensRuntime, lensRuntimeVisit } from "@/runtime";
import { mockupEntryPath } from "@/ui/features/mockups/mockupPaths";
import { openMockupInPane } from "./openMockup";

let visit = 0;

/** Chat, references and tree rows share one decision before activating either pane.
 * Standard names are synchronous. For other HTML, ask the workspace for marker
 * metadata only. Never read owner contents or open Files speculatively. */
export function routeFileOpen(path: string, files: () => boolean | void, sourceAgent?: string | null): boolean {
  const current = ++visit;
  const open = (entry: string) => sourceAgent
    ? openMockupInPane(entry, { sourceAgent })
    : openMockupInPane(entry);
  const entry = mockupEntryPath(path);
  if (entry) return open(entry);
  if (!/\.html?$/i.test(path)) return files() !== false;

  let runtime;
  try {
    runtime = getLensRuntime();
  } catch {
    return files() !== false;
  }
  // The original synchronous tab scope ends while the owner lookup is pending.
  const asTab = deliberateMainTabActive();
  const installed = lensRuntimeVisit();
  const workspace = runtime.workspace;
  const active = () => current === visit && installed === lensRuntimeVisit();
  async function probe() {
    for (let i = path.length - 1; i > 0 && active(); --i) {
      if (path[i] !== "/" && path[i] !== "\\") continue;
      const marker = path.slice(0, i + 1) + ".mockup-owner";
      const result = await workspace.readTree(marker, { maxDepth: 0, maxItems: 1 }).catch(() => null);
      if (!active()) return;
      if (result?.root && !result.root.is_dir && result.root.name === ".mockup-owner") {
        if (asTab) openAsTabInMain(() => open(path));
        else open(path);
        return;
      }
    }
    if (active()) files();
  }
  void probe();
  return true;
}
