import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expandUserPath } from "./fileRead";

const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_ITEMS = 1500;
const MAX_DEPTH_CAP = 12;
const MAX_ITEMS_CAP = 5000;
const MAX_CHILDREN = 100;
const GIT_STATUS_CACHE_TTL_MS = 2000;
const GIT_STATUS_CACHE_MAX = 32;

const HIDE_NAMES = new Set([
  ".git",
  ".pytest_cache",
  ".venv",
  "__pycache__",
  "dist",
  "graphify-out",
  "node_modules",
  "target",
]);

interface GitCacheEntry {
  atMs: number;
  sig: string;
  statuses: Map<string, string>;
}

const gitStatusCache = new Map<string, GitCacheEntry>();

function vcsKey(p: string): string {
  const normalized = path.resolve(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function gitIndexSig(cwd: string): string {
  let cur = cwd;
  for (let i = 0; i < 6; i++) {
    const gitEntry = path.join(cur, ".git");
    try {
      const st = fs.statSync(gitEntry);
      if (st.isDirectory()) {
        const idx = fs.statSync(path.join(gitEntry, "index"));
        return `${idx.mtimeMs}:${idx.size}`;
      }
      if (st.isFile()) {
        return `${st.mtimeMs}:${st.size}`;
      }
    } catch {
      // walk up
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return "0:0";
}

function getGitStatusMap(cwd: string): Map<string, string> {
  const now = Date.now();
  const sig = gitIndexSig(cwd);
  const cacheKey = vcsKey(cwd);
  const hit = gitStatusCache.get(cacheKey);
  if (hit && now - hit.atMs < GIT_STATUS_CACHE_TTL_MS && hit.sig === sig) {
    return hit.statuses;
  }
  const statuses = new Map<string, string>();
  try {
    const stdout = execFileSync("git", ["-C", cwd, "status", "--porcelain=v1", "-z"], {
      timeout: process.platform === "win32" ? 1000 : 350,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const parts = stdout.toString("utf8").split("\0").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const raw = parts[i];
      const status = raw.slice(0, 2).trim() || raw.slice(0, 2);
      let rel = raw.length > 3 ? raw.slice(3) : "";
      if (status.startsWith("R") || status.startsWith("C")) {
        i++;
        if (i < parts.length) rel = parts[i];
      }
      if (rel) {
        statuses.set(vcsKey(path.resolve(cwd, rel)), status);
      }
    }
  } catch {
    // non-git folder or git unavailable
  }

  gitStatusCache.set(cacheKey, { atMs: now, sig, statuses });
  if (gitStatusCache.size > GIT_STATUS_CACHE_MAX) {
    const firstKey = gitStatusCache.keys().next().value;
    if (firstKey !== undefined) gitStatusCache.delete(firstKey);
  }
  return statuses;
}

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  is_dir: boolean;
  node_type: "file" | "directory" | "overflow";
  size?: number | null;
  vcs_status?: string;
  truncated?: boolean;
  overflow?: boolean;
  overflow_count?: number;
  synthetic?: boolean;
  error?: string;
  hidden_child_count?: number;
  hidden_child_names?: string[];
  skipped_child_count?: number;
  skipped_child_names?: string[];
  skipped_child_reason?: string;
  children?: WorkspaceTreeNode[];
}

export interface WorkspaceTreeResult {
  root: WorkspaceTreeNode;
  path: string;
}

function overflowNode(count: number): WorkspaceTreeNode {
  return {
    name: `… +${count} more`,
    path: "",
    is_dir: false,
    node_type: "overflow",
    overflow: true,
    overflow_count: count,
    synthetic: true,
  };
}

function buildTreeNode(
  absPath: string,
  name: string,
  isDir: boolean,
  depth: number,
  maxDepth: number,
  budget: { remaining: number },
  vcs: Map<string, string>,
  fileSizeHint?: number | null,
): WorkspaceTreeNode {
  if (budget.remaining <= 0) {
    return {
      name: name || absPath,
      path: absPath,
      is_dir: isDir,
      node_type: isDir ? "directory" : "file",
      truncated: true,
      overflow: true,
      synthetic: true,
    };
  }
  budget.remaining -= 1;

  if (!isDir) {
    let size: number | null = fileSizeHint ?? null;
    if (size === null) {
      try {
        size = fs.statSync(absPath).size;
      } catch {
        size = null;
      }
    }
    const node: WorkspaceTreeNode = {
      name,
      path: absPath,
      is_dir: false,
      node_type: "file",
      size,
    };
    const st = vcs.get(vcsKey(absPath));
    if (st) node.vcs_status = st;
    return node;
  }

  const node: WorkspaceTreeNode = {
    name: name || absPath,
    path: absPath,
    is_dir: true,
    node_type: "directory",
  };
  const st = vcs.get(vcsKey(absPath));
  if (st) node.vcs_status = st;
  if (depth >= maxDepth) {
    node.truncated = true;
    return node;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absPath, { withFileTypes: true });
  } catch {
    node.error = "permission denied";
    return node;
  }

  const hidden: string[] = [];
  const visible: { isDir: boolean; low: string; entry: fs.Dirent }[] = [];
  for (const entry of entries) {
    if (HIDE_NAMES.has(entry.name)) {
      hidden.push(entry.name);
      continue;
    }
    let entryIsDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        entryIsDir = fs.statSync(path.join(absPath, entry.name)).isDirectory();
      } catch {
        entryIsDir = false;
      }
    }
    visible.push({ isDir: entryIsDir, low: entry.name.toLowerCase(), entry });
  }

  if (hidden.length > 0) {
    hidden.sort();
    node.hidden_child_count = hidden.length;
    node.hidden_child_names = hidden.slice(0, 10);
    node.skipped_child_count = hidden.length;
    node.skipped_child_names = hidden.slice(0, 10);
    node.skipped_child_reason = "hidden_name";
  }

  visible.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.low < b.low ? -1 : a.low > b.low ? 1 : 0;
  });

  let overflow = Math.max(0, visible.length - MAX_CHILDREN);
  const sliced = visible.slice(0, MAX_CHILDREN);
  const children: WorkspaceTreeNode[] = [];

  for (let i = 0; i < sliced.length; i++) {
    const item = sliced[i];
    if (budget.remaining <= 0) {
      const omitted = sliced.length - i + overflow;
      children.push(overflowNode(omitted));
      node.truncated = true;
      overflow = 0;
      break;
    }
    const childJoined = path.join(absPath, item.entry.name);
    let childAbs = childJoined;
    if (item.entry.isSymbolicLink()) {
      try {
        childAbs = fs.realpathSync(childJoined);
      } catch {
        childAbs = childJoined;
      }
    }
    if (item.isDir && item.entry.name.startsWith(".")) {
      budget.remaining -= 1;
      const dotDir: WorkspaceTreeNode = {
        name: item.entry.name,
        path: childAbs,
        is_dir: true,
        node_type: "directory",
        truncated: true,
      };
      const dotSt = vcs.get(vcsKey(childAbs));
      if (dotSt) dotDir.vcs_status = dotSt;
      children.push(dotDir);
      continue;
    }
    let sizeHint: number | null = null;
    if (!item.isDir) {
      try {
        sizeHint = fs.statSync(childJoined).size;
      } catch {
        sizeHint = null;
      }
    }
    children.push(
      buildTreeNode(childAbs, item.entry.name, item.isDir, depth + 1, maxDepth, budget, vcs, sizeHint),
    );
  }

  if (overflow > 0) {
    children.push(overflowNode(overflow));
    node.truncated = true;
  }
  node.children = children;
  return node;
}

export function readWorkspaceTree(input: {
  path?: string | null;
  cwd?: string | null;
  defaultCwd?: string;
  max_depth?: number | null;
  max_items?: number | null;
}): WorkspaceTreeResult {
  const base = expandUserPath(input.cwd || input.defaultCwd || process.cwd());
  const raw = input.path ? expandUserPath(input.path) : base;
  const candidate = path.isAbsolute(raw) ? raw : path.resolve(base, raw);
  if (!fs.existsSync(candidate)) {
    throw new Error(`No folder at ${candidate}`);
  }
  const absPath = fs.realpathSync(candidate);
  const st = fs.statSync(absPath);
  const maxDepth = Math.max(0, Math.min(Math.trunc(input.max_depth ?? DEFAULT_MAX_DEPTH), MAX_DEPTH_CAP));
  const maxItems = Math.max(1, Math.min(Math.trunc(input.max_items ?? DEFAULT_MAX_ITEMS), MAX_ITEMS_CAP));
  const vcs = st.isDirectory() ? getGitStatusMap(absPath) : new Map<string, string>();
  const root = buildTreeNode(
    absPath,
    path.basename(absPath) || absPath,
    st.isDirectory(),
    0,
    maxDepth,
    { remaining: maxItems },
    vcs,
    st.isDirectory() ? null : st.size,
  );
  return { root, path: absPath };
}
