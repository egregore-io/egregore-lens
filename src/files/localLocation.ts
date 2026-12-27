import { readlink, realpath } from "node:fs/promises";
import { dirname, join, parse, sep } from "node:path";
import { absolutePath } from "./location";

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** Node Files host's realpath for discussion lookups only. A dangling link
 * still names its target. Never use the result to authorize a file read. */
export async function localFileLocation(path: string): Promise<string> {
  absolutePath(path);
  try {
    return await realpath(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }

  // Only ENOENT requires a component walk. Resolve each relative link from
  // its physical parent, including any links before a ".." in the target.
  let links = 0;
  async function follow(value: string, parent: string): Promise<string> {
    const { root } = parse(value);
    let current = root ? await realpath(root) : parent;
    const parts = value.slice(root.length).split(sep === "/" ? "/" : /[\\/]/);
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        current = dirname(current);
        continue;
      }
      const candidate = join(current, part);
      try {
        current = await realpath(candidate);
        continue;
      } catch (error) {
        if (!missing(error)) throw error;
      }
      let target: string;
      try {
        target = await readlink(candidate);
      } catch (error) {
        if (!missing(error)) throw error;
        current = candidate;
        continue;
      }
      if (++links > 40) throw new Error("Too many symbolic links in discussion location");
      current = await follow(target, current);
    }
    return current;
  }
  return absolutePath(await follow(path, ""));
}
