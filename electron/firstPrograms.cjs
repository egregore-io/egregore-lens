const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const overrides = {
  agy: ["NEXUS_AGY_BIN", "NEXUS_ANTIGRAVITY_BIN"],
  claude: ["NEXUS_CLAUDE_BIN", "CLAUDE_CODE_EXECUTABLE"],
  codex: ["NEXUS_CODEX_BIN", "CODEX_PATH"],
  opencode: ["NEXUS_OPENCODE_BIN"],
};

function envGet(env, key, isWin) {
  if (!env || typeof env !== "object") return undefined;
  if (!isWin) return env[key];
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) return env[key];
  const target = key.toLowerCase();
  for (const [k, value] of Object.entries(env)) {
    if (k.toLowerCase() === target && value !== undefined) return value;
  }
  return undefined;
}

function resolveHome(env, homeDir, isWin, pathMod) {
  if (isWin) {
    const profile = envGet(env, "USERPROFILE", true)?.trim();
    if (profile) return profile;
    const drive = envGet(env, "HOMEDRIVE", true)?.trim();
    const homePath = envGet(env, "HOMEPATH", true)?.trim();
    if (drive && homePath) return `${drive}${homePath}`;
  }
  const home = envGet(env, "HOME", isWin)?.trim();
  if (home) return home;
  try {
    const fallback = homeDir();
    if (fallback && pathMod.isAbsolute(fallback)) return fallback;
  } catch {
    /* An incomplete search cannot prove absence. */
  }
  return "";
}

function parsePathEntries(rawPath, isWin, pathMod, delimiter) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { dirs: [], complete: false };
  }
  const rawEntries = rawPath.split(delimiter);
  const dirs = [];
  if (isWin) {
    let complete = true;
    for (const raw of rawEntries) {
      const stripped = raw.trim().replace(/^"+|"+$/g, "");
      if (!stripped) continue;
      if (pathMod.isAbsolute(stripped)) dirs.push(stripped);
      else complete = false;
    }
    return { dirs, complete: complete && dirs.length > 0 };
  }
  let complete = true;
  for (const entry of rawEntries) {
    if (pathMod.isAbsolute(entry)) dirs.push(entry);
    else complete = false;
  }
  return { dirs, complete };
}

function userHarnessDirs(kind, home, env, isWin, pathMod) {
  const dirs = [];
  const pushUnique = (dir) => {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  };
  if (kind === "opencode") {
    pushUnique(pathMod.join(home, ".opencode", "bin"));
    pushUnique(pathMod.join(home, ".local", "bin"));
    pushUnique(pathMod.join(home, ".bun", "bin"));
  } else if (kind === "codex") {
    pushUnique(pathMod.join(home, ".local", "bin"));
    pushUnique(pathMod.join(home, ".cargo", "bin"));
  } else {
    pushUnique(pathMod.join(home, ".local", "bin"));
  }

  let complete = true;
  if (isWin) {
    const appData = envGet(env, "APPDATA", true)?.trim();
    if (appData && pathMod.isAbsolute(appData)) {
      pushUnique(pathMod.join(appData, "npm"));
    } else {
      complete = false;
    }
    const localAppData = envGet(env, "LOCALAPPDATA", true)?.trim();
    if (localAppData && pathMod.isAbsolute(localAppData)) {
      if (kind === "agy") {
        pushUnique(pathMod.join(localAppData, "agy", "bin"));
      }
      const programDir = {
        opencode: "opencode",
        claude: "claude-code",
        codex: "codex",
        agy: "Antigravity",
      }[kind];
      if (programDir) pushUnique(pathMod.join(localAppData, "Programs", programDir));
      // Winget creates portable/CLI links here (often absent from an already-running process PATH).
      pushUnique(pathMod.join(localAppData, "Microsoft", "WinGet", "Links"));
    } else {
      complete = false;
    }
    const scoop = envGet(env, "SCOOP", true)?.trim();
    if (scoop && pathMod.isAbsolute(scoop)) {
      pushUnique(pathMod.join(scoop, "shims"));
    }
    pushUnique(pathMod.join(home, "scoop", "shims"));
    const scoopGlobal = envGet(env, "SCOOP_GLOBAL", true)?.trim();
    if (scoopGlobal && pathMod.isAbsolute(scoopGlobal)) {
      pushUnique(pathMod.join(scoopGlobal, "shims"));
    }
    const choco = envGet(env, "ChocolateyInstall", true)?.trim();
    if (choco && pathMod.isAbsolute(choco)) {
      pushUnique(pathMod.join(choco, "bin"));
    }
    const programData = (envGet(env, "ProgramData", true) ?? envGet(env, "ALLUSERSPROFILE", true))?.trim();
    if (programData && pathMod.isAbsolute(programData)) {
      pushUnique(pathMod.join(programData, "chocolatey", "bin"));
      pushUnique(pathMod.join(programData, "scoop", "shims"));
    }
  }
  return { dirs, complete };
}

function candidateNames(kind, isWin) {
  if (!isWin) return [kind];
  if (kind === "claude") return ["claude.exe", "claude.cmd"];
  if (kind === "agy") return ["agy.exe", "agy.cmd"];
  if (kind === "codex") return ["codex.exe"];
  if (kind === "opencode") return ["opencode.exe"];
  return [`${kind}.exe`];
}

function opencodePackageCandidates(dir, platform, arch, pathMod) {
  const isWin = platform === "win32";
  const exeName = isWin ? "opencode.exe" : "opencode";
  const suffix =
    platform === "win32" && arch === "x64" ? "windows-x64"
    : platform === "win32" && arch === "arm64" ? "windows-arm64"
    : platform === "darwin" && arch === "x64" ? "darwin-x64"
    : platform === "darwin" && arch === "arm64" ? "darwin-arm64"
    : platform === "linux" && arch === "x64" ? "linux-x64"
    : platform === "linux" && arch === "arm64" ? "linux-arm64"
    : null;
  const packageNames = suffix
    ? arch === "x64"
      ? [`opencode-${suffix}-baseline`, `opencode-${suffix}`]
      : [`opencode-${suffix}`, `opencode-${suffix}-baseline`]
    : [];
  const scopedCliNames = suffix
    ? arch === "x64"
      ? [`cli-${suffix}-baseline`, `cli-${suffix}`]
      : [`cli-${suffix}`, `cli-${suffix}-baseline`]
    : [];

  const moduleRoots = [pathMod.join(dir, "node_modules")];
  const parent = pathMod.dirname(dir);
  if (parent && parent !== dir) {
    moduleRoots.push(pathMod.join(parent, "lib", "node_modules"));
    moduleRoots.push(pathMod.join(parent, "node_modules"));
  }

  const out = [];
  for (const modules of moduleRoots) {
    const scopedRoot = pathMod.join(modules, "@opencode");
    const scopedCli = pathMod.join(scopedRoot, "cli");
    out.push(pathMod.join(scopedCli, "bin", exeName));
    for (const pkg of scopedCliNames) {
      out.push(pathMod.join(scopedRoot, pkg, "bin", exeName));
      out.push(pathMod.join(scopedCli, "node_modules", "@opencode", pkg, "bin", exeName));
    }
    for (const pkg of packageNames) {
      out.push(pathMod.join(scopedCli, "node_modules", pkg, "bin", exeName));
    }
    // Legacy opencode-ai package binary paths.
    out.push(pathMod.join(modules, "opencode-ai", "bin", "opencode.exe"));
    for (const pkg of packageNames) {
      out.push(pathMod.join(modules, pkg, "bin", exeName));
      out.push(pathMod.join(modules, "opencode-ai", "node_modules", pkg, "bin", exeName));
    }
  }
  return out;
}

async function executable(file, isWin) {
  try {
    if (!(await fs.promises.stat(file)).isFile()) return false;
    await fs.promises.access(file, isWin ? fs.constants.R_OK : fs.constants.X_OK);
    return true;
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes(error.code) ? false : null;
  }
}

// Presence only. Never execute a program or expose paths to the renderer.
async function firstPrograms(env = process.env, homeDir = os.homedir, opts = {}) {
  const options = typeof homeDir === "object" && homeDir !== null ? homeDir : opts;
  const resolveHomeFn = typeof homeDir === "function" ? homeDir : options.homeDir ?? os.homedir;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const isWin = platform === "win32";
  const pathMod = options.path ?? path;
  const delimiter = options.delimiter ?? (isWin ? ";" : ":");

  const home = resolveHome(env, resolveHomeFn, isWin, pathMod);
  const knownHome = !!home && pathMod.isAbsolute(home);
  const rawPath = envGet(env, "PATH", isWin);
  const parsedPath = parsePathEntries(rawPath, isWin, pathMod, delimiter);

  return Object.fromEntries(await Promise.all(Object.entries(overrides).map(async ([kind, keys]) => {
    const override = keys.map(key => envGet(env, key, isWin)?.trim()).find(Boolean);
    if (override) {
      return [kind, (pathMod.isAbsolute(override) && await executable(override, isWin)) || null];
    }

    const dirs = new Set(parsedPath.dirs);
    let userComplete = knownHome;
    if (knownHome) {
      const user = userHarnessDirs(kind, home, env, isWin, pathMod);
      for (const dir of user.dirs) dirs.add(dir);
      userComplete = user.complete;
    }
    const complete = knownHome && userComplete && parsedPath.complete;

    const candidates = [];
    const names = candidateNames(kind, isWin);
    for (const dir of dirs) {
      for (const name of names) candidates.push(pathMod.join(dir, name));
      if (kind === "opencode") {
        for (const pkgCandidate of opencodePackageCandidates(dir, platform, arch, pathMod)) {
          candidates.push(pkgCandidate);
        }
      }
    }

    const results = await Promise.all(candidates.map(candidate => executable(candidate, isWin)));
    return [kind, results.includes(true) ? true : complete && !results.includes(null) ? false : null];
  })));
}

module.exports = {
  firstPrograms,
  _internal: { parsePathEntries, userHarnessDirs, candidateNames, opencodePackageCandidates },
};
