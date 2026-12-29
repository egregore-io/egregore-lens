#!/usr/bin/env node
/**
 * Find, fetch, and verify external development and packaging prerequisites
 * for Egregore Lens on Windows and Linux.
 *
 * Uses only Node.js built-ins. Supports --help and --dry-run without side effects.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_MANAGED_PYTHON = "3.13";
const MIN_NODE_MAJOR = 20;
const MIN_PYTHON_MINOR = 11;

export function parseArgs(argv) {
  const opts = {
    help: false,
    dryRun: false,
    offline: false,
    json: false,
    installVenv: false,
    root: null,
    lensResources: null,
    nexusDir: null,
    nexusSdkZip: null,
    pythonDir: null,
    pactreeWheel: null,
    allowMissingPact: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--offline") opts.offline = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--install-venv") opts.installVenv = true;
    else if (arg === "--allow-missing-pact") opts.allowMissingPact = true;
    else if (arg === "--root") opts.root = path.resolve(next());
    else if (arg === "--lens-resources") opts.lensResources = path.resolve(next());
    else if (arg === "--nexus-dir") opts.nexusDir = path.resolve(next());
    else if (arg === "--nexus-sdk-zip") opts.nexusSdkZip = path.resolve(next());
    else if (arg === "--python-dir") opts.pythonDir = path.resolve(next());
    else if (arg === "--pactree-wheel") opts.pactreeWheel = path.resolve(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

export function usageText() {
  return [
    "Usage: node scripts/setup-dev.mjs [options]",
    "",
    "Find, fetch, and verify Node.js, Python 3.11+, the Nexus Python SDK archive,",
    "the Nexus runtime (including an installed Lens resources/nexus folder),",
    "pactree (from sibling ../pactree-py, a wheel, or installed Lens resources/python),",
    "and (on Windows) NSIS makensis.exe against nexus-version-lock.json.",
    "",
    "Options:",
    "  --dry-run               Report what would be found or fetched without modifying disk",
    "  --offline               Do not run downloads or installs",
    "  --install-venv          Create .venv using the matched Python and copy verified pactree*",
    "                          plus dependencies exported without the ../pactree-py editable path",
    "  --json                  Emit machine-readable JSON summary",
    "  --root <dir>            Lens repository root (default: parent of scripts/)",
    "  --lens-resources <dir>  Installed Lens resources directory (contains nexus/ and python/)",
    "  --nexus-dir <dir>       Explicit Nexus runtime directory",
    "  --nexus-sdk-zip <zip>   Explicit Nexus Python SDK zip archive",
    "  --python-dir <dir>      Explicit relocatable Python 3.11+ directory",
    "  --pactree-wheel <whl>   Explicit prebuilt pactree wheel",
    "  --allow-missing-pact    Allow omitting the pact plugin (Windows only)",
    "  -h, --help              Show this help text and exit",
  ].join("\n");
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

export function gatewayLibsqlPackageFor(platform = process.platform, arch = process.arch) {
  if (platform === "linux" && arch === "x64") return "@libsql/linux-x64-gnu";
  if (platform === "linux" && arch === "arm64") return "@libsql/linux-arm64-gnu";
  if (platform === "darwin" && arch === "x64") return "@libsql/darwin-x64";
  if (platform === "darwin" && arch === "arm64") return "@libsql/darwin-arm64";
  if (platform === "win32" && arch === "x64") return "@libsql/win32-x64-msvc";
  return null;
}

export function platformBinaryRelPath(relPath, platform = process.platform) {
  if (platform !== "win32") return relPath;
  if (/\.(?:exe|cmd|bat|mjs|cjs|js)$/i.test(relPath)) return relPath;
  return `${relPath}.exe`;
}

export function releaseBlockFor(lock, platform = process.platform, arch = process.arch) {
  if (platform === "win32" && arch === "x64") return lock.win32X64Release ?? null;
  if (platform === "linux" && arch === "x64") return lock.linuxX64Release ?? null;
  return null;
}

export function releaseCandidates(release) {
  if (!release) return [];
  const extra = Array.isArray(release.acceptedReleases) ? release.acceptedReleases.filter(Boolean) : [];
  return [release, ...extra];
}

export function candidateLensResourcesDirs({ env = process.env, platform = process.platform, explicit = null, nexusDir = null }) {
  const list = [];
  const push = (dir, source) => {
    if (!dir || !String(dir).trim()) return;
    list.push({ dir: path.resolve(String(dir).trim()), source });
  };
  push(explicit, "flag:lens-resources");
  if (nexusDir && path.basename(nexusDir).toLowerCase() === "nexus") {
    push(path.dirname(nexusDir), "derived-from-nexus-dir");
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, "AppData", "Local") : "");
    if (localAppData) {
      push(path.join(localAppData, "Programs", "Egregore Lens", "resources"), "installed-lens");
    }
  }
  return list;
}

export function candidateNexusDirs({ root, env = process.env, platform = process.platform, explicit = null, lensResources = null }) {
  const list = [];
  const push = (dir, source) => {
    if (!dir || !String(dir).trim()) return;
    list.push({ dir: path.resolve(String(dir).trim()), source });
  };
  push(explicit, "flag");
  push(env.LENS_BUNDLE_NEXUS_DIR, "env:LENS_BUNDLE_NEXUS_DIR");
  if (lensResources) push(path.join(lensResources, "nexus"), "flag:lens-resources");
  push(path.join(root, "..", "egregore-nexus", "dist-runtime"), "sibling:egregore-nexus/dist-runtime");
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, "AppData", "Local") : "");
    if (localAppData) {
      push(path.join(localAppData, "Programs", "Egregore Lens", "resources", "nexus"), "installed-lens");
    }
  } else {
    const home = env.HOME || "";
    if (home) {
      push(path.join(home, ".local", "state", "nexus", "current", "runtime"), "installed-nexus");
    }
  }
  return list;
}

export function resolvePythonBin(dir, platform = process.platform) {
  return platform === "win32"
    ? path.join(dir, "python.exe")
    : path.join(dir, "bin", "python3");
}

export function resolveVenvPythonBin(venvDir, platform = process.platform) {
  return platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python3");
}

export function parsePythonVersion(raw) {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(raw || "").trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0), text: m[0] };
}

export function isRelocatablePythonRoot(dir, platform = process.platform) {
  if (!dir || !fs.existsSync(dir)) return { ok: false, reason: "missing directory" };
  let resolvedRoot = dir;
  try {
    resolvedRoot = fs.realpathSync(dir);
  } catch {
    return { ok: false, reason: "unresolvable path" };
  }
  if (
    resolvedRoot === "/" ||
    resolvedRoot === "/usr" ||
    resolvedRoot === "/usr/local" ||
    (platform === "win32" && /^c:\\windows(?:\\|$)/i.test(resolvedRoot))
  ) {
    return { ok: false, reason: `non-relocatable system Python prefix ${resolvedRoot}` };
  }
  if (platform === "win32" && !fs.existsSync(path.join(resolvedRoot, "Lib"))) {
    return { ok: false, reason: `missing bundled Lib stdlib directory under ${resolvedRoot}` };
  }
  return { ok: true, resolvedRoot };
}

export function validatePythonCandidate(
  dir,
  { platform = process.platform, env = process.env, readVersion = readPythonVersion } = {},
) {
  const reloc = isRelocatablePythonRoot(dir, platform);
  if (!reloc.ok) return { ok: false, reason: reloc.reason, pythonBin: null, version: null };
  const pythonBin = resolvePythonBin(reloc.resolvedRoot, platform);
  if (!fs.existsSync(pythonBin)) {
    return { ok: false, reason: `missing executable ${pythonBin}`, pythonBin: null, version: null };
  }
  const rawVer = readVersion(pythonBin, env);
  const parsed = parsePythonVersion(rawVer);
  if (!parsed) {
    return { ok: false, reason: `could not read Python version from ${pythonBin}`, pythonBin, version: null };
  }
  if (parsed.major < 3 || (parsed.major === 3 && parsed.minor < MIN_PYTHON_MINOR)) {
    return {
      ok: false,
      reason: `Python ${parsed.text} at ${pythonBin} is older than required 3.${MIN_PYTHON_MINOR}+`,
      pythonBin,
      version: parsed.text,
    };
  }
  return { ok: true, reason: null, pythonDir: reloc.resolvedRoot, pythonBin, version: parsed.text };
}

export function findSitePackagesDir(pythonDir, platform = process.platform) {
  if (platform === "win32") {
    const winSite = path.join(pythonDir, "Lib", "site-packages");
    return fs.existsSync(winSite) ? winSite : null;
  }
  const libDir = path.join(pythonDir, "lib");
  if (!fs.existsSync(libDir)) return null;
  const pyDirs = fs
    .readdirSync(libDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^python\d+\.\d+$/.test(d.name))
    .map((d) => d.name)
    .sort();
  for (const name of pyDirs) {
    const site = path.join(libDir, name, "site-packages");
    if (fs.existsSync(site)) return site;
  }
  return null;
}

export function findPactreeEntries(siteDir) {
  if (!siteDir || !fs.existsSync(siteDir)) return [];
  return fs
    .readdirSync(siteDir)
    .filter((name) => name.toLowerCase().startsWith("pactree"))
    .sort();
}

export function hashSiteEntries(siteDir, entryNames) {
  const files = [];
  function walk(absPath, relPrefix) {
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(absPath).sort()) {
        if (child === "__pycache__") continue;
        walk(path.join(absPath, child), `${relPrefix}/${child}`);
      }
    } else if (stat.isFile()) {
      files.push({ absPath, rel: relPrefix });
    }
  }
  for (const name of [...entryNames].sort()) {
    walk(path.join(siteDir, name), name);
  }
  if (files.length === 0) return null;
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const digest = crypto.createHash("sha256");
  for (const item of files) {
    const fileSha = crypto.createHash("sha256").update(fs.readFileSync(item.absPath)).digest();
    digest.update(Buffer.from(`${item.rel}\0`, "utf8"));
    digest.update(fileSha);
  }
  return digest.digest("hex");
}

export function inspectInstalledPactree(pythonDir, lock, { platform = process.platform, arch = process.arch } = {}) {
  const siteDir = findSitePackagesDir(pythonDir, platform);
  const entries = findPactreeEntries(siteDir);
  if (!siteDir || entries.length === 0) {
    return { ok: false, siteDir, entries, sha256: null, checksumStatus: "missing" };
  }
  const hasPackageInit = isNonEmptyFile(path.join(siteDir, "pactree", "__init__.py"));
  if (!hasPackageInit) {
    return { ok: false, siteDir, entries, sha256: null, checksumStatus: "incomplete-package" };
  }
  const sha256 = hashSiteEntries(siteDir, entries);
  if (!sha256) {
    return { ok: false, siteDir, entries, sha256: null, checksumStatus: "empty" };
  }
  const release = releaseBlockFor(lock, platform, arch);
  const expectedHashes = releaseCandidates(release)
    .map((entry) => entry.pactreeContentsSha256)
    .filter(Boolean);
  if (expectedHashes.length === 0) {
    return { ok: false, siteDir, entries, sha256, checksumStatus: `unpinned:${sha256}` };
  }
  const matched = expectedHashes.includes(sha256);
  const checksumStatus = matched ? "ok" : `mismatch:${sha256}`;
  return { ok: matched, siteDir, entries, sha256, checksumStatus };
}

export function filterEditablePactreeRequirements(reqText) {
  const lines = reqText.split(/\r?\n/);
  const out = [];
  let skipBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      skipBlock = false;
      continue;
    }
    if (skipBlock) {
      if (trimmed.startsWith("--hash=") || line.startsWith(" ") || line.startsWith("\t")) {
        continue;
      }
      skipBlock = false;
    }
    const bare = trimmed.replace(/^-e\s+/, "").replace(/\s*\\$/, "").trim();
    if (
      bare === "../pactree-py" ||
      bare.endsWith("/pactree-py") ||
      bare.endsWith("\\pactree-py") ||
      bare.includes("file://") && bare.includes("pactree-py")
    ) {
      skipBlock = true;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

function isNonEmptyFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function parseSha256Sums(sumsText) {
  const map = new Map();
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (m) map.set(m[2].replaceAll("\\", "/"), m[1].toLowerCase());
  }
  return map;
}

function verifyAcpDirectory(dir, entry) {
  const issues = [];
  const acpDir = path.join(dir, "acp");
  const acpSums = path.join(acpDir, "SHA256SUMS");
  if (entry.acpChecksumsSha256) {
    if (!fs.existsSync(acpSums)) {
      issues.push("acp/SHA256SUMS(missing)");
    } else {
      const acpSumsText = fs.readFileSync(acpSums, "utf8");
      const acpGot = crypto.createHash("sha256").update(acpSumsText).digest("hex");
      if (acpGot !== entry.acpChecksumsSha256) {
        issues.push("acp/SHA256SUMS(sha256-mismatch)");
      } else {
        const listed = parseSha256Sums(acpSumsText);
        if (listed.size === 0) {
          issues.push("acp/SHA256SUMS(empty)");
        } else {
          for (const [rel, want] of listed.entries()) {
            const parts = rel.split("/");
            if (!rel || path.isAbsolute(rel) || parts.some((p) => !p || p === "." || p === "..")) {
              issues.push(`acp/${rel}(invalid-path)`);
              continue;
            }
            const full = path.join(acpDir, ...parts);
            try {
              if (!fs.statSync(full).isFile()) {
                issues.push(`acp/${rel}(missing)`);
              } else if (sha256File(full) !== want) {
                issues.push(`acp/${rel}(sha256-mismatch)`);
              }
            } catch {
              issues.push(`acp/${rel}(missing)`);
            }
          }
        }
      }
    }
  }
  if (entry.acpManifestSha256) {
    const manifestPath = path.join(acpDir, "manifest.json");
    try {
      if (!fs.statSync(manifestPath).isFile()) {
        const msg = "acp/manifest.json(missing)";
        if (!issues.includes(msg)) issues.push(msg);
      } else if (sha256File(manifestPath) !== entry.acpManifestSha256) {
        const msg = "acp/manifest.json(sha256-mismatch)";
        if (!issues.includes(msg)) issues.push(msg);
      }
    } catch {
      const msg = "acp/manifest.json(missing)";
      if (!issues.includes(msg)) issues.push(msg);
    }
  }
  return issues;
}

export function inspectNexusRuntime(dir, lock, { platform = process.platform, arch = process.arch, allowMissingPact = false } = {}) {
  const missing = [];
  const badHashes = [];
  const omitPact = platform === "win32" && allowMissingPact;

  // 1. Required binaries must exist and be non-empty files.
  const requiredBinRels = [];
  for (const rel of lock.requiredBinaries ?? []) {
    const platRel = platformBinaryRelPath(rel, platform);
    requiredBinRels.push(platRel);
    const target = path.join(dir, ...platRel.split("/"));
    if (!isNonEmptyFile(target)) missing.push(platRel);
  }

  // 2. Required components (gateway, acp, PACT-MEMORY-COMMIT, known-bundled-digests.json).
  for (const comp of lock.requiredComponents ?? []) {
    if (omitPact && comp === "PACT-MEMORY-COMMIT") continue;
    if (comp === "plugins/known-bundled-digests.json") {
      const digestsPath = path.join(dir, "plugins", "known-bundled-digests.json");
      try {
        const parsed = JSON.parse(fs.readFileSync(digestsPath, "utf8"));
        if (
          !parsed ||
          parsed.schemaVersion !== 1 ||
          !parsed.digests ||
          typeof parsed.digests !== "object" ||
          Array.isArray(parsed.digests) ||
          Object.keys(parsed.digests).length === 0
        ) {
          missing.push("plugins/known-bundled-digests.json(invalid)");
        }
      } catch {
        missing.push("plugins/known-bundled-digests.json");
      }
      continue;
    }
    const target = path.join(dir, ...comp.split("/"));
    if (!fs.existsSync(target)) missing.push(comp);
  }

  // 3. Bundled plugin directories.
  for (const pluginId of lock.bundledPlugins ?? []) {
    if (omitPact && pluginId === "pact") continue;
    const pluginDir = path.join(dir, "plugins", pluginId);
    try {
      if (!fs.statSync(pluginDir).isDirectory()) missing.push(`plugins/${pluginId}`);
    } catch {
      missing.push(`plugins/${pluginId}`);
    }
  }

  // 4. Native @libsql addon inside gateway/.
  const libsqlPkg = gatewayLibsqlPackageFor(platform, arch);
  if (libsqlPkg) {
    const addon = path.join(dir, "gateway", "node_modules", ...libsqlPkg.split("/"), "index.node");
    if (!isNonEmptyFile(addon)) {
      missing.push(`gateway/node_modules/${libsqlPkg}/index.node`);
    }
  }

  // 5. Release checksum verification (fail closed on missing SHA256SUMS unless all required binarySha256 pins, acp/manifest.json, and listed acp/SHA256SUMS payloads match).
  const release = releaseBlockFor(lock, platform, arch);
  const candidates = releaseCandidates(release);
  let checksumStatus = "unavailable";
  if (candidates.some((entry) => entry.checksumsSha256 || entry.binarySha256)) {
    const sumCandidates = [path.join(dir, "SHA256SUMS"), path.join(path.dirname(dir), "SHA256SUMS")];
    const sumsFile = sumCandidates.find((p) => fs.existsSync(p));
    if (!sumsFile) {
      // Installed desktop bundles omit top-level SHA256SUMS; accept only when a pinned release entry matches every required binary, acp/manifest.json, and every listed acp/SHA256SUMS payload.
      const pinnedEntries = candidates.filter((entry) => entry.binarySha256 && typeof entry.binarySha256 === "object");
      if (pinnedEntries.length === 0 || requiredBinRels.length === 0) {
        checksumStatus = "missing-SHA256SUMS";
      } else {
        const presentHashes = new Map();
        for (const rel of requiredBinRels) {
          const full = path.join(dir, ...rel.split("/"));
          if (isNonEmptyFile(full)) presentHashes.set(rel, sha256File(full));
        }
        let matchedEntry = null;
        for (const entry of pinnedEntries) {
          const binsMatch = requiredBinRels.every((rel) => {
            const want = entry.binarySha256[rel];
            const got = presentHashes.get(rel);
            return Boolean(want) && Boolean(got) && got === want;
          });
          const acpIssues = verifyAcpDirectory(dir, entry);
          if (binsMatch && acpIssues.length === 0) {
            matchedEntry = entry;
            break;
          }
        }
        if (matchedEntry) {
          checksumStatus = "ok";
        } else {
          const primary = pinnedEntries[0];
          for (const rel of requiredBinRels) {
            const want = primary.binarySha256[rel];
            const got = presentHashes.get(rel);
            if (!want) badHashes.push(`${rel}(unpinned)`);
            else if (got && got !== want) badHashes.push(`${rel}(sha256-mismatch)`);
          }
          badHashes.push(...verifyAcpDirectory(dir, primary));
          checksumStatus = badHashes.length === 0 ? "missing-SHA256SUMS" : `bad-files:${badHashes.join(",")}`;
        }
      }
    } else {
      const sumsText = fs.readFileSync(sumsFile, "utf8");
      const actualSumsSha = crypto.createHash("sha256").update(sumsText).digest("hex");
      const matchedRelease = candidates.find((entry) => entry.checksumsSha256 === actualSumsSha);
      if (!matchedRelease) {
        checksumStatus = `mismatch:${actualSumsSha}`;
      } else {
        const expected = parseSha256Sums(sumsText);
        // Every required binary must have a matching SHA-256 entry in SHA256SUMS.
        for (const rel of requiredBinRels) {
          const want = expected.get(rel);
          const full = path.join(dir, ...rel.split("/"));
          if (!want) {
            badHashes.push(`${rel}(unlisted)`);
          } else if (isNonEmptyFile(full)) {
            const got = sha256File(full);
            if (got !== want) badHashes.push(`${rel}(sha256-mismatch)`);
          }
        }
        // Any other listed file present inside `dir` must match its pinned hash.
        for (const [rel, want] of expected.entries()) {
          if (requiredBinRels.includes(rel)) continue;
          const full = path.join(dir, ...rel.split("/"));
          if (!fs.existsSync(full)) continue;
          try {
            if (fs.statSync(full).isFile() && sha256File(full) !== want) {
              badHashes.push(`${rel}(sha256-mismatch)`);
            }
          } catch {
            badHashes.push(`${rel}(unreadable)`);
          }
        }
        badHashes.push(...verifyAcpDirectory(dir, matchedRelease));
        checksumStatus = badHashes.length === 0 ? "ok" : `bad-files:${badHashes.join(",")}`;
      }
    }
  }

  const checksumOk =
    checksumStatus === "unavailable" ||
    checksumStatus === "ok";
  return {
    ok: missing.length === 0 && checksumOk,
    missing,
    badHashes,
    checksumStatus,
  };
}

function tryCapture(cmd, args, cwd, env) {
  const res = spawnSync(cmd, args, { cwd, env, encoding: "utf8", windowsHide: true });
  if (res.status !== 0) return null;
  return (res.stdout || "").trim() || null;
}

function readPythonVersion(pythonBin, env) {
  return tryCapture(
    pythonBin,
    ["-I", "-B", "-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}')"],
    process.cwd(),
    env,
  );
}

function acceptedSdkHashesFor(sdkSpec) {
  const out = [];
  if (typeof sdkSpec?.contentsSha256 === "string" && sdkSpec.contentsSha256) {
    out.push(sdkSpec.contentsSha256);
  }
  for (const h of sdkSpec?.acceptedContentsSha256 ?? []) {
    if (typeof h === "string" && h && !out.includes(h)) out.push(h);
  }
  return out;
}

function hashSdkArchiveWithPython(pythonBin, archivePath, acceptedHashes) {
  const code = [
    "import hashlib, json, sys, zipfile",
    "archive, expected = sys.argv[1], json.loads(sys.argv[2])",
    "with zipfile.ZipFile(archive) as z:",
    "    files = sorted(n for n in z.namelist() if not n.endswith('/'))",
    "    if not files: sys.exit(4)",
    "    h = hashlib.sha256()",
    "    for n in files: h.update(n.encode() + b'\\0' + hashlib.sha256(z.read(n)).digest())",
    "    actual = h.hexdigest()",
    "    print(actual)",
    "    sys.exit(0 if actual in expected else 3)",
  ].join("\n");
  const res = spawnSync(pythonBin, ["-I", "-B", "-c", code, archivePath, JSON.stringify(acceptedHashes)], {
    encoding: "utf8",
    windowsHide: true,
  });
  return { ok: res.status === 0, status: res.status, actual: (res.stdout || "").trim() };
}

function isFullHexCommit(ref) {
  return typeof ref === "string" && /^[0-9a-f]{40}$/i.test(ref);
}

export function fetchPublicNexusSdkArchive(pythonBin, commit, outZipPath, acceptedHashes) {
  if (!isFullHexCommit(commit)) {
    return { ok: false, error: `invalid commit hash ${String(commit)}` };
  }
  const url = `https://codeload.github.com/egregore-io/egregore-nexus/zip/${commit}`;
  fs.mkdirSync(path.dirname(outZipPath), { recursive: true });
  const code = [
    "import hashlib, io, json, os, pathlib, sys, tempfile, urllib.request, zipfile",
    "url, out_path, expected_raw = sys.argv[1], sys.argv[2], sys.argv[3]",
    "expected = set(json.loads(expected_raw))",
    "max_bytes = 64 * 1024 * 1024",
    "req = urllib.request.Request(url, headers={'User-Agent': 'egregore-lens-setup-dev'})",
    "with urllib.request.urlopen(req, timeout=60) as resp:",
    "    chunks, total = [], 0",
    "    while True:",
    "        chunk = resp.read(65536)",
    "        if not chunk: break",
    "        total += len(chunk)",
    "        if total > max_bytes:",
    "            sys.stderr.write('archive exceeds 64 MiB limit\\n')",
    "            sys.exit(5)",
    "        chunks.append(chunk)",
    "data = b''.join(chunks)",
    "src = zipfile.ZipFile(io.BytesIO(data))",
    "names = src.namelist()",
    "if not names or '/' not in names[0]:",
    "    sys.stderr.write('unexpected archive layout\\n')",
    "    sys.exit(4)",
    "prefix = names[0].split('/', 1)[0] + '/'",
    "keep = sorted(n for n in names if not n.endswith('/') and (n.startswith(prefix + 'sdk/python/src/') or n == prefix + 'sdk/python/LICENSE'))",
    "if not keep:",
    "    sys.stderr.write('sdk/python missing from downloaded archive\\n')",
    "    sys.exit(4)",
    "out_dir = os.path.dirname(os.path.abspath(out_path))",
    "os.makedirs(out_dir, exist_ok=True)",
    "fd, tmp_path = tempfile.mkstemp(prefix='.nexus-sdk-', suffix='.zip', dir=out_dir)",
    "os.close(fd)",
    "try:",
    "    h = hashlib.sha256()",
    "    with zipfile.ZipFile(tmp_path, 'w', compression=zipfile.ZIP_STORED) as dst:",
    "        for n in keep:",
    "            rel = n[len(prefix):]",
    "            parts = pathlib.PurePosixPath(rel).parts",
    "            if not rel or rel.startswith('/') or '..' in parts:",
    "                sys.stderr.write(f'unsafe path in archive: {rel}\\n')",
    "                sys.exit(6)",
    "            raw = src.read(n)",
    "            h.update(rel.encode() + b'\\0' + hashlib.sha256(raw).digest())",
    "            dst.writestr(rel, raw)",
    "    actual = h.hexdigest()",
    "    if actual not in expected:",
    "        sys.stderr.write(f'contentsSha256 mismatch (got {actual})\\n')",
    "        sys.exit(3)",
    "    os.replace(tmp_path, out_path)",
    "    print(actual)",
    "except BaseException:",
    "    if os.path.exists(tmp_path): os.unlink(tmp_path)",
    "    raise",
  ].join("\n");
  const res = spawnSync(pythonBin, ["-I", "-B", "-c", code, url, outZipPath, JSON.stringify(acceptedHashes)], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 90_000,
  });
  if (res.status === 0 && fs.existsSync(outZipPath)) {
    return { ok: true, actual: (res.stdout || "").trim() };
  }
  const detail = (res.stderr || res.error?.message || `exit ${res.status}`).trim().split(/\r?\n/).pop();
  return { ok: false, error: detail || `exit ${res.status}` };
}

export function stageNexusSdkIntoVenv(venvPython, stageScript, sdkZip, lockPath, venvSite, { cwd, env } = {}) {
  const pkgDir = path.join(venvSite, "egregore", "nexus");
  fs.rmSync(pkgDir, { recursive: true, force: true });
  const res = spawnSync(venvPython, ["-I", "-B", stageScript, sdkZip, lockPath, venvSite], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status === 0) {
    return { ok: true };
  }
  const detail = (res.stderr || res.stdout || res.error?.message || `exit ${res.status}`).trim().split(/\r?\n/).pop();
  return { ok: false, error: detail || `exit ${res.status}` };
}

function verifyGitSdkRef(siblingNexus, ref, pythonBin, acceptedHashes) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-sdk-check-"));
  const tmpZip = path.join(tmpDir, "sdk.zip");
  try {
    const archRes = spawnSync(
      "git",
      ["-C", siblingNexus, "-c", "core.autocrlf=false", "archive", "--format=zip", "-0", "-o", tmpZip, ref, "sdk/python/src", "sdk/python/LICENSE"],
      { stdio: "ignore", windowsHide: true },
    );
    if (archRes.status !== 0 || !fs.existsSync(tmpZip)) {
      return { ok: false, status: -1, actual: "" };
    }
    if (!pythonBin) {
      return { ok: null, status: 0, actual: "" };
    }
    return hashSdkArchiveWithPython(pythonBin, tmpZip, acceptedHashes);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isValidZipWheel(wheelPath) {
  if (!isNonEmptyFile(wheelPath) || !wheelPath.toLowerCase().endsWith(".whl")) return false;
  try {
    const fd = fs.openSync(wheelPath, "r");
    try {
      const header = Buffer.alloc(4);
      const read = fs.readSync(fd, header, 0, 4, 0);
      return read === 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function resolveNsis(env, platform) {
  if (platform !== "win32") return { status: "skip", detail: "Windows only" };
  const candidates = [
    env.MAKENSIS,
    "C:\\Program Files (x86)\\NSIS\\makensis.exe",
    "C:\\Program Files\\NSIS\\makensis.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return { status: "ok", value: candidate, detail: candidate };
  }
  const onPath = tryCapture("where.exe", ["makensis.exe"], process.cwd(), env);
  if (onPath) {
    const first = onPath.split(/\r?\n/)[0].trim();
    return { status: "ok", value: first, detail: first };
  }
  return {
    status: "warn",
    detail: "makensis.exe not found (only needed for electron:win32:installer; install with 'winget install NSIS.NSIS' or from https://nsis.sourceforge.io/, or set MAKENSIS)",
  };
}

function copyEntryRecursive(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const child of fs.readdirSync(src)) {
      if (child === "__pycache__") continue;
      copyEntryRecursive(path.join(src, child), path.join(dst, child));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

export function runSetup(
  opts,
  {
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    readVersion = readPythonVersion,
    fetchPublicSdk = fetchPublicNexusSdkArchive,
  } = {},
) {
  const root = opts.root || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const lockPath = path.join(root, "nexus-version-lock.json");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const steps = [];
  const exportsMap = {};

  const record = (name, status, detail, envKey = null, envValue = null) => {
    steps.push({ name, status, detail });
    if (envKey && envValue) exportsMap[envKey] = envValue;
  };

  // Enforce Windows-only --allow-missing-pact and reject --offline + --install-venv before any writes.
  if (opts.allowMissingPact && platform !== "win32") {
    record("allow-missing-pact", "miss", "--allow-missing-pact is supported only on Windows");
    return { ok: false, platform, arch, lockVersion: `${lock.lensVersion}/${lock.nexusVersion}`, steps, env: exportsMap };
  }
  if (opts.installVenv && opts.offline && !opts.dryRun) {
    record("venv", "miss", "--install-venv cannot run with --offline");
    return { ok: false, platform, arch, lockVersion: `${lock.lensVersion}/${lock.nexusVersion}`, steps, env: exportsMap };
  }
  const allowMissingPact =
    platform === "win32" && (opts.allowMissingPact || env.LENS_BUNDLE_WIN32_ALLOW_MISSING_PACT === "1");
  if (allowMissingPact) {
    exportsMap.LENS_BUNDLE_WIN32_ALLOW_MISSING_PACT = "1";
  }

  // 1. Node.js
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= MIN_NODE_MAJOR) {
    record("node", "ok", `${process.versions.node} (${process.execPath})`, platform === "win32" ? "LENS_BUNDLE_NODE_EXE" : null, process.execPath);
  } else {
    record("node", "miss", `Found Node.js ${process.versions.node}; require >= ${MIN_NODE_MAJOR}`);
  }

  // 2. Nexus runtime (discover early so installed Lens resources/python can match pactree ABI)
  let foundNexusDir = null;
  let lastNexusDetail = "No Nexus runtime directory found.";
  for (const cand of candidateNexusDirs({ root, env, platform, explicit: opts.nexusDir, lensResources: opts.lensResources })) {
    if (!fs.existsSync(cand.dir)) continue;
    const report = inspectNexusRuntime(cand.dir, lock, { platform, arch, allowMissingPact });
    if (report.ok) {
      const warnTag = report.checksumStatus === "ok" ? "SHA256SUMS + file hashes verified" : `checksums: ${report.checksumStatus}`;
      record("nexus-runtime", "ok", `${cand.dir} (${cand.source}; ${warnTag})`, "LENS_BUNDLE_NEXUS_DIR", cand.dir);
      foundNexusDir = cand.dir;
      break;
    }
    lastNexusDetail = `${cand.dir} (${cand.source}) incomplete: missing=[${report.missing.join(", ")}] checksum=${report.checksumStatus}`;
  }
  if (!foundNexusDir) {
    record("nexus-runtime", "miss", `${lastNexusDetail} Install Lens ${lock.lensVersion} or pass --nexus-dir.`);
  }

  // 3. pactree + ABI-matched Python decision
  const pactreeWheel = opts.pactreeWheel || (env.LENS_BUNDLE_PACTREE_WHEEL ? path.resolve(env.LENS_BUNDLE_PACTREE_WHEEL) : null);
  const siblingPactree = path.join(root, "..", "pactree-py");
  let installedPactree = null;
  let installedPythonDir = null;

  if (pactreeWheel && fs.existsSync(pactreeWheel)) {
    const release = releaseBlockFor(lock, platform, arch);
    if (!isValidZipWheel(pactreeWheel)) {
      record("pactree", "miss", `${pactreeWheel} is not a non-empty .whl ZIP archive`);
    } else if (!release?.pactreeWheelSha256) {
      record("pactree", "miss", `${pactreeWheel} cannot be verified: pactreeWheelSha256 is not pinned in nexus-version-lock.json`);
    } else if (sha256File(pactreeWheel) !== release.pactreeWheelSha256) {
      record("pactree", "miss", `${pactreeWheel} SHA-256 mismatch against lockfile pactreeWheelSha256`);
    } else {
      record("pactree", "ok", `${pactreeWheel} (sha256 verified)`, "LENS_BUNDLE_PACTREE_WHEEL", pactreeWheel);
    }
  } else if (fs.existsSync(siblingPactree)) {
    record("pactree", "ok", `sibling checkout ${siblingPactree} (editable path preserved)`);
  } else {
    for (const cand of candidateLensResourcesDirs({ env, platform, explicit: opts.lensResources, nexusDir: foundNexusDir })) {
      const pyDir = path.join(cand.dir, "python");
      if (!fs.existsSync(resolvePythonBin(pyDir, platform))) continue;
      const check = inspectInstalledPactree(pyDir, lock, { platform, arch });
      if (check.ok) {
        installedPactree = check;
        installedPythonDir = pyDir;
        record("pactree", "ok", `${check.siteDir} [${check.entries.join(", ")}] (${cand.source}; checksum: ${check.checksumStatus})`);
        break;
      }
      if (check.checksumStatus.startsWith("mismatch:") || check.checksumStatus.startsWith("unpinned:")) {
        record("pactree", "miss", `${check.siteDir} pactree verification failed (${check.checksumStatus})`);
        break;
      }
    }
    if (!installedPactree && !steps.some((s) => s.name === "pactree")) {
      record("pactree", "miss", "Missing pactree. Pass --lens-resources <installed-Lens/resources>, --pactree-wheel, or check out ../pactree-py.");
    }
  }

  // 4. Relocatable Python 3.11+ (lock to installed Lens python when reusing compiled pactree*)
  let pythonDir = null;
  let pythonBin = null;
  let pythonRejection = null;
  if (installedPythonDir) {
    const check = validatePythonCandidate(installedPythonDir, { platform, env, readVersion });
    const release = releaseBlockFor(lock, platform, arch);
    const expectedAbi = release?.pactreePythonAbi ?? null;
    const actualAbi = check.version ? check.version.split(".").slice(0, 2).join(".") : null;
    if (!check.ok) {
      pythonRejection = check.reason;
      record("python", "miss", `Installed Lens Python rejected: ${check.reason}`);
    } else if (expectedAbi && actualAbi !== expectedAbi) {
      pythonRejection = `Python ABI ${actualAbi} does not match locked pactreePythonAbi ${expectedAbi}`;
      record("python", "miss", `Installed Lens Python rejected: ${pythonRejection}`);
    } else {
      pythonDir = check.pythonDir;
      pythonBin = check.pythonBin;
      record("python", "ok", `${pythonBin} (Python ${check.version}, matched to installed Lens pactree ABI)`, "LENS_BUNDLE_PYTHON_DIR", pythonDir);
    }
  } else {
    const pyCandidates = [
      opts.pythonDir && { dir: opts.pythonDir, source: "flag" },
      env.LENS_BUNDLE_PYTHON_DIR && { dir: path.resolve(env.LENS_BUNDLE_PYTHON_DIR), source: "env:LENS_BUNDLE_PYTHON_DIR" },
      { dir: path.join(root, "src-tauri", "pyembed", "python"), source: "src-tauri/pyembed/python" },
    ].filter(Boolean);
    for (const cand of pyCandidates) {
      const check = validatePythonCandidate(cand.dir, { platform, env, readVersion });
      if (check.ok) {
        pythonDir = check.pythonDir;
        pythonBin = check.pythonBin;
        record("python", "ok", `${pythonBin} (Python ${check.version}, ${cand.source})`, "LENS_BUNDLE_PYTHON_DIR", pythonDir);
        break;
      }
      if (cand.source !== "src-tauri/pyembed/python" || fs.existsSync(cand.dir)) {
        pythonRejection = `${cand.source}: ${check.reason}`;
      }
    }
    if (!pythonDir) {
      if (!pythonRejection) {
        const uvBin = platform === "win32" ? "uv.exe" : "uv";
        let found = tryCapture(uvBin, ["python", "find", "--managed-python", ">=3.11"], root, env);
        if (!found && !opts.dryRun && !opts.offline) {
          const install = spawnSync(uvBin, ["python", "install", "--managed-python", DEFAULT_MANAGED_PYTHON], {
            cwd: root,
            env,
            stdio: opts.json ? "ignore" : "inherit",
            windowsHide: true,
          });
          if (install.status === 0) {
            found = tryCapture(uvBin, ["python", "find", "--managed-python", ">=3.11"], root, env);
          }
        }
        if (found) {
          const realBin = fs.realpathSync(found);
          const uvRoot = platform === "win32" ? path.dirname(realBin) : path.resolve(path.dirname(realBin), "..");
          const check = validatePythonCandidate(uvRoot, { platform, env, readVersion });
          if (check.ok) {
            pythonDir = check.pythonDir;
            pythonBin = check.pythonBin;
            record("python", "ok", `${pythonBin} (Python ${check.version}, uv-managed)`, "LENS_BUNDLE_PYTHON_DIR", pythonDir);
          } else {
            pythonRejection = `uv-managed: ${check.reason}`;
          }
        }
      }
      if (!pythonDir) {
        const hint = platform === "win32"
          ? "Install uv and run `uv python install 3.13`, run `scripts/windows/download-py.ps1`, or pass --python-dir"
          : "Install uv and run `uv python install 3.13`, run `scripts/linux/download-py.sh`, or pass --python-dir";
        record("python", "miss", pythonRejection ? `${pythonRejection}. ${hint}` : hint);
      }
    }
  }

  // 5. Nexus Python SDK archive (verified by content hash; commit id is only a hint)
  const sdkSpec = lock.pythonSdk;
  const acceptedSdkHashes = acceptedSdkHashesFor(sdkSpec);
  const shortSdkCommit = sdkSpec.sourceCommit.slice(0, 9);
  const sdkHint = `Need Nexus ${lock.nexusVersion} sdk/python (hint commit ${shortSdkCommit}) from https://github.com/egregore-io/egregore-nexus or --nexus-sdk-zip.`;
  let sdkZip = opts.nexusSdkZip || (env.LENS_BUNDLE_NEXUS_SDK_ZIP ? path.resolve(env.LENS_BUNDLE_NEXUS_SDK_ZIP) : null);
  const cacheSdkZip = path.join(root, ".cache", "setup-dev", "nexus-sdk.zip");
  const siblingNexus = path.join(root, "..", "egregore-nexus");
  if (!sdkZip && fs.existsSync(cacheSdkZip)) {
    if (!pythonBin || hashSdkArchiveWithPython(pythonBin, cacheSdkZip, acceptedSdkHashes).ok) {
      sdkZip = cacheSdkZip;
    }
  }
  if (!sdkZip && fs.existsSync(siblingNexus)) {
    let hasHintCommit = spawnSync("git", ["-C", siblingNexus, "cat-file", "-e", sdkSpec.sourceCommit], {
      stdio: "ignore",
      windowsHide: true,
    }).status === 0;
    let candidateRef = hasHintCommit ? sdkSpec.sourceCommit : "HEAD";
    let check = verifyGitSdkRef(siblingNexus, candidateRef, pythonBin, acceptedSdkHashes);
    let fetchAttempted = false;
    let fetchFailed = false;
    const hasOriginRemote =
      spawnSync("git", ["-C", siblingNexus, "remote", "get-url", "origin"], {
        stdio: "ignore",
        windowsHide: true,
      }).status === 0;

    if (!hasHintCommit && check.ok === false && isFullHexCommit(sdkSpec.sourceCommit) && hasOriginRemote) {
      if (opts.dryRun && !opts.offline) {
        record(
          "nexus-sdk",
          "ok",
          `would fetch locked commit ${shortSdkCommit} in ${siblingNexus} and archive sdk/python (contentsSha256 verified)`,
        );
      } else if (!opts.offline && !opts.dryRun) {
        fetchAttempted = true;
        const fetchRes = spawnSync(
          "git",
          ["-C", siblingNexus, "fetch", "--no-tags", "--depth", "1", "origin", sdkSpec.sourceCommit],
          {
            cwd: root,
            env: { ...env, GIT_TERMINAL_PROMPT: "0" },
            stdio: "ignore",
            windowsHide: true,
            timeout: 60_000,
          },
        );
        hasHintCommit =
          fetchRes.status === 0 &&
          spawnSync("git", ["-C", siblingNexus, "cat-file", "-e", sdkSpec.sourceCommit], {
            stdio: "ignore",
            windowsHide: true,
          }).status === 0;
        if (hasHintCommit) {
          candidateRef = sdkSpec.sourceCommit;
          check = verifyGitSdkRef(siblingNexus, candidateRef, pythonBin, acceptedSdkHashes);
        } else {
          fetchFailed = true;
        }
      }
    }

    if (!steps.some((s) => s.name === "nexus-sdk")) {
      if (check.ok === true) {
        if (opts.dryRun) {
          record("nexus-sdk", "ok", `would archive ${candidateRef === "HEAD" ? "HEAD" : candidateRef.slice(0, 9)} from ${siblingNexus} (contentsSha256 verified)`);
        } else {
          fs.mkdirSync(path.dirname(cacheSdkZip), { recursive: true });
          const archRes = spawnSync(
            "git",
            ["-C", siblingNexus, "-c", "core.autocrlf=false", "archive", "--format=zip", "-0", "-o", cacheSdkZip, candidateRef, "sdk/python/src", "sdk/python/LICENSE"],
            { cwd: root, env, windowsHide: true },
          );
          if (archRes.status === 0) sdkZip = cacheSdkZip;
        }
      } else if (check.ok === null) {
        record("nexus-sdk", "warn", `found sdk/python at ${siblingNexus} (${candidateRef}), but Python is missing so contentsSha256 could not be verified`);
      } else if (!hasHintCommit && hasOriginRemote && (opts.offline || fetchFailed)) {
        const why = opts.offline ? "offline mode prevented fetching it" : "fetching it from origin failed";
        record(
          "nexus-sdk",
          "miss",
          `Missing locked Nexus ${lock.nexusVersion} commit ${shortSdkCommit} in ${siblingNexus} (${why}); fetch ${shortSdkCommit} from https://github.com/egregore-io/egregore-nexus or pass --nexus-sdk-zip.`,
        );
      } else if (fetchAttempted) {
        record(
          "nexus-sdk",
          "miss",
          `Fetched commit ${shortSdkCommit} in ${siblingNexus} did not match locked contentsSha256 (got ${check.actual || "missing sdk/python"}). ${sdkHint}`,
        );
      } else {
        record(
          "nexus-sdk",
          "miss",
          `sdk/python in ${siblingNexus} (${candidateRef}) did not match locked contentsSha256 (got ${check.actual || "missing sdk/python"}). ${sdkHint}`,
        );
      }
    }
  } else if (!sdkZip && !steps.some((s) => s.name === "nexus-sdk")) {
    if (opts.dryRun) {
      if (!opts.offline && pythonBin && isFullHexCommit(sdkSpec.sourceCommit)) {
        record(
          "nexus-sdk",
          "ok",
          `would download Nexus ${lock.nexusVersion} sdk/python (${shortSdkCommit}) from https://github.com/egregore-io/egregore-nexus and verify contentsSha256`,
        );
      }
    } else if (!opts.offline && pythonBin && isFullHexCommit(sdkSpec.sourceCommit)) {
      const fetched = fetchPublicSdk(pythonBin, sdkSpec.sourceCommit, cacheSdkZip, acceptedSdkHashes);
      if (fetched.ok) {
        sdkZip = cacheSdkZip;
      } else {
        record(
          "nexus-sdk",
          "miss",
          `Missing Nexus ${lock.nexusVersion} Python SDK commit ${shortSdkCommit} (download from https://github.com/egregore-io/egregore-nexus failed: ${fetched.error}); pass --nexus-sdk-zip or clone egregore-nexus beside this repo.`,
        );
      }
    }
  }
  if (sdkZip && fs.existsSync(sdkZip)) {
    if (pythonBin) {
      const check = hashSdkArchiveWithPython(pythonBin, sdkZip, acceptedSdkHashes);
      if (check.ok) {
        record("nexus-sdk", "ok", `${sdkZip} (contentsSha256 verified)`, "LENS_BUNDLE_NEXUS_SDK_ZIP", sdkZip);
      } else {
        record("nexus-sdk", "miss", `${sdkZip} did not match locked contentsSha256 (got ${check.actual || "invalid zip"}). ${sdkHint}`);
      }
    } else {
      record("nexus-sdk", "warn", `${sdkZip} found, but Python is missing so contentsSha256 could not be verified`, "LENS_BUNDLE_NEXUS_SDK_ZIP", sdkZip);
    }
  } else if (!steps.some((s) => s.name === "nexus-sdk")) {
    record("nexus-sdk", "miss", `Missing Nexus Python SDK. ${sdkHint}`);
  }

  // 6. Optional .venv setup reusing installed Lens python + verified pactree* + locked Nexus SDK
  if (opts.installVenv) {
    const priorFailed = steps.filter((s) => s.status === "miss").map((s) => s.name);
    if (opts.offline && !opts.dryRun) {
      record("venv", "miss", "--install-venv cannot run with --offline");
    } else if (!installedPactree || !pythonBin || (!opts.dryRun && priorFailed.length > 0)) {
      if (!opts.dryRun) {
        const why = priorFailed.length > 0
          ? `prerequisites failed: [${priorFailed.join(", ")}]`
          : "requires verified installed-Lens pactree* and matched Python";
        record("venv", "miss", `--install-venv blocked (${why})`);
      }
    } else if (opts.dryRun) {
      const venvPythonPreview = resolveVenvPythonBin(path.join(root, ".venv"), platform);
      record("venv", "ok", `would create .venv (${venvPythonPreview}) using ${pythonBin}, copy [${installedPactree.entries.join(", ")}], install hash-verified exported deps without ../pactree-py, and stage locked Nexus Python SDK`);
    } else {
      const uvBin = platform === "win32" ? "uv.exe" : "uv";
      const venvDir = path.join(root, ".venv");
      const venvRes = spawnSync(uvBin, ["venv", "--python", pythonBin, venvDir], { cwd: root, env, windowsHide: true });
      const venvPython = resolveVenvPythonBin(venvDir, platform);
      const venvSite = findSitePackagesDir(venvDir, platform);
      if (venvRes.status !== 0 || !fs.existsSync(venvPython) || !venvSite) {
        record("venv", "miss", `Failed to create .venv with ${pythonBin} (expected ${venvPython})`);
      } else {
        for (const entry of installedPactree.entries) {
          copyEntryRecursive(path.join(installedPactree.siteDir, entry), path.join(venvSite, entry));
        }
        const exported = tryCapture(
          uvBin,
          ["export", "--frozen", "--no-dev", "--no-editable", "--no-emit-project", "--package", "egregore-lens"],
          root,
          env,
        );
        if (!exported) {
          record("venv", "miss", "Failed to run uv export for egregore-lens dependencies");
        } else {
          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-setup-reqs-"));
          try {
            const reqPath = path.join(tmpDir, "requirements.txt");
            fs.writeFileSync(reqPath, filterEditablePactreeRequirements(exported), "utf8");
            const pipRes = spawnSync(uvBin, ["pip", "install", "--require-hashes", "--python", venvPython, "-r", reqPath], {
              cwd: root,
              env,
              stdio: opts.json ? "ignore" : "inherit",
              windowsHide: true,
            });
            if (pipRes.status !== 0) {
              record("venv", "miss", "uv pip install --require-hashes failed for .venv");
            } else {
              const stageScript = path.join(root, "scripts", "stage-nexus-sdk.py");
              if (!sdkZip || !fs.existsSync(sdkZip) || !fs.existsSync(stageScript)) {
                record("venv", "miss", "Missing verified Nexus SDK archive or scripts/stage-nexus-sdk.py for .venv staging");
              } else {
                const staged = stageNexusSdkIntoVenv(venvPython, stageScript, sdkZip, lockPath, venvSite, { cwd: root, env });
                if (staged.ok) {
                  record("venv", "ok", `${venvDir} created with matched Python, copied pactree*, and staged Nexus Python SDK`, "LENS_PYTHON", venvPython);
                } else {
                  record("venv", "miss", `Failed to stage locked Nexus Python SDK into .venv (${staged.error})`);
                }
              }
            }
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        }
      }
    }
  }

  // 7. NSIS (Windows only)
  const nsis = resolveNsis(env, platform);
  record("nsis", nsis.status, nsis.detail);

  const ok = steps.every((s) => s.status !== "miss");
  return { ok, platform, arch, lockVersion: `${lock.lensVersion}/${lock.nexusVersion}`, steps, env: exportsMap };
}

function printResult(result, jsonMode, platform) {
  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Egregore Lens dev setup (${result.lockVersion}, ${result.platform}-${result.arch})`);
  for (const step of result.steps) {
    console.log(`  [${step.status}] ${step.name}: ${step.detail}`);
  }
  const keys = Object.keys(result.env);
  if (keys.length > 0) {
    console.log("\nEnvironment variables:");
    for (const key of keys) {
      if (platform === "win32") {
        console.log(`  $env:${key} = "${result.env[key]}"`);
      } else {
        console.log(`  export ${key}="${result.env[key]}"`);
      }
    }
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usageText());
    process.exit(0);
  }
  const result = runSetup(opts);
  printResult(result, opts.json, process.platform);
  process.exit(result.ok ? 0 : 1);
}
