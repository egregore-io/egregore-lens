import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Refresh only after the five presentation round trips pass on the new release.
const release = "v1.0.168";
const hashes = {
  "linux-x64": "5b0a99e4dced4629da50bfd5e8d0cdb3c90b78bcb939636164753d094513747c",
  "linux-arm64": "97a407137bb255cfd374fa4eebf6fa95d9e5903a11c8e7aaf3b80ddf9ef1dedb",
  "win-x64.exe": "5af6052cc7529155e18b6ac879132e3a946afa85bfb5e7b40db86c62215c6ab0",
  "win-arm64.exe": "cb1caf6f4268c74abc14a9c8bd7580eaac5d42a3b9c7292bff22f46f7e43bfe2",
};

async function verified(name, url, digest) {
  const cache = process.env.LENS_OFFICECLI_ASSETS;
  let bytes;
  if (cache) {
    bytes = await readFile(path.join(cache, name));
  } else {
    const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Could not fetch ${name}: ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error(`Unexpected checksum for ${name} (${release})`);
  }
  return bytes;
}

export async function bundleOfficeCli(appDir) {
  const windows = process.platform === "win32";
  const target = windows ? `win-${process.arch}.exe` : `${process.platform}-${process.arch}`;
  if (!hashes[target]) throw new Error(`Unsupported officecli platform: ${target}`);
  const asset = `officecli-${target}`;
  const binary = await verified(asset,
    `https://github.com/iOfficeAI/OfficeCLI/releases/download/${release}/${asset}`, hashes[target]);
  const license = await verified("LICENSE",
    `https://raw.githubusercontent.com/iOfficeAI/OfficeCLI/${release}/LICENSE`,
    "7e282402a5a6db33995fe638bb3fe79013f9884d8f7d15a42e481c1e86aadda1");
  const dir = path.join(appDir, "plugins", "lens.slides", "bin");
  const exe = path.join(dir, windows ? "officecli.exe" : "officecli");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "officecli-LICENSE"), license);
  await writeFile(exe, binary);
  await chmod(exe, 0o755);
}
