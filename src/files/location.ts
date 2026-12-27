const drive = /^[A-Za-z]:[\\/]/;
const share = /^(?:\\\\|\/\/)/;

export function windowsPath(path: string): boolean {
  return drive.test(path) || share.test(path);
}

/** Validate the host's absolute location without rewriting its display spelling. */
export function absolutePath(value: unknown, label = "file path"): string {
  if (typeof value !== "string" || !value) throw new Error(label + " cannot be empty");
  if (/[\p{Cc}\p{Cs}]/u.test(value)) throw new Error(label + " contains invalid characters");
  if (Array.from(value).length > 4096) throw new Error(label + " exceeds 4096 characters");
  const windows = windowsPath(value);
  if (!windows && !value.startsWith("/")) throw new Error(label + " must be absolute");
  const unc = share.test(value);
  const tail = value.slice(unc ? 2 : windows ? 3 : 1);
  const parts = tail ? tail.split(windows ? /[\\/]/ : "/") : [];
  if ((unc && parts.length < 2) || parts.some(part => !part || part === "." || part === ".."
      || (windows && /[<>:"|?*]|[. ]$/.test(part)))) {
    throw new Error(label + " must be normalised");
  }
  return value;
}

/** For comparing current locations only. A file's identity comes from Files. */
export function locationKey(input: unknown): string {
  const path = absolutePath(input);
  return windowsPath(path) ? path.replace(/\\/g, "/").toLowerCase() : path;
}

/** Resolve a discussion location through the host, even after its file was deleted.
 * This supplies a lookup path only. File reads still require a live, authorized target. */
export async function resolveFileLocation(path: string, realpath: (path: string) => Promise<string>): Promise<string> {
  let parent = absolutePath(path);
  const windows = windowsPath(path);
  const root = drive.test(path) ? 3 : share.test(path)
    ? path.slice(2).split(/[\\/]/, 2).join("/").length + 2 : 1;
  while (true) {
    let resolved: string;
    try {
      resolved = absolutePath(await realpath(parent));
    } catch (error) {
      if (parent.length <= root || (error as { code?: unknown } | null)?.code !== "ENOENT") throw error;
      const separator = Math.max(parent.lastIndexOf("/"), windows ? parent.lastIndexOf("\\") : -1);
      parent = parent.slice(0, Math.max(root, separator));
      continue;
    }
    if (parent === path) return resolved;
    const suffix = path.slice(parent.length).replace(windows ? /^[\\/]/ : /^\//, "");
    const separator = windows && resolved.includes("\\") ? "\\" : "/";
    return absolutePath(resolved + (resolved.endsWith(separator) ? "" : separator) + suffix);
  }
}
