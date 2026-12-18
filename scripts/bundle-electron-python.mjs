import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const MIN_PYTHON_MAJOR = 3;
const MIN_PYTHON_MINOR = 11;
const DEFAULT_MANAGED_SPEC = ">=3.11,<3.15";
const DEFAULT_INSTALL_VERSION = "3.13";

const PRUNED_TOP_DIRS = new Set(["include", "share"]);
const PRUNED_STDLIB_DIRS = new Set([
  "test",
  "tests",
  "idlelib",
  "tkinter",
  "turtledemo",
  "ensurepip",
  "lib2to3",
]);

/**
 * Package a self-contained, relocatable Python 3.11+ runtime + all non-editable
 * Lens dependencies into `<outDir>/resources/python`, then audit relocatability
 * and verify clean-environment imports of `lens.electron_bridge` and
 * `lens_nexus_plugin.backend`.
 */
export async function bundleElectronPython({
  root,
  outDir,
  appDir,
  env = process.env,
}) {
  const destDir = path.join(outDir, "resources", "python");
  const source = await resolveStandalonePythonRoot({ root, env });

  await fs.rm(destDir, { recursive: true, force: true });
  await copyStandalonePython({ sourceDir: source.rootDir, destDir });

  const pythonBin = path.join(destDir, "bin", "python3");
  await ensurePythonSymlinks(destDir);
  await installBundleDependencies({ root, pythonBin, destDir, env });
  await materializeLocalPthPackages({ destDir, pythonBin });
  await stripPythonCaches(destDir);
  await rewriteBinShebangs(path.join(destDir, "bin"));

  const version = await auditRelocatablePython({ destDir, hostRoot: root });
  await verifyBundledPythonImports({ pythonBin, destDir, appDir });

  return {
    destDir,
    pythonBin,
    relativePython: path.relative(outDir, pythonBin),
    version,
    sourceKind: source.kind,
  };
}

export async function resolveStandalonePythonRoot({ root, env = process.env }) {
  // 1. Explicit override for CI / release builders.
  if (env.LENS_BUNDLE_PYTHON_DIR && env.LENS_BUNDLE_PYTHON_DIR.trim()) {
    const explicitDir = path.resolve(env.LENS_BUNDLE_PYTHON_DIR.trim());
    await assertRelocatableStandaloneRoot(explicitDir, "LENS_BUNDLE_PYTHON_DIR");
    return { rootDir: explicitDir, kind: "env-override" };
  }

  // 2. Existing downloaded pyembed standalone runtime (scripts/linux/download-py.sh).
  const pyembedDir = path.join(root, "src-tauri", "pyembed", "python");
  if (await isDirectory(pyembedDir)) {
    await assertRelocatableStandaloneRoot(pyembedDir, "src-tauri/pyembed/python");
    return { rootDir: pyembedDir, kind: "src-tauri/pyembed" };
  }

  // 3. Managed relocatable python-build-standalone managed by `uv`.
  const uv = resolveUvBinary(env);
  let foundBin = tryRunCapture(
    uv,
    ["python", "find", "--managed-python", DEFAULT_MANAGED_SPEC],
    { cwd: root, env },
  );
  if (!foundBin && env.LENS_BUNDLE_PYTHON_OFFLINE !== "1") {
    await runProcess(
      uv,
      ["python", "install", "--managed-python", DEFAULT_INSTALL_VERSION],
      { cwd: root, env },
    );
    foundBin = tryRunCapture(
      uv,
      ["python", "find", "--managed-python", DEFAULT_MANAGED_SPEC],
      { cwd: root, env },
    );
  }
  if (!foundBin) {
    throw new Error(
      "No relocatable Python 3.11+ runtime found. Install a uv managed Python (`uv python install 3.13`), run `scripts/linux/download-py.sh`, or set LENS_BUNDLE_PYTHON_DIR.",
    );
  }
  const realBin = await fs.realpath(foundBin.trim());
  const rootDir = path.resolve(path.dirname(realBin), "..");
  await assertRelocatableStandaloneRoot(rootDir, "uv managed python");
  return { rootDir, kind: "uv-managed" };
}

export async function assertRelocatableStandaloneRoot(dir, label) {
  const python3 = path.join(dir, "bin", "python3");
  if (!(await isExecutable(python3))) {
    throw new Error(`${label} (${dir}) is missing executable bin/python3`);
  }
  const resolvedRoot = await fs.realpath(dir);
  if (
    resolvedRoot === "/usr" ||
    resolvedRoot === "/usr/local" ||
    resolvedRoot === "/"
  ) {
    throw new Error(
      `Refusing non-relocatable system Python prefix ${resolvedRoot} from ${label}.`,
    );
  }
  const libDir = path.join(resolvedRoot, "lib");
  const libEntries = await fs.readdir(libDir).catch(() => []);
  const hasStdlib = libEntries.some((entry) => /^python3\.\d+$/.test(entry));
  if (!hasStdlib) {
    throw new Error(
      `${label} (${resolvedRoot}) does not contain a bundled lib/python3.x stdlib directory`,
    );
  }
  const version = readPythonVersion(python3);
  if (
    version.major < MIN_PYTHON_MAJOR ||
    (version.major === MIN_PYTHON_MAJOR && version.minor < MIN_PYTHON_MINOR)
  ) {
    throw new Error(
      `${label} (${python3}) is Python ${version.raw}; >= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} is required`,
    );
  }
  return version;
}

export async function copyStandalonePython({ sourceDir, destDir }) {
  const realSource = await fs.realpath(sourceDir);
  await fs.mkdir(destDir, { recursive: true });
  await fs.cp(realSource, destDir, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    filter: (src) => shouldCopyStandalonePythonEntry(realSource, src),
  });
}

function shouldCopyStandalonePythonEntry(sourceRoot, srcPath) {
  const rel = path.relative(sourceRoot, srcPath);
  if (!rel) return true;
  const parts = rel.split(path.sep);
  if (PRUNED_TOP_DIRS.has(parts[0])) return false;
  if (parts.includes("__pycache__") || parts.includes(".pytest_cache")) {
    return false;
  }
  if (
    srcPath.endsWith(".pyc") ||
    srcPath.endsWith(".pyo") ||
    srcPath.endsWith(".a")
  ) {
    return false;
  }
  if (parts[0] === "bin" && parts.length === 2) {
    const name = parts[1];
    if (
      name.startsWith("idle") ||
      name.startsWith("pydoc") ||
      name.startsWith("2to3") ||
      name.endsWith("-config")
    ) {
      return false;
    }
  }
  if (
    parts[0] === "lib" &&
    parts.length >= 3 &&
    /^python3\.\d+$/.test(parts[1]) &&
    PRUNED_STDLIB_DIRS.has(parts[2])
  ) {
    return false;
  }
  return true;
}

async function ensurePythonSymlinks(destDir) {
  const binDir = path.join(destDir, "bin");
  const pythonLink = path.join(binDir, "python");
  try {
    await fs.lstat(pythonLink);
  } catch {
    await fs.symlink("python3", pythonLink);
  }
}

async function installBundleDependencies({ root, pythonBin, destDir, env }) {
  const uv = resolveUvBinary(env);
  const reqText = runCapture(
    uv,
    [
      "export",
      "--frozen",
      "--no-dev",
      "--no-editable",
      "--no-emit-project",
      "--no-hashes",
      "--package",
      "egregore-lens",
    ],
    { cwd: root, env },
  );

  // Resolve relative local source paths (e.g. ../egregore-v2, ../pactree-py)
  // against `root` so `uv pip install` installs them non-editably from any cwd.
  const normalizedLines = reqText.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    if (trimmed.startsWith("./") || trimmed.startsWith("../")) {
      return path.resolve(root, trimmed);
    }
    return line;
  });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lens-py-reqs-"));
  const reqFile = path.join(tmpDir, "requirements.txt");
  try {
    await fs.writeFile(reqFile, normalizedLines.join("\n") + "\n", "utf8");
    const installArgs = [
      "pip",
      "install",
      "--python",
      pythonBin,
      "--system",
      "--break-system-packages",
      "--no-compile-bytecode",
      ...(env.LENS_BUNDLE_PYTHON_OFFLINE === "1" ? ["--offline"] : []),
      "-r",
      reqFile,
    ];
    const installEnv = {
      ...env,
      PYTHONNOUSERSITE: "1",
    };
    delete installEnv.VIRTUAL_ENV;
    delete installEnv.PYTHONHOME;
    await runProcess(uv, installArgs, { cwd: root, env: installEnv });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // Ensure site-packages exists under the bundled prefix.
  const sitePackages = await findSitePackagesDir(destDir);
  if (!sitePackages) {
    throw new Error(`Bundled Python at ${destDir} is missing site-packages`);
  }
}

/**
 * Some local workspace packages (e.g. maturin editable-cached wheels like pactree)
 * install a `.pth` pointing to a host checkout directory. Copy any such top-level
 * package directories directly into `site-packages` (keeping only extension modules
 * matching the bundled interpreter's ABI tag) and delete the `.pth` file so the
 * bundle has zero references to build-host paths.
 */
async function materializeLocalPthPackages({ destDir, pythonBin }) {
  const sitePackages = await findSitePackagesDir(destDir);
  if (!sitePackages) return;
  const abiTag = readPythonSoabi(pythonBin);
  const entries = await fs.readdir(sitePackages, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".pth")) continue;
    const pthPath = path.join(sitePackages, entry.name);
    const lines = (await fs.readFile(pthPath, "utf8"))
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && !line.startsWith("import "));
    if (lines.length === 0) continue;
    let materialized = false;
    for (const targetDir of lines) {
      if (!path.isAbsolute(targetDir) || !(await isDirectory(targetDir))) continue;
      const children = await fs.readdir(targetDir, { withFileTypes: true });
      for (const child of children) {
        if (
          child.name.startsWith(".") ||
          child.name === "__pycache__" ||
          child.name.endsWith(".egg-info") ||
          child.name.endsWith(".dist-info")
        ) {
          continue;
        }
        const src = path.join(targetDir, child.name);
        const dst = path.join(sitePackages, child.name);
        if (child.isDirectory() || child.name.endsWith(".py") || child.name.endsWith(".so")) {
          await fs.rm(dst, { recursive: true, force: true });
          await fs.cp(src, dst, {
            recursive: true,
            dereference: true,
            filter: (item) => {
              const base = path.basename(item);
              if (base === "__pycache__" || base.endsWith(".pyc") || base.endsWith(".pyo")) {
                return false;
              }
              // Drop extension modules built for other Python ABIs (e.g. cpython-311 in a 3.14 bundle).
              const abiMatch = base.match(/\.(cpython-\d+[^.]*)\.so$/);
              if (abiMatch && abiTag && abiMatch[1] !== abiTag) {
                return false;
              }
              return true;
            },
          });
          materialized = true;
        }
      }
    }
    if (materialized) {
      await fs.rm(pthPath, { force: true });
    }
  }
}

async function stripPythonCaches(rootDir) {
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__" || entry.name === ".pytest_cache") {
          await fs.rm(full, { recursive: true, force: true });
        } else {
          await walk(full);
        }
      } else if (entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) {
        await fs.rm(full, { force: true });
      }
    }
  }
  await walk(rootDir);
}

async function rewriteBinShebangs(binDir) {
  const entries = await fs.readdir(binDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const full = path.join(binDir, entry.name);
    const buf = await fs.readFile(full);
    if (!buf.subarray(0, 2).equals(Buffer.from("#!"))) continue;
    const nl = buf.indexOf(0x0a);
    const firstLine = buf.subarray(0, nl === -1 ? buf.length : nl).toString("utf8");
    if (!firstLine.includes("python")) continue;
    if (firstLine === "#!/usr/bin/env python3") continue;
    const rest = nl === -1 ? Buffer.alloc(0) : buf.subarray(nl);
    await fs.writeFile(full, Buffer.concat([Buffer.from("#!/usr/bin/env python3"), rest]));
    await fs.chmod(full, 0o755);
  }
}

export async function auditRelocatablePython({ destDir, hostRoot }) {
  const realDest = await fs.realpath(destDir);
  const realHostRoot = hostRoot ? await fs.realpath(hostRoot).catch(() => path.resolve(hostRoot)) : null;
  const python3 = path.join(realDest, "bin", "python3");
  const version = await assertRelocatableStandaloneRoot(realDest, "bundled python");

  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await fs.readlink(full);
        if (path.isAbsolute(target)) {
          throw new Error(`Non-relocatable absolute symlink in bundled Python: ${full} -> ${target}`);
        }
        const resolved = await fs.realpath(full).catch(() => null);
        if (!resolved) {
          throw new Error(`Broken symlink in bundled Python: ${full} -> ${target}`);
        }
        if (resolved !== realDest && !resolved.startsWith(realDest + path.sep)) {
          throw new Error(`Symlink escapes bundled Python root: ${full} -> ${resolved}`);
        }
        continue;
      }
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.endsWith(".pth")) {
        const text = await fs.readFile(full, "utf8");
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#") || line.startsWith("import ")) continue;
          if (
            path.isAbsolute(line) ||
            (realHostRoot && line.includes(realHostRoot)) ||
            line.includes("/home/") ||
            line.includes("/Users/")
          ) {
            throw new Error(
              `Non-relocatable path in bundled .pth file ${full}: ${line}`,
            );
          }
        }
      }
    }
  }
  await walk(realDest);
  return version.raw;
}

export async function verifyBundledPythonImports({ pythonBin, destDir, appDir }) {
  const realDest = await fs.realpath(destDir);
  const cleanHome = await fs.mkdtemp(path.join(os.tmpdir(), "lens-clean-home-"));
  const pythonPath = [
    path.join(appDir, "src-tauri", "src-python"),
    path.join(appDir, "plugins", "lens.nexus"),
  ].join(path.delimiter);

  const script = `
import pathlib, sys, tempfile, tomllib
import pydantic, aiohttp, anyio, PIL, markdown_it, mcp, dotenv, ag_ui, pactree, egregore
import lens.electron_bridge
import lens_nexus_plugin.backend
from pactree import ContextTree, file as pact_file, pactree_engine

assert sys.version_info >= (${MIN_PYTHON_MAJOR}, ${MIN_PYTHON_MINOR}), f"python too old: {sys.version}"
expected_root = pathlib.Path(sys.argv[1]).resolve()
actual_prefix = pathlib.Path(sys.prefix).resolve()
assert actual_prefix == expected_root, f"prefix mismatch: {actual_prefix} != {expected_root}"
for mod in (pydantic, aiohttp, anyio, pactree, egregore):
    mod_path = pathlib.Path(mod.__file__).resolve()
    assert expected_root in mod_path.parents, f"{mod.__name__} loaded outside bundle: {mod_path}"
eng_file = getattr(pactree_engine, "__file__", None)
assert eng_file, "pactree_engine.__file__ missing"
eng_path = pathlib.Path(eng_file).resolve()
assert expected_root in eng_path.parents, f"pactree_engine loaded outside bundle: {eng_path}"
assert b"PXR1" in eng_path.read_bytes(), (
    f"bundled pactree_engine lacks T-1049 PXR1 extension index support: {eng_path}"
)
with tempfile.TemporaryDirectory() as tmp_dir:
    smoke_pact = pathlib.Path(tmp_dir) / "pxr1-smoke.pact"
    tree = ContextTree.with_id("lens_bundle_pxr1_smoke")
    tree.save_file(str(smoke_pact))
    del tree
    writer = pactree_engine.ExtensionWriter.open(str(smoke_pact))
    writer.append([{
        "schema": "lens.bundle.smoke.v1",
        "kind": "lens.bundle.smoke.v1",
        "record_id": "pxr1-smoke-1",
        "payload": {"ok": True},
    }])
    del writer
    handle = pact_file.open_handle(smoke_pact)
    try:
        for direction in ("after", "before"):
            page = handle.extensions(kind="lens.bundle.smoke.v1", direction=direction, limit=5)
            rows = page.get("rows") if isinstance(page, dict) else None
            assert isinstance(rows, list) and len(rows) == 1, f"unexpected extensions({direction}) rows: {rows!r}"
            row = rows[0]
            assert row.get("record", {}).get("record_id") == "pxr1-smoke-1", f"unexpected record_id: {row!r}"
            ts_ns = row.get("created_at_ns")
            assert isinstance(ts_ns, int) and ts_ns > 0, f"missing created_at_ns on extension row: {row!r}"
            assert row.get("record", {}).get("created_at_ns") == ts_ns, f"record created_at_ns mismatch: {row!r}"
    finally:
        handle.close()
print(f"OK {sys.version.split()[0]} prefix={actual_prefix} pactree=PXR1")
`.trim();

  try {
    const cleanEnv = {
      HOME: cleanHome,
      PATH: "/usr/bin:/bin",
      PYTHONNOUSERSITE: "1",
      PYTHONPATH: pythonPath,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    };
    const res = spawnSync(pythonBin, ["-c", script, realDest], {
      cwd: cleanHome,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (res.status !== 0) {
      throw new Error(
        `Bundled Python clean-environment smoke check failed (exit ${res.status}):\n${res.stderr || res.stdout}`,
      );
    }
  } finally {
    await fs.rm(cleanHome, { recursive: true, force: true });
  }
}

async function findSitePackagesDir(destDir) {
  const libDir = path.join(destDir, "lib");
  const entries = await fs.readdir(libDir).catch(() => []);
  for (const entry of entries) {
    if (!/^python3\.\d+$/.test(entry)) continue;
    const sp = path.join(libDir, entry, "site-packages");
    if (await isDirectory(sp)) return sp;
  }
  return null;
}

function resolveUvBinary(env) {
  if (env.UV && env.UV.trim()) return env.UV.trim();
  const homeUv = path.join(os.homedir(), ".local", "bin", "uv");
  const probe = spawnSync("uv", ["--version"], { env, encoding: "utf8" });
  if (probe.status === 0) return "uv";
  const homeProbe = spawnSync(homeUv, ["--version"], { env, encoding: "utf8" });
  if (homeProbe.status === 0) return homeUv;
  throw new Error(
    "uv is required to bundle Lens's relocatable Python runtime (not found on PATH or ~/.local/bin/uv).",
  );
}

function readPythonVersion(pythonBin) {
  const res = spawnSync(
    pythonBin,
    ["-c", "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}')"],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (res.status !== 0) {
    throw new Error(`Failed to query Python version from ${pythonBin}: ${res.stderr}`);
  }
  const raw = res.stdout.trim();
  const [major, minor] = raw.split(".").map((n) => Number.parseInt(n, 10));
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    throw new Error(`Unexpected Python version output from ${pythonBin}: ${raw}`);
  }
  return { raw, major, minor };
}

function readPythonSoabi(pythonBin) {
  const res = spawnSync(
    pythonBin,
    ["-c", "import sysconfig; print(sysconfig.get_config_var('SOABI') or '')"],
    { encoding: "utf8", timeout: 10_000 },
  );
  return res.status === 0 ? res.stdout.trim() : "";
}

function tryRunCapture(command, args, opts) {
  const res = spawnSync(command, args, { ...opts, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : null;
}

function runCapture(command, args, opts) {
  const res = spawnSync(command, args, { ...opts, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited with ${res.status}:\n${res.stderr || res.stdout}`,
    );
  }
  return res.stdout;
}

async function runProcess(command, args, opts) {
  const child = spawn(command, args, {
    ...opts,
    stdio: "inherit",
    shell: false,
  });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${code}`);
  }
}

async function isDirectory(dir) {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function isExecutable(filePath) {
  try {
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
