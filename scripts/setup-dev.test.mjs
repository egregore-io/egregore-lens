import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildSmokeCheckRetryCommand,
  copyStandalonePython,
  decodeSmokeCheckRetryArg,
  filterPactreeRequirementLines,
  formatSmokeCheckFailure,
  stageNexusSdk,
  verifyPreinstalledPactree,
} from "./bundle-electron-python.mjs";
import {
  candidateNexusDirs,
  filterEditablePactreeRequirements,
  hashSiteEntries,
  inspectInstalledPactree,
  inspectNexusRuntime,
  parseArgs,
  releaseBlockFor,
  resolveVenvPythonBin,
  runSetup,
  stageNexusSdkIntoVenv,
  validatePythonCandidate,
} from "./setup-dev.mjs";

function writeFile(filePath, content = "x") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function sha256(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function buildCompleteWin32Runtime(rt) {
  const acpSums = [
    `${sha256("// claude-acp")}  bin/claude-agent-acp.mjs`,
    `${sha256("{\"acp\":true}")}  manifest.json`,
  ].join("\n") + "\n";
  const files = {
    "bin/nexus.exe": "nexus-bin",
    "bin/nexus-identities.exe": "identities-bin",
    "bin/nexus-mcp-hub.exe": "mcp-hub-bin",
    "acp/bin/claude-agent-acp.mjs": "// claude-acp",
    "acp/manifest.json": "{\"acp\":true}",
    "acp/SHA256SUMS": acpSums,
    "gateway/node_modules/@libsql/win32-x64-msvc/index.node": "libsql-addon",
    "plugins/known-bundled-digests.json": JSON.stringify({ schemaVersion: 1, digests: { proxy: ["a".repeat(64)] } }),
    "plugins/identities/manifest.json": "{}",
    "plugins/mcp-hub/manifest.json": "{}",
    "plugins/proxy/manifest.json": "{}",
    "plugins/accounts/manifest.json": "{}",
    "plugins/pact-recorder/manifest.json": "{}",
    "plugins/pact/manifest.json": "{}",
    "PACT-MEMORY-COMMIT": "1".repeat(40) + "\n",
  };
  for (const [rel, body] of Object.entries(files)) {
    writeFile(path.join(rt, ...rel.split("/")), body);
  }
  const sumsText = [
    `${sha256(files["bin/nexus.exe"])}  bin/nexus.exe`,
    `${sha256(files["bin/nexus-identities.exe"])}  bin/nexus-identities.exe`,
    `${sha256(files["bin/nexus-mcp-hub.exe"])}  bin/nexus-mcp-hub.exe`,
    `${sha256(files["acp/manifest.json"])}  acp/manifest.json`,
  ].join("\n") + "\n";
  writeFile(path.join(rt, "SHA256SUMS"), sumsText);
  return {
    lensVersion: "0.1.18",
    nexusVersion: "0.3.7",
    requiredBinaries: ["bin/nexus", "bin/nexus-identities", "bin/nexus-mcp-hub"],
    requiredComponents: ["gateway", "acp", "PACT-MEMORY-COMMIT", "plugins/known-bundled-digests.json"],
    bundledPlugins: ["identities", "mcp-hub", "proxy", "accounts", "pact-recorder", "pact"],
    win32X64Release: {
      sourceCommit: "0".repeat(40),
      checksumsSha256: sha256(sumsText),
      acpChecksumsSha256: sha256(files["acp/SHA256SUMS"]),
      acpManifestSha256: sha256(files["acp/manifest.json"]),
    },
  };
}

test("parseArgs supports --dry-run, --offline, --install-venv, --json, and explicit overrides", () => {
  const opts = parseArgs(["--dry-run", "--offline", "--install-venv", "--json", "--allow-missing-pact"]);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.offline, true);
  assert.equal(opts.installVenv, true);
  assert.equal(opts.json, true);
  assert.equal(opts.allowMissingPact, true);
});

test("candidateNexusDirs includes installed Windows Lens resources/nexus", () => {
  const cands = candidateNexusDirs({
    root: "C:\\src\\egregore-lens",
    env: { LOCALAPPDATA: "C:\\Users\\op\\AppData\\Local" },
    platform: "win32",
  });
  assert.ok(
    cands.some((c) => c.source === "installed-lens" && c.dir.endsWith(path.join("Egregore Lens", "resources", "nexus"))),
  );
});

test("inspectNexusRuntime passes complete verified runtime and rejects empty, absent, or tampered artifacts", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-setup-dev-"));
  try {
    const rt = path.join(tmp, "nexus");
    const lock = buildCompleteWin32Runtime(rt);

    const ok = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(ok.ok, true);
    assert.equal(ok.checksumStatus, "ok");

    // Empty binary must fail.
    writeFile(path.join(rt, "bin", "nexus.exe"), "");
    const emptyBin = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(emptyBin.ok, false);
    assert.ok(emptyBin.missing.includes("bin/nexus.exe"));

    // Tampered binary with valid SHA256SUMS file must fail.
    writeFile(path.join(rt, "bin", "nexus.exe"), "tampered-bytes");
    const badBin = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(badBin.ok, false);
    assert.ok(badBin.badHashes.some((h) => h.startsWith("bin/nexus.exe")));
    writeFile(path.join(rt, "bin", "nexus.exe"), "nexus-bin");

    // Missing SHA256SUMS when release block is pinned must fail closed.
    fs.rmSync(path.join(rt, "SHA256SUMS"));
    const noSums = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(noSums.ok, false);
    assert.equal(noSums.checksumStatus, "missing-SHA256SUMS");

    // Rebuild valid runtime and verify missing acp/ & plugin dir & invalid digests fail.
    const rt2 = path.join(tmp, "nexus2");
    const lock2 = buildCompleteWin32Runtime(rt2);
    fs.rmSync(path.join(rt2, "acp"), { recursive: true, force: true });
    fs.rmSync(path.join(rt2, "plugins", "proxy"), { recursive: true, force: true });
    writeFile(path.join(rt2, "plugins", "known-bundled-digests.json"), JSON.stringify({ schemaVersion: 1, digests: {} }));
    const broken = inspectNexusRuntime(rt2, lock2, { platform: "win32", arch: "x64" });
    assert.equal(broken.ok, false);
    assert.ok(broken.missing.includes("acp"));
    assert.ok(broken.missing.includes("plugins/proxy"));
    assert.ok(broken.missing.includes("plugins/known-bundled-digests.json(invalid)"));

    // Missing pact allowed only on Windows when allowMissingPact=true.
    const rt3 = path.join(tmp, "nexus3");
    const lock3 = buildCompleteWin32Runtime(rt3);
    fs.rmSync(path.join(rt3, "PACT-MEMORY-COMMIT"));
    fs.rmSync(path.join(rt3, "plugins", "pact"), { recursive: true, force: true });
    const denied = inspectNexusRuntime(rt3, lock3, { platform: "win32", arch: "x64", allowMissingPact: false });
    assert.equal(denied.ok, false);
    assert.ok(denied.missing.includes("PACT-MEMORY-COMMIT"));
    assert.ok(denied.missing.includes("plugins/pact"));
    const allowedWin = inspectNexusRuntime(rt3, lock3, { platform: "win32", arch: "x64", allowMissingPact: true });
    assert.equal(allowedWin.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validatePythonCandidate rejects non-relocatable system prefix and Python < 3.11", () => {
  const sysDir = process.platform === "win32" ? (process.env.SystemRoot || "C:\\Windows") : "/usr";
  const sysPrefix = validatePythonCandidate(sysDir, { platform: process.platform, readVersion: () => "3.12.3" });
  assert.equal(sysPrefix.ok, false);
  assert.match(sysPrefix.reason, /non-relocatable/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-py-ver-"));
  try {
    const pyDir = path.join(tmp, "python");
    writeFile(path.join(pyDir, "bin", "python3"), "stub");
    const oldPy = validatePythonCandidate(pyDir, { platform: "linux", readVersion: () => "3.10.12" });
    assert.equal(oldPy.ok, false);
    assert.match(oldPy.reason, /3\.10\.12/);

    const okPy = validatePythonCandidate(pyDir, { platform: "linux", readVersion: () => "3.12.7" });
    assert.equal(okPy.ok, true);
    assert.equal(okPy.version, "3.12.7");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runSetup rejects --allow-missing-pact on Linux and exports LENS_BUNDLE_WIN32_ALLOW_MISSING_PACT=1 on Windows", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-pact-flag-"));
  try {
    const fakeRoot = path.join(tmp, "lens");
    writeFile(
      path.join(fakeRoot, "nexus-version-lock.json"),
      JSON.stringify({
        schemaVersion: 1,
        lensVersion: "0.1.18",
        nexusVersion: "0.3.7",
        pythonSdk: { sourceCommit: "a".repeat(40), contentsSha256: "b".repeat(64) },
        requiredBinaries: ["bin/nexus"],
        requiredComponents: ["plugins/known-bundled-digests.json"],
      }),
    );
    const linuxRes = runSetup(
      { ...parseArgs(["--dry-run", "--offline", "--allow-missing-pact"]), root: fakeRoot },
      { env: {}, platform: "linux", arch: "x64" },
    );
    assert.equal(linuxRes.ok, false);
    assert.ok(linuxRes.steps.some((s) => s.name === "allow-missing-pact" && s.status === "miss"));

    const winRes = runSetup(
      { ...parseArgs(["--dry-run", "--offline", "--allow-missing-pact"]), root: fakeRoot },
      { env: {}, platform: "win32", arch: "x64" },
    );
    assert.equal(winRes.env.LENS_BUNDLE_WIN32_ALLOW_MISSING_PACT, "1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveVenvPythonBin returns Scripts/python.exe on win32 and bin/python3 on linux", () => {
  assert.equal(resolveVenvPythonBin("C:\\work\\.venv", "win32"), path.join("C:\\work\\.venv", "Scripts", "python.exe"));
  assert.equal(resolveVenvPythonBin("/work/.venv", "linux"), path.join("/work/.venv", "bin", "python3"));
});

test("inspectInstalledPactree finds pactree* entries, ignores __pycache__, rejects unpinned, and verifies checksum", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-pactree-"));
  try {
    const pyDir = path.join(tmp, "python");
    const site = path.join(pyDir, "Lib", "site-packages");
    writeFile(path.join(site, "pactree", "__init__.py"), "# ok\n");
    writeFile(path.join(site, "pactree", "__pycache__", "ignored.pyc"), "cache");
    writeFile(path.join(site, "pactree-0.1.0.dist-info", "METADATA"), "Name: pactree\n");
    const expected = hashSiteEntries(site, ["pactree", "pactree-0.1.0.dist-info"]);

    const unpinned = inspectInstalledPactree(pyDir, {}, { platform: "win32", arch: "x64" });
    assert.equal(unpinned.ok, false);
    assert.equal(unpinned.checksumStatus, `unpinned:${expected}`);

    const pinnedOk = inspectInstalledPactree(
      pyDir,
      { win32X64Release: { pactreeContentsSha256: expected } },
      { platform: "win32", arch: "x64" },
    );
    assert.equal(pinnedOk.ok, true);
    assert.equal(pinnedOk.checksumStatus, "ok");

    writeFile(path.join(site, "pactree", "__init__.py"), "# tampered\n");
    const tampered = inspectInstalledPactree(
      pyDir,
      { win32X64Release: { pactreeContentsSha256: expected } },
      { platform: "win32", arch: "x64" },
    );
    assert.equal(tampered.ok, false);
    assert.ok(tampered.checksumStatus.startsWith("mismatch:"));

    // Empty pactree directory must never hash to empty-input SHA-256 and pass.
    const emptyPyDir = path.join(tmp, "empty-python");
    fs.mkdirSync(path.join(emptyPyDir, "Lib", "site-packages", "pactree"), { recursive: true });
    assert.equal(hashSiteEntries(path.join(emptyPyDir, "Lib", "site-packages"), ["pactree"]), null);
    const emptyPkg = inspectInstalledPactree(emptyPyDir, {}, { platform: "win32", arch: "x64" });
    assert.equal(emptyPkg.ok, false);
    assert.equal(emptyPkg.checksumStatus, "incomplete-package");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("filterEditablePactreeRequirements removes the ../pactree-py editable block including hashes", () => {
  const input = [
    "aiohttp==3.11.0 \\",
    "    --hash=sha256:aaa",
    "-e ../pactree-py",
    "../pactree-py \\",
    "    --hash=sha256:bbb",
    "C:\\work\\pactree-py",
    "pydantic==2.10.0 \\",
    "    --hash=sha256:ccc",
  ].join("\n");
  const out = filterEditablePactreeRequirements(input);
  assert.ok(out.includes("aiohttp==3.11.0"));
  assert.ok(out.includes("pydantic==2.10.0"));
  assert.ok(!out.includes("pactree-py"));
  assert.ok(!out.includes("sha256:bbb"));
});

test("runSetup rejects mismatched pactreePythonAbi and invalid --pactree-wheel", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-abi-whl-"));
  try {
    const fakeRoot = path.join(tmp, "lens");
    const resources = path.join(tmp, "installed", "resources");
    const site = path.join(resources, "python", "Lib", "site-packages");
    writeFile(path.join(resources, "python", "python.exe"), "stub");
    writeFile(path.join(site, "pactree", "__init__.py"), "# ok\n");
    const expected = hashSiteEntries(site, ["pactree"]);

    writeFile(
      path.join(fakeRoot, "nexus-version-lock.json"),
      JSON.stringify({
        schemaVersion: 1,
        lensVersion: "0.1.18",
        nexusVersion: "0.3.7",
        pythonSdk: { sourceCommit: "a".repeat(40), contentsSha256: "b".repeat(64) },
        win32X64Release: { pactreePythonAbi: "3.13", pactreeContentsSha256: expected },
        requiredBinaries: ["bin/nexus"],
        requiredComponents: ["plugins/known-bundled-digests.json"],
      }),
    );

    const abiMismatch = runSetup(
      { ...parseArgs(["--dry-run", "--offline", "--lens-resources", resources]), root: fakeRoot },
      { env: {}, platform: "win32", arch: "x64", readVersion: () => "3.12.9" },
    );
    assert.equal(abiMismatch.ok, false);
    assert.ok(abiMismatch.steps.some((s) => s.name === "python" && s.status === "miss" && s.detail.includes("3.12")));

    const badWheel = path.join(tmp, "fake.whl");
    writeFile(badWheel, "not-a-zip");
    const wheelRes = runSetup(
      { ...parseArgs(["--dry-run", "--offline", "--pactree-wheel", badWheel]), root: fakeRoot },
      { env: {}, platform: "win32", arch: "x64" },
    );
    assert.equal(wheelRes.ok, false);
    assert.ok(wheelRes.steps.some((s) => s.name === "pactree" && s.status === "miss" && s.detail.includes("ZIP")));

    // A 4-byte PK\x03\x04 fake.whl must NOT pass or export when pactreeWheelSha256 is unpinned.
    const zipHeaderWheel = path.join(tmp, "header-only.whl");
    writeFile(zipHeaderWheel, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const unpinnedWheelRes = runSetup(
      { ...parseArgs(["--dry-run", "--offline", "--pactree-wheel", zipHeaderWheel]), root: fakeRoot },
      { env: {}, platform: "win32", arch: "x64" },
    );
    assert.equal(unpinnedWheelRes.ok, false);
    assert.equal(unpinnedWheelRes.env.LENS_BUNDLE_PACTREE_WHEEL, undefined);
    assert.ok(unpinnedWheelRes.steps.some((s) => s.name === "pactree" && s.status === "miss" && s.detail.includes("not pinned")));

    // Matching pinned pactreeWheelSha256 passes and exports.
    const pinnedWheelSha = sha256(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    writeFile(
      path.join(fakeRoot, "nexus-version-lock.json"),
      JSON.stringify({
        schemaVersion: 1,
        lensVersion: "0.1.18",
        nexusVersion: "0.3.7",
        pythonSdk: { sourceCommit: "a".repeat(40), contentsSha256: "b".repeat(64) },
        win32X64Release: { pactreeWheelSha256: pinnedWheelSha },
        requiredBinaries: ["bin/nexus"],
        requiredComponents: ["plugins/known-bundled-digests.json"],
      }),
    );
    const pinnedWheelRes = runSetup(
      { ...parseArgs(["--dry-run", "--offline", "--pactree-wheel", zipHeaderWheel]), root: fakeRoot },
      { env: {}, platform: "win32", arch: "x64" },
    );
    assert.equal(pinnedWheelRes.env.LENS_BUNDLE_PACTREE_WHEEL, zipHeaderWheel);
    assert.ok(pinnedWheelRes.steps.some((s) => s.name === "pactree" && s.status === "ok" && s.detail.includes("sha256 verified")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("releaseBlockFor selects the matching platform lock entry", () => {
  const lock = { linuxX64Release: { sourceCommit: "l" }, win32X64Release: { sourceCommit: "w" } };
  assert.equal(releaseBlockFor(lock, "linux", "x64")?.sourceCommit, "l");
  assert.equal(releaseBlockFor(lock, "win32", "x64")?.sourceCommit, "w");
  assert.equal(releaseBlockFor(lock, "darwin", "arm64"), null);
});

test("runSetup reuses installed Lens python+pactree and matches python ABI", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-setup-reuse-"));
  try {
    const fakeRoot = path.join(tmp, "lens");
    const resources = path.join(tmp, "installed", "resources");
    const site = path.join(resources, "python", "Lib", "site-packages");
    writeFile(path.join(resources, "python", "python.exe"), "stub");
    writeFile(path.join(site, "pactree", "__init__.py"), "# ok\n");
    writeFile(path.join(resources, "nexus", "bin", "nexus.exe"), "stub");
    writeFile(path.join(resources, "nexus", "plugins", "known-bundled-digests.json"), JSON.stringify({ schemaVersion: 1, digests: { proxy: ["a".repeat(64)] } }));
    const expected = hashSiteEntries(site, ["pactree"]);

    writeFile(
      path.join(fakeRoot, "nexus-version-lock.json"),
      JSON.stringify({
        schemaVersion: 1,
        lensVersion: "0.1.18",
        nexusVersion: "0.3.7",
        pythonSdk: { sourceCommit: "a".repeat(40), contentsSha256: "b".repeat(64) },
        win32X64Release: { pactreeContentsSha256: expected },
        requiredBinaries: ["bin/nexus"],
        requiredComponents: ["plugins/known-bundled-digests.json"],
      }),
    );
    const result = runSetup(
      { ...parseArgs(["--dry-run", "--offline", "--install-venv", "--lens-resources", resources]), root: fakeRoot },
      { env: {}, platform: "win32", arch: "x64", readVersion: () => "3.13.2" },
    );
    assert.equal(result.env.LENS_BUNDLE_PYTHON_DIR, path.join(resources, "python"));
    assert.ok(result.steps.some((s) => s.name === "pactree" && s.status === "ok" && s.detail.includes("checksum: ok")));
    assert.ok(result.steps.some((s) => s.name === "venv" && s.status === "ok" && s.detail.includes("Scripts")));

    // --offline --install-venv (without --dry-run) must fail closed without invoking uv.
    const offlineBlocked = runSetup(
      { ...parseArgs(["--offline", "--install-venv", "--lens-resources", resources]), root: fakeRoot },
      { env: { PATH: "" }, platform: "win32", arch: "x64", readVersion: () => "3.13.2" },
    );
    assert.equal(offlineBlocked.ok, false);
    assert.ok(offlineBlocked.steps.some((s) => s.name === "venv" && s.status === "miss" && s.detail.includes("--offline")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("inspectNexusRuntime accepts primary and acceptedReleases checksums and binary pins without SHA256SUMS", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-setup-accepted-"));
  try {
    const rt = path.join(tmp, "nexus");
    const baseLock = buildCompleteWin32Runtime(rt);
    const prevBin = "prev-nexus-bin";
    const prevSumsText = [
      `${sha256(prevBin)}  bin/nexus.exe`,
      `${sha256("identities-bin")}  bin/nexus-identities.exe`,
      `${sha256("mcp-hub-bin")}  bin/nexus-mcp-hub.exe`,
    ].join("\n") + "\n";
    const lock = {
      ...baseLock,
      win32X64Release: {
        ...baseLock.win32X64Release,
        binarySha256: {
          "bin/nexus.exe": sha256("nexus-bin"),
          "bin/nexus-identities.exe": sha256("identities-bin"),
          "bin/nexus-mcp-hub.exe": sha256("mcp-hub-bin"),
        },
        acceptedReleases: [
          {
            sourceCommit: "1".repeat(40),
            checksumsSha256: sha256(prevSumsText),
            acpChecksumsSha256: baseLock.win32X64Release.acpChecksumsSha256,
            acpManifestSha256: baseLock.win32X64Release.acpManifestSha256,
            binarySha256: {
              "bin/nexus.exe": sha256(prevBin),
              "bin/nexus-identities.exe": sha256("identities-bin"),
              "bin/nexus-mcp-hub.exe": sha256("mcp-hub-bin"),
            },
          },
        ],
      },
    };

    // Primary release passes with SHA256SUMS.
    assert.equal(inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" }).ok, true);

    // Accepted previous release passes with its SHA256SUMS and binary.
    writeFile(path.join(rt, "bin", "nexus.exe"), prevBin);
    writeFile(path.join(rt, "SHA256SUMS"), prevSumsText);
    assert.equal(inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" }).ok, true);

    // Unknown SHA256SUMS still fails closed.
    writeFile(path.join(rt, "SHA256SUMS"), `${"f".repeat(64)}  bin/nexus.exe\n`);
    const badSums = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(badSums.ok, false);
    assert.ok(badSums.checksumStatus.startsWith("mismatch:"));

    // Installed-bundle layout (no SHA256SUMS) passes for both accepted and primary binaries when acp/SHA256SUMS matches.
    fs.rmSync(path.join(rt, "SHA256SUMS"));
    assert.equal(inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" }).ok, true);
    writeFile(path.join(rt, "bin", "nexus.exe"), "nexus-bin");
    assert.equal(inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" }).ok, true);

    // Tampered binary without SHA256SUMS fails closed.
    writeFile(path.join(rt, "bin", "nexus.exe"), "tampered");
    const badNoSums = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(badNoSums.ok, false);
    assert.ok(badNoSums.badHashes.some((h) => h.startsWith("bin/nexus.exe")));

    // Missing acp/SHA256SUMS without SHA256SUMS fails closed.
    writeFile(path.join(rt, "bin", "nexus.exe"), "nexus-bin");
    const savedAcpSums = fs.readFileSync(path.join(rt, "acp", "SHA256SUMS"), "utf8");
    fs.rmSync(path.join(rt, "acp", "SHA256SUMS"));
    const badAcp = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(badAcp.ok, false);
    assert.ok(badAcp.badHashes.includes("acp/SHA256SUMS(missing)"));

    // Installed-bundle layout rejects tampered acp/manifest.json (e.g. trailing newline).
    writeFile(path.join(rt, "acp", "SHA256SUMS"), savedAcpSums);
    writeFile(path.join(rt, "acp", "manifest.json"), "{\"acp\":true}\n");
    const badManifest = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(badManifest.ok, false);
    assert.ok(badManifest.badHashes.some((h) => h.startsWith("acp/manifest.json")));

    // Installed-bundle layout rejects tampered listed ACP payload (claude-agent-acp.mjs).
    writeFile(path.join(rt, "acp", "manifest.json"), "{\"acp\":true}");
    writeFile(path.join(rt, "acp", "bin", "claude-agent-acp.mjs"), "// tampered");
    const badAcpBin = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(badAcpBin.ok, false);
    assert.ok(badAcpBin.badHashes.some((h) => h.startsWith("acp/bin/claude-agent-acp.mjs")));

    // Installed-bundle layout rejects missing listed ACP payload.
    fs.rmSync(path.join(rt, "acp", "bin", "claude-agent-acp.mjs"));
    const missingAcpBin = inspectNexusRuntime(rt, lock, { platform: "win32", arch: "x64" });
    assert.equal(missingAcpBin.ok, false);
    assert.ok(missingAcpBin.badHashes.includes("acp/bin/claude-agent-acp.mjs(missing)"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("nexus-version-lock.json pins complete Windows checksums for lensVersion", () => {
  const lock = JSON.parse(fs.readFileSync(new URL("../nexus-version-lock.json", import.meta.url), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const release = releaseBlockFor(lock, "win32", "x64");
  assert.ok(release, "missing win32X64Release in nexus-version-lock.json");
  assert.equal(lock.lensVersion, pkg.version, "nexus-version-lock.json lensVersion must match package.json version");
  assert.equal(
    release.lensVersion,
    lock.lensVersion,
    "win32X64Release.lensVersion must match lensVersion; update Windows checksums with every release",
  );
  assert.match(release.sourceCommit ?? "", /^[0-9a-f]{40}$/);
  for (const key of ["checksumsSha256", "acpChecksumsSha256", "acpManifestSha256", "pactreeContentsSha256"]) {
    assert.match(release[key] ?? "", /^[0-9a-f]{64}$/, `win32X64Release.${key} must be a 64-char SHA-256`);
  }
  const acceptedInstallerHashes = new Set();
  for (const prior of release.acceptedReleases ?? []) {
    assert.match(
      prior.installerSha256 ?? "",
      /^[0-9a-f]{64}$/,
      `win32X64Release.acceptedReleases[${prior.lensVersion ?? "?"}].installerSha256 must be a 64-char SHA-256`,
    );
    acceptedInstallerHashes.add(prior.installerSha256);
  }
  if (release.installerSha256 !== null) {
    assert.match(
      release.installerSha256 ?? "",
      /^[0-9a-f]{64}$/,
      "win32X64Release.installerSha256 must be null (before installer build) or a 64-char SHA-256",
    );
    assert.equal(
      acceptedInstallerHashes.has(release.installerSha256),
      false,
      "win32X64Release.installerSha256 must not reuse an installerSha256 from acceptedReleases",
    );
  }
  assert.match(release.pactreePythonAbi ?? "", /^\d+\.\d+$/);
  for (const bin of lock.requiredBinaries ?? []) {
    const winBin = bin.endsWith(".exe") ? bin : `${bin}.exe`;
    assert.match(
      release.binarySha256?.[winBin] ?? "",
      /^[0-9a-f]{64}$/,
      `win32X64Release.binarySha256 missing 64-char SHA-256 for ${winBin}`,
    );
  }
});

function findNativePython() {
  const candidates = process.platform === "win32" ? ["python", "python3", "py"] : ["python3", "python"];
  if (process.env.LENS_BUNDLE_PYTHON_DIR?.trim()) {
    const dir = path.resolve(process.env.LENS_BUNDLE_PYTHON_DIR.trim());
    candidates.push(process.platform === "win32" ? path.join(dir, "python.exe") : path.join(dir, "bin", "python3"));
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, "AppData", "Local") : "");
    if (localAppData) {
      candidates.push(path.join(localAppData, "Programs", "Egregore Lens", "resources", "python", "python.exe"));
    }
  }
  for (const cmd of candidates) {
    const args = cmd === "py" ? ["-3", "-I", "-B", "-c", "import sys; print(sys.executable)"] : ["-I", "-B", "-c", "import sys; print(sys.executable)"];
    const res = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
    if (res.status === 0) {
      const exe = (res.stdout || "").trim();
      if (exe && fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

test("runSetup and stageNexusSdk verify sibling egregore-nexus HEAD sdk/python by content hash without hint commit", async () => {
  const hostPy = findNativePython();
  assert.ok(hostPy, "native Python interpreter is required for SDK content-hash test");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-sdk-content-"));
  try {
    const fakeRoot = path.join(tmp, "egregore-lens");
    const fakeNexus = path.join(tmp, "egregore-nexus");
    const pyDir = process.platform === "win32" ? path.dirname(hostPy) : path.join(tmp, "py");
    if (process.platform !== "win32") {
      const pyBin = path.join(pyDir, "bin", "python3");
      fs.mkdirSync(path.dirname(pyBin), { recursive: true });
      fs.symlinkSync(hostPy, pyBin);
    }
    writeFile(path.join(fakeNexus, "sdk", "python", "src", "egregore", "nexus", "__init__.py"), "# sdk\n");
    writeFile(path.join(fakeNexus, "sdk", "python", "LICENSE"), "MIT\n");

    execFileSync("git", ["init", "-q", fakeNexus]);
    execFileSync("git", ["-C", fakeNexus, "config", "user.email", "test@example.test"]);
    execFileSync("git", ["-C", fakeNexus, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", fakeNexus, "add", "."]);
    execFileSync("git", ["-C", fakeNexus, "commit", "-q", "-m", "squashed public sync"]);
    // Simulate Git for Windows default: archives must still keep committed LF bytes.
    execFileSync("git", ["-C", fakeNexus, "config", "core.autocrlf", "true"]);

    // Compute actual contentsSha256 via native Python using raw committed LF bytes.
    const tmpZip = path.join(tmp, "expected.zip");
    execFileSync("git", ["-C", fakeNexus, "-c", "core.autocrlf=false", "archive", "--format=zip", "-0", "-o", tmpZip, "HEAD", "sdk/python/src", "sdk/python/LICENSE"]);
    const expectedSha = execFileSync(
      hostPy,
      [
        "-I",
        "-B",
        "-c",
        "import hashlib,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); h=hashlib.sha256(); [h.update(n.encode()+b'\\0'+hashlib.sha256(z.read(n)).digest()) for n in sorted(x for x in z.namelist() if not x.endswith('/'))]; print(h.hexdigest())",
        tmpZip,
      ],
      { encoding: "utf8" },
    ).trim();

    const hintCommit = "f".repeat(40);
    const lockObj = {
      schemaVersion: 1,
      lensVersion: "0.1.19",
      nexusVersion: "0.3.7",
      linuxX64Release: { sourceCommit: hintCommit },
      pythonSdk: {
        sourceCommit: hintCommit,
        contentsSha256: "0".repeat(64),
        acceptedContentsSha256: [expectedSha],
      },
      requiredBinaries: ["bin/nexus"],
      requiredComponents: ["plugins/known-bundled-digests.json"],
    };
    const lockPath = path.join(fakeRoot, "nexus-version-lock.json");
    writeFile(lockPath, JSON.stringify(lockObj));

    const okRes = runSetup(
      { ...parseArgs(["--dry-run", "--python-dir", pyDir]), root: fakeRoot },
      { env: {}, platform: process.platform, arch: "x64", readVersion: () => "3.13.2" },
    );
    assert.ok(
      okRes.steps.some((s) => s.name === "nexus-sdk" && s.status === "ok" && s.detail.includes("HEAD")),
      JSON.stringify(okRes.steps),
    );

    // End-to-end: bundle-electron-python.mjs stageNexusSdk (no ZIP) + stage-nexus-sdk.py
    // accept the public HEAD archive via acceptedContentsSha256 without the hint commit.
    const stageSrc = fileURLToPath(new URL("./stage-nexus-sdk.py", import.meta.url));
    fs.mkdirSync(path.join(fakeRoot, "scripts"), { recursive: true });
    fs.copyFileSync(stageSrc, path.join(fakeRoot, "scripts", "stage-nexus-sdk.py"));
    const destOk = path.join(tmp, "bundle-ok");
    const siteDir =
      process.platform === "win32"
        ? path.join(destOk, "Lib", "site-packages")
        : path.join(destOk, "lib", "python3.13", "site-packages");
    fs.mkdirSync(siteDir, { recursive: true });
    // Even if destination already had a stale egregore/nexus copy (e.g. from installed Lens),
    // stageNexusSdk removes it before running stage-nexus-sdk.py so there is no FileExistsError.
    writeFile(path.join(siteDir, "egregore", "nexus", "stale.py"), "# stale\n");
    await stageNexusSdk({ root: fakeRoot, env: {}, pythonBin: hostPy, destDir: destOk });
    assert.ok(fs.existsSync(path.join(siteDir, "egregore", "nexus", "__init__.py")));
    assert.ok(fs.existsSync(path.join(siteDir, "egregore", "nexus", "LICENSE")));
    assert.equal(fs.existsSync(path.join(siteDir, "egregore", "nexus", "stale.py")), false);

    // Tamper sdk/python content -> setup-dev.mjs, stageNexusSdk, and stage-nexus-sdk.py all fail closed.
    writeFile(path.join(fakeNexus, "sdk", "python", "src", "egregore", "nexus", "__init__.py"), "# tampered\n");
    execFileSync("git", ["-C", fakeNexus, "add", "."]);
    execFileSync("git", ["-C", fakeNexus, "commit", "-q", "-m", "changed sdk"]);
    const badRes = runSetup(
      { ...parseArgs(["--dry-run", "--python-dir", pyDir]), root: fakeRoot },
      { env: {}, platform: process.platform, arch: "x64", readVersion: () => "3.13.2" },
    );
    const sdkStep = badRes.steps.find((s) => s.name === "nexus-sdk");
    assert.equal(sdkStep?.status, "miss");
    assert.match(sdkStep?.detail ?? "", /Nexus 0\.3\.7/);
    assert.match(sdkStep?.detail ?? "", /egregore-io\/egregore-nexus/);

    const destBad = path.join(tmp, "bundle-bad");
    const siteBad =
      process.platform === "win32"
        ? path.join(destBad, "Lib", "site-packages")
        : path.join(destBad, "lib", "python3.13", "site-packages");
    fs.mkdirSync(siteBad, { recursive: true });
    await assert.rejects(
      () => stageNexusSdk({ root: fakeRoot, env: {}, pythonBin: hostPy, destDir: destBad }),
      /Wrong Nexus SDK contents/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("filterPactreeRequirementLines handles wheel, sibling checkout, preinstalled pactree, and missing source", async () => {
  const req = "anyio==4.0.0\n../pactree-py\n";
  assert.deepEqual(
    await filterPactreeRequirementLines(req, {
      root: "/work/egregore-lens",
      pactreeWheel: "/wheels/pactree.whl",
      pathExists: async () => false,
    }),
    ["anyio==4.0.0", "/wheels/pactree.whl", ""],
  );
  assert.deepEqual(
    await filterPactreeRequirementLines(req, {
      root: "/work/egregore-lens",
      hasPreinstalledPactree: true,
      pathExists: async () => false,
    }),
    ["anyio==4.0.0", ""],
  );
  await assert.rejects(
    () =>
      filterPactreeRequirementLines(req, {
        root: "/work/egregore-lens",
        hasPreinstalledPactree: false,
        pathExists: async () => false,
      }),
    /Missing pactree source/,
  );
});

test("copyStandalonePython excludes site-packages/egregore/nexus and verifyPreinstalledPactree enforces lock checksum", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-bundle-verify-"));
  try {
    const srcPy = path.join(tmp, "src-py");
    const dstPy = path.join(tmp, "dst-py");
    const fakeRoot = path.join(tmp, "lens");
    const srcSite = path.join(srcPy, "Lib", "site-packages");
    writeFile(path.join(srcSite, "egregore", "nexus", "old.py"), "# old\n");
    writeFile(path.join(srcSite, "pactree", "__init__.py"), "# pactree\n");

    await copyStandalonePython({ sourceDir: srcPy, destDir: dstPy });
    const dstSite = path.join(dstPy, "Lib", "site-packages");
    assert.equal(fs.existsSync(path.join(dstSite, "egregore", "nexus", "old.py")), false);
    assert.equal(fs.existsSync(path.join(dstSite, "pactree", "__init__.py")), true);

    const expectedSha = hashSiteEntries(dstSite, ["pactree"]);
    writeFile(
      path.join(fakeRoot, "nexus-version-lock.json"),
      JSON.stringify({
        win32X64Release: { pactreeContentsSha256: expectedSha },
      }),
    );
    const ok = await verifyPreinstalledPactree(dstPy, fakeRoot, { platform: "win32", arch: "x64" });
    assert.equal(ok.ok, true);

    writeFile(path.join(dstSite, "pactree", "__init__.py"), "# tampered\n");
    const bad = await verifyPreinstalledPactree(dstPy, fakeRoot, { platform: "win32", arch: "x64" });
    assert.equal(bad.ok, false);
    assert.match(bad.checksumStatus, /^mismatch:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildSmokeCheckRetryCommand and formatSmokeCheckFailure safely encode spaces, quotes, and apostrophes", () => {
  const tricky = {
    pythonBin: "C:\\Lens Test\\python's \"bin\"\\python.exe",
    destDir: "/tmp/o'brien lens/resources/python",
    appDir: "C:\\Users\\A User\\o'app",
  };
  const retry = buildSmokeCheckRetryCommand(tricky);
  assert.match(retry, /^node scripts\/bundle-electron-python\.mjs --verify-python [A-Za-z0-9_-]+$/);
  const encoded = retry.split(" ").at(-1);
  assert.deepEqual(decodeSmokeCheckRetryArg(encoded), tricky);

  // Executing the generated CLI command actually parses the payload and runs verifyBundledPythonImports.
  const cliScript = fileURLToPath(new URL("./bundle-electron-python.mjs", import.meta.url));
  const res = spawnSync(process.execPath, [cliScript, "--verify-python", encoded], { encoding: "utf8" });
  assert.notEqual(res.status, 0);
  assert.doesNotMatch(res.stderr, /Invalid --verify-python payload|Unexpected token/i);

  const timeoutMsg = formatSmokeCheckFailure(
    { status: null, signal: null, error: Object.assign(new Error("spawnSync python.exe ETIMEDOUT"), { code: "ETIMEDOUT" }), stderr: "", stdout: "" },
    { timeoutMs: 180_000, retryCommand: retry },
  );
  assert.match(timeoutMsg, /timed out after 180 s/);
  assert.match(timeoutMsg, /Defender scans newly unpacked Python files/);
  assert.ok(timeoutMsg.includes(retry));
  assert.doesNotMatch(timeoutMsg, /exit null/i);
  assert.doesNotMatch(timeoutMsg, /turn off|disable/i);

  const nullStatusMsg = formatSmokeCheckFailure({ status: null, signal: null, stderr: "", stdout: "" });
  assert.doesNotMatch(nullStatusMsg, /exit null/i);
  assert.match(nullStatusMsg, /unknown failure/);
});

test("runSetup --dry-run --offline reports missing prerequisites cleanly without mutating disk", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-setup-dry-"));
  try {
    const fakeRoot = path.join(tmp, "lens");
    writeFile(
      path.join(fakeRoot, "nexus-version-lock.json"),
      JSON.stringify({
        schemaVersion: 1,
        lensVersion: "0.1.18",
        nexusVersion: "0.3.7",
        pythonSdk: { sourceCommit: "a".repeat(40), contentsSha256: "b".repeat(64) },
        requiredBinaries: ["bin/nexus"],
        requiredComponents: ["plugins/known-bundled-digests.json"],
      }),
    );
    const result = runSetup(
      { ...parseArgs(["--dry-run", "--offline"]), root: fakeRoot },
      { env: {}, platform: "linux", arch: "x64" },
    );
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(path.join(fakeRoot, ".cache")), false);
    assert.ok(result.steps.some((s) => s.name === "node" && s.status === "ok"));
    assert.ok(result.steps.some((s) => s.name === "pactree" && s.status === "miss"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runSetup fetches locked commit in shallow sibling egregore-nexus clone and reports missing commit offline", () => {
  const hostPy = findNativePython();
  assert.ok(hostPy, "native Python interpreter is required");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-sdk-shallow-"));
  try {
    const upstream = path.join(tmp, "upstream-nexus");
    const fakeRoot = path.join(tmp, "egregore-lens");
    const siblingNexus = path.join(tmp, "egregore-nexus");
    const pyDir = process.platform === "win32" ? path.dirname(hostPy) : path.join(tmp, "py");
    if (process.platform !== "win32") {
      const pyBin = path.join(pyDir, "bin", "python3");
      fs.mkdirSync(path.dirname(pyBin), { recursive: true });
      fs.symlinkSync(hostPy, pyBin);
    }

    // Create upstream repo with locked commit followed by a newer commit that changes sdk/python.
    writeFile(path.join(upstream, "sdk", "python", "src", "egregore", "nexus", "__init__.py"), "# locked\n");
    writeFile(path.join(upstream, "sdk", "python", "src", "egregore", "nexus", "program.py"), "def connect_program_sync(): pass\n");
    writeFile(path.join(upstream, "sdk", "python", "LICENSE"), "MIT\n");
    execFileSync("git", ["init", "-q", upstream]);
    execFileSync("git", ["-C", upstream, "config", "user.email", "test@example.test"]);
    execFileSync("git", ["-C", upstream, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", upstream, "config", "uploadpack.allowAnySHA1InWant", "true"]);
    execFileSync("git", ["-C", upstream, "add", "."]);
    execFileSync("git", ["-C", upstream, "commit", "-q", "-m", "locked sdk"]);
    const lockedCommit = execFileSync("git", ["-C", upstream, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const tmpZip = path.join(tmp, "locked.zip");
    execFileSync("git", ["-C", upstream, "-c", "core.autocrlf=false", "archive", "--format=zip", "-0", "-o", tmpZip, lockedCommit, "sdk/python/src", "sdk/python/LICENSE"]);
    const expectedSha = execFileSync(
      hostPy,
      [
        "-I",
        "-B",
        "-c",
        "import hashlib,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); h=hashlib.sha256(); [h.update(n.encode()+b'\\0'+hashlib.sha256(z.read(n)).digest()) for n in sorted(x for x in z.namelist() if not x.endswith('/'))]; print(h.hexdigest())",
        tmpZip,
      ],
      { encoding: "utf8" },
    ).trim();

    writeFile(path.join(upstream, "sdk", "python", "src", "egregore", "nexus", "job_runner.py"), "# newer\n");
    execFileSync("git", ["-C", upstream, "add", "."]);
    execFileSync("git", ["-C", upstream, "commit", "-q", "-m", "newer sdk"]);

    // Shallow --depth 1 clone via file:// omits lockedCommit locally.
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${upstream}`, siblingNexus]);
    const hasLockedBefore = execFileSync(
      "git",
      ["-C", siblingNexus, "rev-list", "--count", "HEAD"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(hasLockedBefore, "1");

    writeFile(
      path.join(fakeRoot, "nexus-version-lock.json"),
      JSON.stringify({
        schemaVersion: 1,
        lensVersion: "0.1.20",
        nexusVersion: "0.3.9",
        linuxX64Release: { sourceCommit: lockedCommit },
        pythonSdk: { sourceCommit: lockedCommit, contentsSha256: expectedSha },
        requiredBinaries: ["bin/nexus"],
        requiredComponents: ["plugins/known-bundled-digests.json"],
      }),
    );

    // Offline shallow clone fails closed with a single clear sentence naming the missing commit.
    const offlineRes = runSetup(
      { ...parseArgs(["--offline", "--python-dir", pyDir]), root: fakeRoot },
      { env: {}, platform: process.platform, arch: "x64", readVersion: () => "3.13.2" },
    );
    const offlineSdk = offlineRes.steps.find((s) => s.name === "nexus-sdk");
    assert.equal(offlineSdk?.status, "miss");
    assert.ok(offlineSdk?.detail.includes(lockedCommit.slice(0, 9)));
    assert.match(offlineSdk?.detail ?? "", /offline mode prevented fetching it/);

    // Online shallow clone fetches ONLY the locked commit, verifies contentsSha256, and caches the archive.
    const onlineRes = runSetup(
      { ...parseArgs(["--python-dir", pyDir]), root: fakeRoot },
      { env: {}, platform: process.platform, arch: "x64", readVersion: () => "3.13.2" },
    );
    const onlineSdk = onlineRes.steps.find((s) => s.name === "nexus-sdk");
    assert.equal(onlineSdk?.status, "ok", JSON.stringify(onlineRes.steps));
    assert.ok(onlineRes.env.LENS_BUNDLE_NEXUS_SDK_ZIP?.endsWith("nexus-sdk.zip"));
    assert.ok(fs.existsSync(onlineRes.env.LENS_BUNDLE_NEXUS_SDK_ZIP));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runSetup downloads public Nexus SDK when no sibling checkout exists and stages into venv site-packages", () => {
  const hostPy = findNativePython();
  assert.ok(hostPy, "native Python interpreter is required");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-sdk-public-"));
  try {
    const fakeRoot = path.join(tmp, "egregore-lens");
    const pyDir = process.platform === "win32" ? path.dirname(hostPy) : path.join(tmp, "py");
    if (process.platform !== "win32") {
      const pyBin = path.join(pyDir, "bin", "python3");
      fs.mkdirSync(path.dirname(pyBin), { recursive: true });
      fs.symlinkSync(hostPy, pyBin);
    }

    // Build a valid SDK zip matching stage-nexus-sdk.py's exact structure.
    const fixtureZip = path.join(tmp, "fixture-sdk.zip");
    execFileSync(
      hostPy,
      [
        "-I",
        "-B",
        "-c",
        [
          "import sys, zipfile",
          "with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_STORED) as z:",
          "    z.writestr('sdk/python/LICENSE', 'MIT\\n')",
          "    z.writestr('sdk/python/src/egregore/nexus/__init__.py', '# init\\n')",
          "    z.writestr('sdk/python/src/egregore/nexus/program.py', 'MARKER = 1\\n')",
        ].join("\n"),
        fixtureZip,
      ],
    );
    const expectedSha = execFileSync(
      hostPy,
      [
        "-I",
        "-B",
        "-c",
        "import hashlib,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); h=hashlib.sha256(); [h.update(n.encode()+b'\\0'+hashlib.sha256(z.read(n)).digest()) for n in sorted(x for x in z.namelist() if not x.endswith('/'))]; print(h.hexdigest())",
        fixtureZip,
      ],
      { encoding: "utf8" },
    ).trim();

    const commit = "a".repeat(40);
    const lockPath = path.join(fakeRoot, "nexus-version-lock.json");
    writeFile(
      lockPath,
      JSON.stringify({
        schemaVersion: 1,
        lensVersion: "0.1.20",
        nexusVersion: "0.3.9",
        linuxX64Release: { sourceCommit: commit },
        pythonSdk: { sourceCommit: commit, contentsSha256: expectedSha },
        requiredBinaries: ["bin/nexus"],
        requiredComponents: ["plugins/known-bundled-digests.json"],
      }),
    );
    const stageSrc = fileURLToPath(new URL("./stage-nexus-sdk.py", import.meta.url));
    fs.mkdirSync(path.join(fakeRoot, "scripts"), { recursive: true });
    fs.copyFileSync(stageSrc, path.join(fakeRoot, "scripts", "stage-nexus-sdk.py"));

    // Stranger clone (no sibling ../egregore-nexus) invokes fetchPublicSdk and verifies contentsSha256.
    let fetchCalls = 0;
    const res = runSetup(
      { ...parseArgs(["--python-dir", pyDir]), root: fakeRoot },
      {
        env: {},
        platform: process.platform,
        arch: "x64",
        readVersion: () => "3.13.2",
        fetchPublicSdk: (_py, gotCommit, outPath) => {
          fetchCalls += 1;
          assert.equal(gotCommit, commit);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.copyFileSync(fixtureZip, outPath);
          return { ok: true, actual: expectedSha };
        },
      },
    );
    assert.equal(fetchCalls, 1);
    const sdkStep = res.steps.find((s) => s.name === "nexus-sdk");
    assert.equal(sdkStep?.status, "ok", JSON.stringify(res.steps));
    const cachedZip = res.env.LENS_BUNDLE_NEXUS_SDK_ZIP;
    assert.ok(cachedZip && fs.existsSync(cachedZip));

    // stageNexusSdkIntoVenv replaces any stale copy and installs egregore.nexus.program cleanly.
    const fakeSite = path.join(tmp, "venv-site");
    writeFile(path.join(fakeSite, "egregore", "nexus", "stale.py"), "# stale\n");
    const staged = stageNexusSdkIntoVenv(
      hostPy,
      path.join(fakeRoot, "scripts", "stage-nexus-sdk.py"),
      cachedZip,
      lockPath,
      fakeSite,
    );
    assert.equal(staged.ok, true, JSON.stringify(staged));
    assert.ok(fs.existsSync(path.join(fakeSite, "egregore", "nexus", "program.py")));
    assert.equal(fs.existsSync(path.join(fakeSite, "egregore", "nexus", "stale.py")), false);

    // Failed public download reports a single clear sentence naming the missing commit.
    fs.rmSync(cachedZip, { force: true });
    const failRes = runSetup(
      { ...parseArgs(["--python-dir", pyDir]), root: fakeRoot },
      {
        env: {},
        platform: process.platform,
        arch: "x64",
        readVersion: () => "3.13.2",
        fetchPublicSdk: () => ({ ok: false, error: "HTTP 503" }),
      },
    );
    const failStep = failRes.steps.find((s) => s.name === "nexus-sdk");
    assert.equal(failStep?.status, "miss");
    assert.ok(failStep?.detail.includes(commit.slice(0, 9)));
    assert.match(failStep?.detail ?? "", /HTTP 503/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
