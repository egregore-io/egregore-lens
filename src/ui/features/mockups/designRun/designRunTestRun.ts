// T-1561 test helper: the V2 sample run shape (A1 B1 C1 C2 C3), trimmed to three screens.
import type { DesignRunManifest } from "./designRunModel";

const boards = (screens: [string, string][]) =>
  screens.flatMap(([screen, state]) =>
    ["desktop", "phone"].map((viewport) => ({ screen, state, viewport, entry: `revisions/x/${screen}-${state}.html` })));
const all = boards([["home", "default"], ["agents", "default"], ["manager", "default"], ["manager", "empty"]]);

export const sampleRun: DesignRunManifest = {
  schema: "lens.design-run",
  version: 1,
  generation: 2,
  id: "nexus-run",
  title: "Nexus redesign",
  ticket: "T-1514",
  screens: [
    { id: "home", label: "Home", icon: "Home", states: [{ id: "default", label: "Filled" }] },
    { id: "agents", label: "Agents", icon: "Users", states: [{ id: "default", label: "Filled" }] },
    { id: "manager", label: "Accounts", icon: "Wallet", states: [{ id: "default", label: "Filled" }, { id: "empty", label: "Empty" }] },
  ],
  viewports: [
    { id: "desktop", kind: "desktop", width: 1360, height: 850 },
    { id: "phone", kind: "phone", width: 390, height: 844 },
  ],
  directions: [
    { id: "horizon", letter: "A", name: "Horizon" },
    { id: "obsidian", letter: "B", name: "Obsidian" },
    { id: "signals", letter: "C", name: "Signals" },
  ],
  revisions: [
    { id: "a1", label: "A1", direction: "horizon", title: "Landscape", parent: null, files: {}, boards: all },
    { id: "b1", label: "B1", direction: "obsidian", title: "Dark theme", parent: null, files: {}, boards: all },
    { id: "c1", label: "C1", direction: "signals", title: "Typography", parent: null, files: {}, boards: all },
    { id: "c2", label: "C2", direction: "signals", title: "Agent cards", parent: "c1", files: {}, boards: all },
    { id: "c3", label: "C3", direction: "signals", title: "Activity", parent: "c2", files: {}, boards: all.filter((b) => b.screen !== "home") },
  ],
  order: ["a1", "b1", "c1", "c2", "c3"],
  default: { revision: "c3", screen: "agents", state: "default", viewport: "desktop" },
};


// T-1743 test helper: what the backend derives from a plain folder (lens/domains/design_runs/folder.py)
// holding peek-v1.html, peek-v2.html and peek-v2-edit-1.html. Each board is the folder's own file.
const page = (entry: string) =>
  ["desktop", "phone"].map((viewport) => ({ screen: "page", state: "default", viewport, entry }));
export const folderRoot = "/work/peek-mockups";
export const folderRun: DesignRunManifest = {
  schema: "lens.design-run",
  version: 1,
  generation: 123456,
  id: "folder-0123456789abcdef",
  title: "peek-mockups",
  ticket: null,
  screens: [{ id: "page", label: "Page", icon: "LayoutTemplate", states: [{ id: "default", label: "Default" }] }],
  viewports: [
    { id: "desktop", kind: "desktop", width: 1360, height: 850 },
    { id: "phone", kind: "phone", width: 390, height: 844 },
  ],
  directions: [{ id: "dir-peek", letter: "A", name: "Shared peeks" }],
  revisions: [
    { id: "peek-v1", label: "A1", direction: "dir-peek", title: "peek-v1", parent: null, files: { "peek-v1.html": "sha256:1" }, boards: page("peek-v1.html") },
    { id: "peek-v2", label: "A2", direction: "dir-peek", title: "peek-v2", parent: "peek-v1", files: { "peek-v2.html": "sha256:2" }, boards: page("peek-v2.html") },
    { id: "peek-v2-edit-1", label: "A3", direction: "dir-peek", title: "peek-v2-edit-1", parent: "peek-v2", files: { "peek-v2-edit-1.html": "sha256:3" }, boards: page("peek-v2-edit-1.html") },
  ],
  order: ["peek-v1", "peek-v2", "peek-v2-edit-1"],
  default: { revision: "peek-v2-edit-1", screen: "page", state: "default", viewport: "desktop" },
};
