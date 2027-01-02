import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { gunzipSync, gzipSync } from "node:zlib";
import { installedUI } from "./installedUI";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reviewedHost } from "./reviewedHost";
import { selectReviewedUI, verifyReviewedUI } from "./reviewedPackage";

const version = {
  version: "0.1.0", variant: "universal", format: 1, mode: "reviewed-ui",
  entry: "ui/index.mjs", archive: "demo.editor-0.1.0.tgz", size: 256,
  sha256: "a".repeat(64), minimumLens: "0.1.21", beforeLens: "0.2.0",
  kernel: ">=1 <2", rights: [],
};
const list = { id: "demo.editor", name: "Editor", versions: [version] };

it("checks the release, compatibility and rights before loading any bytes", async () => {
  const select = (lens: string, versions = list.versions) =>
    selectReviewedUI({ ...list, versions }, list.id, version.version, lens);
  for (const v of ["0.1.9", "0.2.0"]) expect(() => select(v)).toThrow("Incompatible Lens");
  expect(() => select("0.1.21", [version, version])).toThrow("unique");
  expect(() => select("0.1.21", [{...version, mode:"backend"}])).toThrow("Unsupported");
  expect(() => selectReviewedUI({...list, versions:[{...version, rights:["storage"]}]},
    list.id, version.version, "0.1.21")).toThrow("rights");
  const pin = select("0.1.21");
  await expect(verifyReviewedUI(pin, new Uint8Array(pin.size))).rejects.toThrow("checksum");
});

// Supply a reviewed package from a separate build. Never commit an executable archive.
const folder = process.env.LENS_TEST_PLUGIN_CATALOG;
it.runIf(folder)("reads the independently packaged Wander entry and rejects a changed byte", async () => {
  const catalog = JSON.parse(readFileSync(join(folder!, "lens.wander.json"), "utf8"));
  const pin = selectReviewedUI(catalog, "lens.wander", "0.1.0", "0.1.21");
  const archive = readFileSync(join(folder!, pin.archive));
  const result = await verifyReviewedUI(pin, archive);
  expect(result.manifest.id).toBe("lens.wander");
  expect(result.manifest.contributes.panePicker?.[0].title).toBe("Wander");
  archive[archive.length-1] ^= 1;
  await expect(verifyReviewedUI(pin, archive)).rejects.toThrow("checksum");
});

it.runIf(folder)("defers an occupied update, switches offline, rolls back and keeps user files", async () => {
  const catalog = JSON.parse(readFileSync(join(folder!, "lens.wander.json"), "utf8"));
  const original = catalog.versions[0];
  const bytes = readFileSync(join(folder!, original.archive));
  // Repackage the same UI with a new manifest version for the offline update.
  const tar = gunzipSync(bytes);
  const start = tar.indexOf("lens-plugin.json");
  const versionOffset = tar.indexOf("0.1.0", start + 512);
  expect(versionOffset).toBeGreaterThan(start);
  tar.write("0.1.1", versionOffset);
  const update = gzipSync(tar);
  catalog.versions.push({ ...original, version: "0.1.1", archive: "lens.wander-0.1.1.tgz",
    size: update.length, sha256: createHash("sha256").update(update).digest("hex") });
  const dataHome = mkdtempSync(join(tmpdir(), "plugin-profile-"));
  const save = join(dataHome, "study");
  let busy = false;
  let online = true;
  const open = () => installedUI({
    catalog, dataHome, lens: "0.1.21", busy: () => busy, changed() {},
    async download(name) {
      if (!online) throw new Error("Offline");
      return name === original.archive ? bytes : update;
    },
  });
  try {
    const host = open();
    await host.install("0.1.0");
    writeFileSync(save, "model");
    busy = true;
    await host.install("0.1.1");
    await expect(host.remove()).rejects.toThrow("save");
    expect((await host.load())?.item.manifest?.version).toBe("0.1.0");
    busy = false;
    online = false;
    const next = open();
    await next.restart();
    expect((await next.load())?.item.manifest?.version).toBe("0.1.1");
    await next.failed("0.1.1");
    expect((await next.load())?.item.manifest?.version).toBe("0.1.0");
    await next.setEnabled(false);
    expect(await next.load()).toBeNull();
    await next.setEnabled(true);
    expect((await next.load())?.item.pluginId).toBe("lens.wander");
    await next.remove();
    expect(await next.selection()).toBeNull();
    expect(readFileSync(save, "utf8")).toBe("model");
  } finally {
    rmSync(dataHome, { recursive: true, force: true });
  }
});

it("offers no installable versions when no package archive is published locally", async () => {
  const dataHome = mkdtempSync(join(tmpdir(), "plugin-empty-data-"));
  const folder = mkdtempSync(join(tmpdir(), "plugin-empty-cat-"));
  try {
    const host = reviewedHost(dataHome, "0.1.21", folder, () => {});
    const list = await host.request(1, "list", "", undefined) as Array<{ id: string; versions: unknown[] }>;
    for (const item of list) expect(item.versions).toEqual([]);
  } finally {
    rmSync(dataHome, { recursive: true, force: true });
    rmSync(folder, { recursive: true, force: true });
  }
});
