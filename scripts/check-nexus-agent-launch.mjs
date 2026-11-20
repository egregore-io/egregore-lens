#!/usr/bin/env node
// Source composition only: real modal -> real Lens adapter -> real Gateway
// handler, with native command execution replaced. No service or agent launch.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

if (process.argv.includes("--help")) {
  console.log("Usage: node scripts/check-nexus-agent-launch.mjs [nexus-checkout]\nRequires Lens .venv and both checkouts' dependencies. Uses disposable test payloads only.");
  process.exit(0);
}
const lens = fileURLToPath(new URL("../", import.meta.url));
const gateway = join(resolve(process.argv[2] ?? join(lens, "../egregore-nexus")), "gateway");
const temp = mkdtempSync(join(tmpdir(), "lens-agent-launch-"));
let server;
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: lens, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout;
}
try {
  run(process.execPath, [join(lens, "node_modules/vitest/vitest.mjs"), "run",
    "plugins/lens.nexus/ui/components/NewAgentModal.test.tsx",
    "-t", "launch option contract"], {
    env: { ...process.env, LENS_LAUNCH_CONTRACT_DIR: temp },
  });
  const modal = readFileSync(join(temp, "modal.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(modal.length, 16);
  assert.equal(new Set(modal.map((row) => `${row.kind}:${row.headless === true}:${"initialPrompt" in row}`)).size, 16);
  const requests = JSON.parse(run(join(lens, ".venv/bin/python"), [
    "plugins/lens.nexus/lens_nexus_plugin/tests/support/launch_contract_probe.py",
  ], {
    input: JSON.stringify(modal),
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1",
      PYTHONPATH: [join(lens, "plugins/lens.nexus"), join(lens, "src-tauri/src-python")].join(delimiter) },
  }));
  assert.equal(requests.length, modal.length);

  server = await createServer({
    root: gateway, configFile: false, appType: "custom",
    resolve: { alias: Object.fromEntries(["app", "modules", "server", "shared", "drizzle"]
      .map((name) => [`@${name}`, join(gateway, "src", name)])) },
    optimizeDeps: { noDiscovery: true, include: [] },
    cacheDir: join(temp, "vite"), server: { middlewareMode: true, watch: null },
  });
  const { handle } = await server.ssrLoadModule("/src/server/api/router.ts");
  const caller = { name: "launch-contract-operator", project: "test", kind: "human",
    tier: "admin", credentialFacet: "human", scopes: ["admin:*"] };
  for (let index = 0; index < requests.length; index += 1) {
    const request = requests[index];
    const expected = { ...modal[index], headless: modal[index].headless ?? false };
    assert.equal(request.path, "/api/v1/agents");
    assert.equal(request.method, "POST");
    assert.deepEqual(request.body, expected);
    const commands = [];
    const response = await handle({ ...request, query: {}, headers: {}, caller }, {
      db: () => { throw new Error("Launch must not use the read DB"); },
      commands: { submit: async (kind, body, owner) => {
        commands.push({ kind, body, owner });
        return { sessionId: "s_launch_probe" };
      } },
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.deepEqual(response.body, { sessionId: "s_launch_probe" });
    assert.deepEqual(commands, [{ kind: "admin.spawn", body: expected, owner: caller }]);
  }
  console.log(JSON.stringify({ cases: requests.length, actualModal: true,
    actualLensAdapter: true, actualGatewayHandler: true, nativeLaunches: 0 }));
} finally {
  await server?.close();
  rmSync(temp, { recursive: true, force: true });
}
