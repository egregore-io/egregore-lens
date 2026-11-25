// Which local paths a file chip may touch at all (Lens reviewer, P1
// security, 2026-11-25). A message can name any path; a chip probes
// existence when drawn and its peek reads lines on hover, so a path is read
// ONLY when it is plainly inside a folder the user gave Lens: a project's
// registered or linked folder (its repo, workspace and folder resources).
// Never the whole home folder, never a dot file or dot folder below such a
// folder (.env, .git, .ssh, .aws, .npmrc), never a `..` step, never a system
// folder. Anything else is an unavailable chip with no filesystem call.
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { getLensRuntime } from "@/runtime/LensRuntimeProvider";

const SYSTEM = ["/etc", "/proc", "/sys", "/dev", "/root", "/boot", "/run", "/var", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/opt", "/srv", "/snap"];
const FOLDER_KINDS = new Set(["repo", "workspace", "folder"]);

/** A path's own shape, before any root: absolute, plain, no `.` or `..` step, no system folder. */
export function plainLocalPath(path: string): boolean {
  if (!path.startsWith("/") || path.length > 4096 || /[\0\r\n\\]/.test(path)) return false;
  const segments = path.split("/").slice(1);
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return !SYSTEM.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function normalRoot(path: unknown): string | null {
  if (typeof path !== "string") return null;
  const root = path.trim().replace(/\/+$/, "");
  return root && plainLocalPath(root) ? root : null;
}

/**
 * Whether `path` is one of `roots` or inside one (by whole path segments),
 * with no dot file or dot folder below that root. A folder the user linked
 * may itself live under a dot folder (agents' worktrees under
 * ~/.local/state); nothing hidden inside it (.env, .git, .ssh) is read.
 */
export function insideRoots(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    if (path === root) return true;
    if (!path.startsWith(`${root}/`)) return false;
    return !path.slice(root.length + 1).split("/").some((segment) => segment.startsWith("."));
  });
}

/** The guard both file loaders use: a plain path inside a known project folder. */
export function readableLocalPath(path: string, roots: readonly string[]): boolean {
  return plainLocalPath(path) && insideRoots(path, roots);
}

// The project folders, read once from the project list and each project's
// resources (existing verbs), again when projects change.
let roots: Promise<readonly string[]> | null = null;
let listening = false;

async function readRoots(): Promise<readonly string[]> {
  let runtime;
  try {
    runtime = getLensRuntime();
  } catch {
    return [];
  }
  const projects = runtime.projects;
  if (!projects?.list || !projects.get) return [];
  try {
    const list = await projects.list();
    const details = await Promise.all(
      (list?.projects ?? []).map((project) => projects.get(project.id).catch(() => null)),
    );
    const found = new Set<string>();
    for (const detail of details) {
      for (const resource of detail?.resources ?? []) {
        const kind = String(resource.kind || "").toLowerCase();
        const role = String(resource.role || "").toLowerCase();
        if (!FOLDER_KINDS.has(kind) || role === "internal" || role === "session_internal") continue;
        const root = normalRoot(resource.path);
        if (root) found.add(root);
      }
    }
    return [...found];
  } catch {
    return [];
  }
}

/** The project folders a file chip may read under (cached; refreshed when projects change). */
export function projectFileRoots(): Promise<readonly string[]> {
  if (!listening && typeof window !== "undefined") {
    listening = true;
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, () => {
      roots = null;
    });
  }
  roots ??= readRoots();
  return roots;
}

/** Tests only. */
export function resetProjectFileRootsForTests(): void {
  roots = null;
}
