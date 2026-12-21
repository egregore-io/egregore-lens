// External child-runner proof for O13/O14 fixture plumbing (Reviewer's read-only
// review, m_54b544e9; Maintainer m_4c55667b): helper-level green is not enough — a
// real child `run.mjs --fixture-preflight <O13|O14>` must demonstrate
//   1. hook -> manifest -> resolve ORDER (fresh lab has no fixtures.json until
//      the lab-fixture hook writes it),
//   2. hook failure is a visible FAIL (nonzero exit, stderr names the hook),
//   3. a stale manifest from a previous burn is rejected with ZERO stale
//      resolution, and
//   4. the written evidence manifest is identity-bound to THIS run
//      (identityBound=true with cfg.runId/readinessSha256 recorded).
// The stub lab-fixture below stands in for the producer INSIDE a throwaway
// tmp lab root; no host/lab process is touched.
import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureSessionIdFor } from "./helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const RUN = path.join(here, "run.mjs");
const RUN_ID = "burn-20260719";
const SHA = "a".repeat(64);

function runChild(args, env, cwd) {
  return new Promise((resolve) => {
    execFile(process.execPath, [RUN, ...args], { cwd, env, timeout: 30_000 },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}

// Build a throwaway lab root + stub lab-fixture producer on PATH.
function mkLab({ hook }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocular-preflab-"));
  fs.mkdirSync(path.join(root, "lab"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "lab-fixture"), hook, { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    OCULAR_LAB: "1",
    NEXUS_LAB_ROOT: root,
    NEXUS_V015_RUN_ID: RUN_ID,
    NEXUS_V015_READINESS_LEDGER_SHA256: SHA,
    OCULAR_EVIDENCE_DIR: path.join(root, "evidence", RUN_ID),
    OCULAR_CDP_URL: "http://127.0.0.1:1",
    OCULAR_GATEWAY_URL: "http://127.0.0.1:1",
  };
  return { root, env };
}

const GOOD_HOOK = `#!/bin/sh
echo "$@" >> "$NEXUS_LAB_ROOT/lab/hook-calls.log"
cat > "$NEXUS_LAB_ROOT/lab/fixtures.json" <<JSON
{"version":1,"runId":"$NEXUS_V015_RUN_ID","candidate":{"readinessSha256":"$NEXUS_V015_READINESS_LEDGER_SHA256"},"sessions":{"pactbin2-truncated":{"sessionId":"s_fx1","title":"Truncated","pactPath":"/x/fx1.pact"},"pactbin2-bitflip":{"sessionId":"s_fx2","title":"Bitflip","pactPath":"/x/fx2.pact"}}}
JSON
`;

describe("run.mjs --fixture-preflight (child runner)", () => {
  it("O13: executes the hook BEFORE resolving (fresh lab has no fixtures.json)", async () => {
    const { root, env } = mkLab({ hook: GOOD_HOOK });
    expect(fs.existsSync(path.join(root, "lab", "fixtures.json"))).toBe(false);
    const res = await runChild(["--fixture-preflight", "O13"], env, root);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.case).toBe("O13");
    expect(out.kind).toBe("pactbin2-truncated");
    expect(out.sessionId).toBe("s_fx1");
    const wantId = fixtureSessionIdFor("pactbin2-truncated", RUN_ID);
    expect(out.fixtureId).toBe(wantId);
    // hook was invoked with the exact producer argv, before resolution
    const calls = fs.readFileSync(path.join(root, "lab", "hook-calls.log"), "utf-8");
    expect(calls).toContain(`install pactbin2-truncated --session ${wantId}`);
    expect(fs.existsSync(path.join(root, "lab", "fixtures.json"))).toBe(true);
  });

  it("O14 resolves the bitflip fixture", async () => {
    const { env } = mkLab({ hook: GOOD_HOOK });
    const res = await runChild(["--fixture-preflight", "O14"], env, "/tmp");
    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.kind).toBe("pactbin2-bitflip");
    expect(out.sessionId).toBe("s_fx2");
  });

  it("writes an identity-bound evidence manifest for the preflight", async () => {
    const { root, env } = mkLab({ hook: GOOD_HOOK });
    const res = await runChild(["--fixture-preflight", "O13"], env, root);
    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout);
    const manifest = JSON.parse(fs.readFileSync(path.join(out.dir, "manifest.json"), "utf-8"));
    expect(manifest.identityBound).toBe(true);
    expect(manifest.identity.runId).toBe(RUN_ID);
    expect(manifest.identity.readinessSha256).toBe(SHA);
    expect(out.dir.startsWith(path.join(root, "evidence", RUN_ID))).toBe(true);
  });

  it("hook failure is a visible FAIL: nonzero exit, stderr names the hook, no resolution", async () => {
    const { root, env } = mkLab({ hook: "#!/bin/sh\necho boom >&2\nexit 3\n" });
    const res = await runChild(["--fixture-preflight", "O13"], env, root);
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/lab-fixture/);
    expect(res.stderr).toMatch(/boom/);
    expect(res.stdout).not.toMatch(/sessionId/);
    expect(fs.existsSync(path.join(root, "lab", "fixtures.json"))).toBe(false);
  });

  it("stale manifest from a previous burn: visible FAIL with zero stale resolution", async () => {
    // no-op hook: producer thinks it already installed; manifest on disk is old
    const { root, env } = mkLab({ hook: "#!/bin/sh\nexit 0\n" });
    fs.writeFileSync(path.join(root, "lab", "fixtures.json"), JSON.stringify({
      version: 1, runId: "burn-OLD", candidate: { readinessSha256: "b".repeat(64) },
      sessions: { "pactbin2-truncated": { sessionId: "s_stale", title: "old", pactPath: "/x/old.pact" } },
    }));
    const res = await runChild(["--fixture-preflight", "O13"], env, root);
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/does not match this run/);
    expect(res.stdout).not.toContain("s_stale");
    expect(res.stdout).not.toMatch(/sessionId/);
  });

  it("refuses outside the lab and for non-fixture cases", async () => {
    const { env } = mkLab({ hook: GOOD_HOOK });
    const outside = { ...env, OCULAR_LAB: "0" };
    const resOut = await runChild(["--fixture-preflight", "O13"], outside, "/tmp");
    expect(resOut.code).toBe(2);
    expect(resOut.stderr).toMatch(/OCULAR_LAB/);
    const resBad = await runChild(["--fixture-preflight", "O1"], env, "/tmp");
    expect(resBad.code).toBe(2);
    expect(resBad.stderr).toMatch(/O13\|O14|O13 or O14/);
  });
});
