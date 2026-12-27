"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { installLauncher } = require("./linuxLauncher.cjs");

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "lens-launcher-"));
  t.after(() => fs.rm(home, { force: true, recursive: true }));
  const data = path.join(home, ".local/share");
  const desktop = path.join(data, "applications/egregore-lens.desktop");
  const icon = path.join(data, "icons/hicolor/512x512/apps/egregore-lens.png");
  const source = path.resolve(__dirname, "../public/lens-icon.png");
  const run = (image, platform = "linux") => installLauncher(source, { HOME: home, APPIMAGE: image }, platform);
  return { home, desktop, icon, source, run };
}

test("installs once and rewrites only the managed launcher after a move", async t => {
  const { desktop, icon, source, run } = await fixture(t);
  await run("/tmp/Lens 1.AppImage");
  const first = await fs.readFile(desktop, "utf8");
  assert.ok(first.includes('Exec="/tmp/Lens 1.AppImage" %U\n'));
  for (const line of ["[Desktop Entry]", "Name=Egregore Lens", "Type=Application", "Categories=Development;",
    "Icon=egregore-lens", "Terminal=false", "X-Egregore-Lens-Managed=true", "StartupWMClass=egregore-lens-electron-prealpha"]) {
    assert.ok(first.split("\n").includes(line), line);
  }
  assert.deepEqual(await fs.readFile(icon), await fs.readFile(source));
  const before = await fs.stat(desktop);
  await run("/tmp/Lens 1.AppImage");
  assert.equal((await fs.stat(desktop)).mtimeMs, before.mtimeMs);
  await run('/tmp/100% "Lens" $new.AppImage');
  assert.ok((await fs.readFile(desktop, "utf8")).includes(String.raw`Exec="/tmp/100%% \\"Lens\\" \\$new.AppImage" %U`));
});

test("leaves a hand-written launcher and its icon alone", async t => {
  const { desktop, icon, run } = await fixture(t);
  await fs.mkdir(path.dirname(desktop), { recursive: true });
  const original = "[Desktop Entry]\nName=Development\n[Desktop Action Custom]\nX-Egregore-Lens-Managed=true\n";
  await fs.writeFile(desktop, original);
  await run("/tmp/Lens.AppImage");
  assert.equal(await fs.readFile(desktop, "utf8"), original);
  await assert.rejects(fs.access(icon), { code: "ENOENT" });
});

test("skips dev, other platforms, malformed paths and symlinks", async t => {
  const { desktop, home, run } = await fixture(t);
  await run(undefined);
  await run("/tmp/Lens", "darwin");
  await run("relative");
  await run("/tmp/line\nName=Other");
  assert.deepEqual(await fs.readdir(home), []);
  if (process.platform === "win32") return;
  await fs.mkdir(path.dirname(desktop), { recursive: true });
  await fs.symlink(path.join(home, "missing"), desktop);
  await run("/tmp/Lens");
  assert.ok((await fs.lstat(desktop)).isSymbolicLink());
});
