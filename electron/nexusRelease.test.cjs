const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

const hash = data => createHash("sha256").update(data).digest("hex");

test("Linux runtime must match the locked release and embedded ACP manifest", async t => {
  const { verifyLinuxRelease } = await import("../scripts/bundle-electron-nexus.mjs");
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "lens-release-"));
  t.after(() => fs.rm(stage, { recursive: true, force: true }));
  const dest = path.join(stage, "bundle");
  const commit = "a".repeat(40);
  const files = {
    "bin/nexus": "binary{manifest}",
    "acp/manifest.json": "{manifest}",
    "gateway/main.js": "gateway",
  };
  const metadata = { "SOURCE-COMMIT": commit, "NEXUS-VERSION": "0.3.0" };
  const sums = Object.entries({ ...files, ...metadata })
    .map(([name, data]) => hash(data) + "  " + name + "\n").join("");
  for (const [name, data] of Object.entries({ ...metadata, SHA256SUMS: sums })) {
    await fs.writeFile(path.join(stage, name), data);
  }
  for (const [name, data] of Object.entries({ ...files, "acp/SHA256SUMS": "nested" })) {
    await fs.mkdir(path.dirname(path.join(dest, name)), { recursive: true });
    await fs.writeFile(path.join(dest, name), data);
  }
  const lock = { sourceCommit: commit, checksumsSha256: hash(sums), acpChecksumsSha256: hash("nested") };
  const verify = () => verifyLinuxRelease(stage, dest, commit, lock);
  await verify();
  await assert.rejects(verifyLinuxRelease(stage, dest, "b".repeat(40), lock), /SOURCE-COMMIT/);
  for (const [name, replacement, error] of [
    ["bin/nexus", "other{manifest}", /bin\/nexus/],
    ["acp/manifest.json", "{old}", /bundled Nexus binary/],
    ["gateway/main.js", "old", /gateway\/main/],
  ]) {
    await fs.writeFile(path.join(dest, name), replacement);
    await assert.rejects(verify(), error);
    await fs.writeFile(path.join(dest, name), files[name]);
  }
  await fs.writeFile(path.join(stage, "SHA256SUMS"), "changed");
  await assert.rejects(verify(), /SHA256SUMS/);
});
