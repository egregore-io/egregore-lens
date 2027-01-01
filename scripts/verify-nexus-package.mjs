import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { releaseChannelForStamp } from "../electron/logMode.cjs";

export async function stampReleaseChannel(payload, bundled, env = process.env) {
  const resources = path.join(payload, "resources");
  const stamp = releaseChannelForStamp(env.LENS_RELEASE_CHANNEL) + "\n";
  await fs.writeFile(path.join(resources, "RELEASE-CHANNEL"), stamp);
  if (bundled) await fs.writeFile(path.join(resources, "nexus", "RELEASE-CHANNEL"), stamp);
}

export async function verifyReleaseChannel(payload, env = process.env) {
  const expected = releaseChannelForStamp(env.LENS_RELEASE_CHANNEL);
  const resources = path.join(payload, "resources");
  async function check(dir) {
    const file = path.join(resources, dir, "RELEASE-CHANNEL");
    if ((await fs.readFile(file, "utf8")).trim() !== expected) {
      throw new Error(`Expected ${expected} in ${file}`);
    }
  }
  await check(".");
  if (expected === "dev" && env.LENS_BUNDLE_NEXUS_OPTIONAL === "1" &&
      !(await fs.stat(path.join(resources, "nexus")).catch(() => null))) return;
  await check("nexus");
  // Nexus consults a stamp beside its executable first, when present.
  await check("nexus/bin").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

// Test only the shipped modules. Running in dist-electron would also see the
// checkout's node_modules and could hide a missing dependency until install.
export async function verifyNexusPackage(payload) {
  await verifyReleaseChannel(payload);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lens-package-"));
  try {
    const app = path.join(payload, "resources", "app");
    for (const name of ["ws", "@egregore/nexus-sdk"]) {
      const entry = path.join("node_modules", name);
      const source = path.join(app, entry);
      if (await fs.realpath(source) !== path.join(await fs.realpath(app), entry)) {
        throw new Error("Packaged dependency is a link: " + name);
      }
      await fs.cp(source, path.join(root, entry), { recursive: true });
    }
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { Nexus } from "@egregore/nexus-sdk";
      import { Agent } from "@egregore/nexus-sdk/objects";
      import WebSocket from "ws";
      if ([Nexus.connect, Agent.list, WebSocket].some(fn => typeof fn !== "function"))
        throw new Error("Missing Nexus runtime export");
    `], { cwd: root, env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" } });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
