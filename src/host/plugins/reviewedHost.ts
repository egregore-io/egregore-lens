import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import wander from "./catalog/lens.wander.json";
import { installedUI } from "./installedUI";
import { selectReviewedUI } from "./reviewedPackage";

export function reviewedHost(dataHome: string, lens: string, folder: string, changed: (id: string) => void) {
  const catalog = [wander];
  async function list() {
    return Promise.all(catalog.map(async item => {
      const available = await Promise.all(item.versions.map(async release => {
        try {
          const pin = selectReviewedUI(item, item.id, release.version, lens);
          if (!pin.url) {
            const file = await stat(join(folder, pin.archive));
            if (!file.isFile() || file.size !== pin.size) return null;
          }
          return { version: release.version, size: pin.size };
        } catch {
          return null;
        }
      }));
      const versions = available.filter(v => v !== null)
        .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
      return { id: item.id, name: item.name, versions };
    }));
  }
  const services = new Map(catalog.map(item => {
    const occupied = new Set<number>();
    const store = installedUI({
      dataHome, lens, catalog: item,
      download: (archive, size, url) => url ? download(url, size) : readFile(join(folder, archive)),
      busy: () => occupied.size > 0,
      changed: () => changed(item.id),
    });
    let sequence: Promise<void> | undefined;
    async function request(sender: number, action: string, arg: unknown) {
      if (action === "activity") {
        if (arg === true) occupied.add(sender);
        else if (arg === false) occupied.delete(sender);
        return;
      }
      sequence ??= store.restart();
      const result = sequence.then(async () => {
        switch (action) {
          case "status": return store.selection();
          case "load": return store.load();
          case "install":
            if (typeof arg === "string") return store.install(arg);
            break;
          case "failed":
            if (typeof arg === "string") return store.failed(arg);
            break;
          case "enable": return store.setEnabled(true);
          case "disable": return store.setEnabled(false);
          case "remove": return store.remove();
        }
        throw new Error("Unknown plugin action");
      });
      sequence = result.then(() => {}, () => {});
      return result;
    }
    return [item.id, { request, occupied }];
  }));
  return {
    closed(sender: number) {
      for (const service of services.values()) service.occupied.delete(sender);
    },
    request(sender: number, action: string, id: string, arg: unknown) {
      if (action === "list") return list();
      const service = services.get(id);
      if (!service) throw new Error("Select a plugin from the Lens list");
      return service.request(sender, action, arg);
    },
  };
}

// The release URL comes only from the shipped list. GitHub redirects assets to its CDN.
async function download(url: string, size: number) {
  const signal = AbortSignal.timeout(60_000);
  const options = { redirect: "manual", credentials: "omit", signal } as const;
  let response = await fetch(url, options);
  if (response.status === 302) {
    await response.body?.cancel();
    const target = new URL(response.headers.get("location") ?? "", url);
    if (target.origin !== "https://release-assets.githubusercontent.com")
      throw new Error("Unexpected plugin download location");
    response = await fetch(target, options);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Plugin download failed (HTTP " + response.status + ")");
  }
  const bytes = new Uint8Array(size);
  const reader = response.body.getReader();
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.length > size - offset) {
      await reader.cancel();
      throw new Error("Plugin package exceeds its reviewed size");
    }
    bytes.set(value, offset);
    offset += value.length;
  }
  if (offset !== size) throw new Error("Plugin download incomplete");
  return bytes;
}
