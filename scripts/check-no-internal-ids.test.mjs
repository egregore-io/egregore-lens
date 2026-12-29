import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInternalIdAudit, scanInternalIdLines } from "./check-no-internal-ids.mjs";

test("scanInternalIdLines catches raw ID fallbacks, mixed JSX with key/data-testid, and multiple IDs on one line", () => {
  const sample = [
    "const label = agent.name ?? agent.agentId;",
    "const who = member.displayName || member.id;",
    "const row = <code>{item.runId}</code>;",
    "const tip = <span title={target.id}>kept</span>;",
    'const hdr = <Pair label="Agent ID">{value}</Pair>;',
    "<li key={row.id}>{row.agentId}</li>",
    "<span data-testid={row.id} title={row.sessionId}>kept</span>",
    "<div><code>{row.agentId}</code><code>{row.sessionId}</code></div>",
    "// Safe non-display patterns below must not match:",
    "items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));",
    '<li key={item.id} data-testid={item.agentId}>Hello</li>',
    "<span>{idx + 1}</span><span>{ideas}</span>",
    "const allowName = row.name ?? row.modelId; // lens-id-allow: model identifier",
  ].join("\n");

  const hits = scanInternalIdLines(sample, "src/ui/Example.tsx");
  assert.deepEqual(
    hits.map((h) => ({ line: h.line, kind: h.kind })),
    [
      { line: 1, kind: "id-fallback" },
      { line: 2, kind: "id-fallback" },
      { line: 3, kind: "direct-id-jsx" },
      { line: 4, kind: "direct-id-tooltip" },
      { line: 5, kind: "direct-id-label" },
      { line: 6, kind: "direct-id-jsx" },
      { line: 7, kind: "direct-id-tooltip" },
      { line: 8, kind: "direct-id-jsx" },
      { line: 8, kind: "direct-id-jsx" },
    ],
  );
});

test("runInternalIdAudit ratchets down only and rejects raised PR baselines against baseRef", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-internal-id-gate-"));
  try {
    await fs.mkdir(path.join(tmp, "scripts"), { recursive: true });
    await fs.mkdir(path.join(tmp, "src", "ui"), { recursive: true });
    await fs.mkdir(path.join(tmp, "plugins", "demo", "ui"), { recursive: true });

    const existingFile = path.join(tmp, "src", "ui", "Existing.tsx");
    const baselineFile = path.join(tmp, "scripts", "internal-id-baseline.json");
    await fs.writeFile(existingFile, "export const x = (a: any) => a.name ?? a.agentId;\n");
    await fs.writeFile(
      baselineFile,
      JSON.stringify({ "src/ui/Existing.tsx": 1 }, null, 2) + "\n",
    );

    // Commit initial baseline in a real git repo so --base-ref checks work.
    execFileSync("git", ["init", "-q"], { cwd: tmp });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp });
    execFileSync("git", ["add", "."], { cwd: tmp });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tmp });

    // At baseline -> PASS.
    assert.equal(runInternalIdAudit(tmp, { baseRef: "HEAD" }).ok, true);

    // Adding a second leak in an existing file -> FAIL, and --update-baseline refuses to raise ceiling.
    await fs.writeFile(
      existingFile,
      [
        "export const x = (a: any) => a.name ?? a.agentId;",
        "export const y = (a: any) => <code>{a.sessionId}</code>;",
      ].join("\n") + "\n",
    );
    assert.equal(runInternalIdAudit(tmp, { baseRef: "HEAD" }).ok, false);
    assert.equal(runInternalIdAudit(tmp, { updateBaseline: true }).ok, false);

    // Manually raising the PR baseline to hide the new leak -> FAIL against baseRef!
    await fs.writeFile(
      baselineFile,
      JSON.stringify({ "src/ui/Existing.tsx": 2 }, null, 2) + "\n",
    );
    const raisedRes = runInternalIdAudit(tmp, { baseRef: "HEAD" });
    assert.equal(raisedRes.ok, false);
    assert.match(raisedRes.findings[0].message, /raised ceiling/);

    // Restore base baseline and test new leak in a plugin UI file -> FAIL.
    await fs.writeFile(
      baselineFile,
      JSON.stringify({ "src/ui/Existing.tsx": 1 }, null, 2) + "\n",
    );
    const pluginFile = path.join(tmp, "plugins", "demo", "ui", "Card.tsx");
    await fs.writeFile(existingFile, "export const x = (a: any) => a.name ?? a.agentId;\n");
    await fs.writeFile(pluginFile, "export const c = (t: any) => <span title={t.runId}>ok</span>;\n");
    assert.equal(runInternalIdAudit(tmp, { baseRef: "HEAD" }).ok, false);

    // Cleaning both files shrinks baseline cleanly with --update-baseline and passes against baseRef.
    await fs.writeFile(existingFile, "export const x = (a: any) => a.name || 'Agent without a name';\n");
    await fs.writeFile(pluginFile, "export const c = () => <span>ok</span>;\n");
    const tighten = runInternalIdAudit(tmp, { updateBaseline: true, baseRef: "HEAD" });
    assert.equal(tighten.ok, true);
    assert.equal(tighten.summary.occurrences, 0);
    const saved = JSON.parse(await fs.readFile(baselineFile, "utf8"));
    assert.deepEqual(saved, {});
    assert.equal(runInternalIdAudit(tmp, { baseRef: "HEAD" }).ok, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
