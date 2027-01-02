import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promoteManifest } from "../../plugin/loadManifests";
import { selectReviewedUI, verifyReviewedUI } from "./reviewedPackage";

type Selection = { version: string; enabled: boolean; pending?: string; previous?: string };
type Options = {
  dataHome: string;
  lens: string;
  catalog: { id: string };
  download(archive: string, size: number, url?: string): Promise<Uint8Array>;
  busy(): boolean;
  changed(): void;
};

async function directory(path: string) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new Error("Invalid plugin folder");
}

/** One host-owned instance per shipped catalog entry. Saves live outside this tree. */
export function installedUI(options: Options) {
  const { dataHome, catalog, lens } = options;
  const { id } = catalog;
  const pin = (version: string) => selectReviewedUI(catalog, id, version, lens);
  const root = join(dataHome, "installed-ui");
  const home = join(root, id);
  const active = join(home, "active.json");

  async function selection(): Promise<Selection | null> {
    try {
      const state = JSON.parse(await readFile(active, "utf8"));
      if (typeof state.enabled !== "boolean" || typeof state.version !== "string")
        throw new Error("Invalid installed plugin selection");
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async function publish(state: Selection) {
    const temp = join(home, randomUUID());
    await writeFile(temp, JSON.stringify(state), { flag: "wx" });
    await rename(temp, active);
    options.changed();
  }

  async function load() {
    const state = await selection();
    if (!state?.enabled) return null;
    const folder = join(home, pin(state.version).version);
    const [json, entry, logo] = await Promise.all([
      readFile(join(folder, "lens-plugin.json"), "utf8"),
      readFile(join(folder, "ui/index.mjs"), "utf8"),
      readFile(join(folder, "assets/logo.svg"), "base64"),
    ]);
    const item = promoteManifest(id, JSON.parse(json));
    if (!item.manifest || item.manifest.version !== state.version)
      throw new Error(item.error ?? "Wrong installed plugin version");
    return { item, entry, logo: "data:image/svg+xml;base64," + logo };
  }

  async function install(version: string) {
    const release = pin(version);
    const { files } = await verifyReviewedUI(release, await options.download(release.archive, release.size, release.url));
    await directory(root);
    await directory(home);
    const temp = await mkdtemp(join(home, ".install-"));
    try {
      for (const [name, bytes] of files) {
        const target = join(temp, name);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: "wx" });
      }
      const folder = join(home, version);
      const old = await selection();
      if (old?.version === version) throw new Error("Already installed");
      await rm(folder, { recursive: true, force: true });
      await rename(temp, folder);
      if (old?.enabled && options.busy()) {
        await publish({ ...old, pending: version });
      } else {
        await publish({ version, enabled: old?.enabled ?? true, previous: old?.version });
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  async function restart() {
    const state = await selection();
    if (state?.pending) {
      pin(state.pending);
      await publish({ version: state.pending, enabled: state.enabled, previous: state.version });
    }
  }

  async function failed(version: string) {
    const state = await selection();
    if (!state?.enabled || state.version !== version) return;
    if (state.previous) await publish({ version: state.previous, enabled: true });
    else await publish({ version, enabled: false });
  }

  async function setEnabled(enabled: boolean) {
    const state = await selection();
    if (!state || state.enabled === enabled) return;
    if (!enabled && options.busy()) throw new Error("Finish or save your work first");
    if (enabled) pin(state.version);
    await publish({ ...state, enabled });
  }

  async function remove() {
    if (options.busy()) throw new Error("Finish or save your work first");
    if (!await selection()) return;
    await directory(root);
    await rm(home, { recursive: true, force: true });
    options.changed();
  }

  return { selection, install, restart, load, failed, setEnabled, remove };
}
