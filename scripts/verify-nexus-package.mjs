import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Test only the shipped modules. Running in dist-electron would also see the
// checkout's node_modules and could hide a missing dependency until install.
export async function verifyNexusPackage(payload) {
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
