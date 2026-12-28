"use strict";

const { execFile: defaultExecFile, spawn: defaultSpawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const WINDOWS_TASK_NAME = "EgregoreNexusDaemon";
const CURRENT_STATE_FILE = "current.json";
const DEFAULT_SERVICE_HEALTH_TIMEOUT_MS = 15_000;
const DEFAULT_SERVICE_HEALTH_POLL_MS = 250;
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

function execFileAsync(bin, args, opts, execFileFn = defaultExecFile) {
  return new Promise((resolve, reject) => {
    execFileFn(bin, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = String(stdout || "");
        err.stderr = String(stderr || "");
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function resolveRuntimeRoot({ platform = process.platform, env = process.env } = {}) {
  const override = env && typeof env.LENS_NEXUS_RUNTIME_ROOT === "string"
    ? env.LENS_NEXUS_RUNTIME_ROOT.trim()
    : "";
  if (override) return path.resolve(override);
  if (platform === "win32") {
    const localAppData =
      (env && typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) ||
      path.join(
        (env && typeof env.USERPROFILE === "string" && env.USERPROFILE.trim()) || os.homedir(),
        "AppData",
        "Local",
      );
    return path.join(localAppData, "Egregore", "nexus", "runtime");
  }
  if (platform === "darwin") {
    const home = (env && typeof env.HOME === "string" && env.HOME.trim()) || os.homedir();
    return path.join(home, "Library", "Application Support", "Egregore", "nexus", "runtime");
  }
  const xdgData =
    (env && typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim()) ||
    path.join((env && typeof env.HOME === "string" && env.HOME.trim()) || os.homedir(), ".local", "share");
  return path.join(xdgData, "egregore", "nexus", "runtime");
}

function validateVersionToken(version) {
  if (typeof version !== "string") return null;
  const trimmed = version.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(trimmed)) return null;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) return null;
  return trimmed;
}

function versionDirOf(runtimeRoot, version) {
  const safe = validateVersionToken(version);
  if (!safe) throw new Error(`Invalid Nexus runtime version token: ${String(version)}`);
  return path.join(runtimeRoot, "versions", safe);
}

function runtimePathsForDir(versionDir, platform = process.platform) {
  const exeSuffix = platform === "win32" ? ".exe" : "";
  return {
    versionDir,
    binDir: path.join(versionDir, "bin"),
    binaryPath: path.join(versionDir, "bin", `nexus${exeSuffix}`),
    launcherPath: path.join(versionDir, "bin", `nexus-tray${exeSuffix}`),
    manifestPath: path.join(versionDir, "manifest.json"),
  };
}

function readCurrentState(runtimeRoot, fsMod = fs) {
  const filePath = path.join(runtimeRoot, CURRENT_STATE_FILE);
  try {
    const parsed = JSON.parse(fsMod.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeCurrentState(runtimeRoot, state, fsMod = fs) {
  fsMod.mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  const target = path.join(runtimeRoot, CURRENT_STATE_FILE);
  const tmp = path.join(runtimeRoot, `${CURRENT_STATE_FILE}.${process.pid}.tmp`);
  fsMod.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fsMod.renameSync(tmp, target);
  return target;
}

function copyDirRecursive(srcDir, dstDir, fsMod = fs) {
  fsMod.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const entries = fsMod.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst, fsMod);
    } else if (entry.isFile()) {
      fsMod.copyFileSync(src, dst);
      try {
        const st = fsMod.statSync(src);
        fsMod.chmodSync(dst, st.mode);
      } catch {
        // Best-effort permission copy on Windows.
      }
    }
  }
}

/**
 * Stage a bundled Nexus runtime into `<runtimeRoot>/versions/<version>/` outside Lens's
 * install folder so Lens upgrades never contend with locked running executables.
 */
function stageVersionedRuntime({
  runtimeRoot,
  sourceBundleDir,
  version,
  platform = process.platform,
  fsMod = fs,
} = {}) {
  const safeVersion = validateVersionToken(version);
  if (!safeVersion) {
    throw new Error(`Invalid Nexus runtime version: ${String(version)}`);
  }
  const versionsRoot = path.join(runtimeRoot, "versions");
  const targetDir = path.join(versionsRoot, safeVersion);
  const targetPaths = runtimePathsForDir(targetDir, platform);

  if (fsMod.existsSync(targetPaths.binaryPath) && fsMod.existsSync(targetPaths.launcherPath)) {
    return { staged: false, reused: true, version: safeVersion, ...targetPaths };
  }

  fsMod.mkdirSync(versionsRoot, { recursive: true, mode: 0o700 });
  const stagingDir = path.join(versionsRoot, `${safeVersion}.staging-${process.pid}-${Date.now()}`);
  try {
    copyDirRecursive(sourceBundleDir, stagingDir, fsMod);
    const stagedPaths = runtimePathsForDir(stagingDir, platform);
    if (!fsMod.existsSync(stagedPaths.binaryPath)) {
      throw new Error(`Staged Nexus runtime missing daemon binary at ${stagedPaths.binaryPath}`);
    }
    if (!fsMod.existsSync(stagedPaths.launcherPath)) {
      throw new Error(`Staged Nexus runtime missing launcher binary at ${stagedPaths.launcherPath}`);
    }
    if (fsMod.existsSync(targetDir)) {
      fsMod.rmSync(targetDir, { recursive: true, force: true });
    }
    fsMod.renameSync(stagingDir, targetDir);
  } catch (err) {
    try {
      fsMod.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }

  return { staged: true, reused: false, version: safeVersion, ...targetPaths };
}

function pruneOldVersions(runtimeRoot, keepVersions, fsMod = fs) {
  const keep = new Set((keepVersions || []).filter(Boolean));
  const versionsRoot = path.join(runtimeRoot, "versions");
  let entries;
  try {
    entries = fsMod.readdirSync(versionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (keep.has(entry.name)) continue;
    const full = path.join(versionsRoot, entry.name);
    try {
      fsMod.rmSync(full, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // Best-effort cleanup; an older version briefly held by Defender is pruned next time.
    }
  }
  return removed;
}

function escapeXmlText(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function quoteWindowsTaskArg(value) {
  const trimmed = String(value || "").replace(/\\+$/, "");
  return `"${trimmed.replaceAll('"', '\\"')}"`;
}

function windowsServiceTaskXml({ launcherPath, nexusHome, userId = "" } = {}) {
  const command = escapeXmlText(launcherPath);
  const args = escapeXmlText(`--nexus-home ${quoteWindowsTaskArg(nexusHome)}`);
  const lastSep = Math.max(String(launcherPath).lastIndexOf("\\"), String(launcherPath).lastIndexOf("/"));
  const workingDir = lastSep > 0 ? escapeXmlText(String(launcherPath).slice(0, lastSep)) : "";
  const userTrimmed = typeof userId === "string" ? userId.trim() : "";
  const userXml = userTrimmed ? `      <UserId>${escapeXmlText(userTrimmed)}</UserId>\r\n` : "";
  const workingDirXml = workingDir ? `      <WorkingDirectory>${workingDir}</WorkingDirectory>\r\n` : "";

  return (
    '<?xml version="1.0" encoding="UTF-16"?>\r\n' +
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\r\n' +
    "  <RegistrationInfo>\r\n" +
    "    <Description>Egregore Nexus per-user background service</Description>\r\n" +
    "  </RegistrationInfo>\r\n" +
    "  <Triggers>\r\n" +
    "    <LogonTrigger>\r\n" +
    "      <Enabled>true</Enabled>\r\n" +
    userXml +
    "    </LogonTrigger>\r\n" +
    "  </Triggers>\r\n" +
    "  <Principals>\r\n" +
    '    <Principal id="Author">\r\n' +
    userXml +
    "      <LogonType>InteractiveToken</LogonType>\r\n" +
    "      <RunLevel>LeastPrivilege</RunLevel>\r\n" +
    "    </Principal>\r\n" +
    "  </Principals>\r\n" +
    "  <Settings>\r\n" +
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n" +
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\r\n" +
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\r\n" +
    "    <AllowHardTerminate>true</AllowHardTerminate>\r\n" +
    "    <StartWhenAvailable>true</StartWhenAvailable>\r\n" +
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>\r\n" +
    "    <IdleSettings>\r\n" +
    "      <StopOnIdleEnd>false</StopOnIdleEnd>\r\n" +
    "      <RestartOnIdle>false</RestartOnIdle>\r\n" +
    "    </IdleSettings>\r\n" +
    "    <AllowStartOnDemand>true</AllowStartOnDemand>\r\n" +
    "    <Enabled>true</Enabled>\r\n" +
    "    <Hidden>true</Hidden>\r\n" +
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>\r\n" +
    "    <WakeToRun>false</WakeToRun>\r\n" +
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r\n" +
    "    <Priority>7</Priority>\r\n" +
    "    <RestartOnFailure>\r\n" +
    "      <Interval>PT1M</Interval>\r\n" +
    "      <Count>999</Count>\r\n" +
    "    </RestartOnFailure>\r\n" +
    "  </Settings>\r\n" +
    '  <Actions Context="Author">\r\n' +
    "    <Exec>\r\n" +
    `      <Command>${command}</Command>\r\n` +
    `      <Arguments>${args}</Arguments>\r\n` +
    workingDirXml +
    "    </Exec>\r\n" +
    "  </Actions>\r\n" +
    "</Task>\r\n"
  );
}

function encodeUtf16LeWithBom(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(String(text), "utf16le")]);
}

function normalizeWinPath(p) {
  return String(p || "").trim().replace(/^["']|["']$/g, "").replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
}

function extractXmlTagText(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i");
  const m = String(xml || "").match(re);
  if (!m) return "";
  return m[1]
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .trim();
}

function expectedWindowsDaemonPipePath(nexusHome) {
  let normalized = String(nexusHome || "").replaceAll("/", "\\");
  if (normalized.startsWith("\\\\?\\")) {
    normalized = normalized.slice(4);
  }
  while (normalized.length > 1 && normalized.endsWith("\\") && !normalized.endsWith(":\\")) {
    normalized = normalized.slice(0, -1);
  }
  // Match Rust daemon_ipc.rs:695 `to_ascii_lowercase()` byte-for-byte (never Unicode-lowercase non-ASCII chars).
  normalized = normalized.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
  const bytes = Buffer.from(normalized, "utf8");
  let hash = 0xcbf29ce484222325n;
  const prime = 0x00000100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return `\\\\.\\pipe\\nexus-daemon-ipc-${hash.toString(16).padStart(16, "0")}`;
}

function parseCsvLine(line) {
  const fields = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function parseWhoamiUserCsv(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const cols = parseCsvLine(line).map((c) => c.trim());
    if (cols.length >= 2 && /^s-1-/i.test(cols[1])) {
      return { userId: cols[0] || "", sid: cols[1] };
    }
  }
  return null;
}

function parseTasklistOwnerCsv(stdout, expectedPid) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const cols = parseCsvLine(line).map((c) => c.trim());
    if (cols.length >= 7) {
      const pid = Number(cols[1]);
      if (Number.isInteger(pid) && pid === expectedPid) {
        const owner = cols[6];
        if (!owner || owner.toUpperCase() === "N/A") {
          return { available: true, inaccessible: true, user: "N/A" };
        }
        return { available: true, inaccessible: false, user: owner };
      }
    }
  }
  return { available: false, inaccessible: false, user: null };
}

function extractNexusHomeFromArgs(args) {
  const raw = String(args || "");
  const m = raw.match(/--nexus-home(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (!m) return "";
  return (m[1] || m[2] || m[3] || "").trim();
}

function isSameWindowsUser(candidateUserId, env = null, { currentSid = null, currentUserId = null } = {}) {
  const raw = String(candidateUserId || "").trim();
  if (!raw) return false;
  // Windows schtasks /Query /XML often exports a SID (S-1-5-21-...): require verified match against currentSid.
  if (/^s-1-/i.test(raw)) {
    const knownSid =
      typeof currentSid === "string" && currentSid.trim()
        ? currentSid.trim()
        : env && typeof env.USER_SID === "string" && env.USER_SID.trim()
          ? env.USER_SID.trim()
          : "";
    if (!knownSid) return false;
    return raw.toLowerCase() === knownSid.toLowerCase();
  }

  let currentUser =
    env && typeof env.USERNAME === "string" ? env.USERNAME.trim().toLowerCase() : "";
  let currentDomain =
    env && typeof env.USERDOMAIN === "string" ? env.USERDOMAIN.trim().toLowerCase() : "";
  const currentComputer =
    env && typeof env.COMPUTERNAME === "string" ? env.COMPUTERNAME.trim().toLowerCase() : "";

  if (typeof currentUserId === "string" && currentUserId.trim()) {
    const normCur = currentUserId.trim().toLowerCase();
    const curSlash = normCur.lastIndexOf("\\");
    if (curSlash >= 0) {
      const dom = normCur.slice(0, curSlash).trim();
      const usr = normCur.slice(curSlash + 1).trim();
      if (!currentUser && usr) currentUser = usr;
      if (dom && dom !== "workgroup") currentDomain = dom;
    } else if (!currentUser) {
      currentUser = normCur;
    }
  }

  // Refuse unknown principal when our own current user cannot be determined.
  if (!currentUser) return false;

  const lower = raw.toLowerCase();
  const slashIdx = lower.lastIndexOf("\\");
  if (slashIdx < 0) {
    return lower === currentUser;
  }
  const candDomain = lower.slice(0, slashIdx).trim();
  const candUser = lower.slice(slashIdx + 1).trim();
  if (candUser !== currentUser) return false;
  if (!candDomain || candDomain === "workgroup" || candDomain === ".") return true;
  const allowedDomains = [currentDomain, currentComputer].filter(
    (d) => d && d !== "workgroup",
  );
  if (allowedDomains.length === 0) return true;
  return allowedDomains.includes(candDomain);
}

/**
 * Determine whether an exported `EgregoreNexusDaemon` Task Scheduler XML belongs to our
 * Lens-managed runtime (current versioned store, Lens install dir, or legacy `daemon-task.ps1`
 * targeting one of those) for our user/SID and nexusHome. Never matches an unrelated user/home/npm install.
 */
function isOwnedWindowsTaskXml(
  taskXml,
  {
    runtimeRoot = "",
    installDir = "",
    nexusHome = "",
    env = null,
    currentSid = null,
    currentUserId = null,
    readFileFn = null,
  } = {},
) {
  if (!taskXml || typeof taskXml !== "string") return false;
  // Never claim a task containing non-Exec handlers (e.g. ComHandler).
  if (/<ComHandler\b/i.test(taskXml)) return false;

  const taskUserId = extractXmlTagText(taskXml, "UserId");
  if (taskUserId && !isSameWindowsUser(taskUserId, env, { currentSid, currentUserId })) {
    return false;
  }

  const execBlocks = [...taskXml.matchAll(/<Exec\b[^>]*>([\s\S]*?)<\/Exec>/gi)];
  if (execBlocks.length === 0) return false;

  const ownedRoots = [runtimeRoot, installDir]
    .map(normalizeWinPath)
    .filter(Boolean)
    .map((r) => `${r}\\`);
  if (ownedRoots.length === 0) return false;

  const normNexusHome = normalizeWinPath(nexusHome);
  const underOwnedRoot = (candidate) => {
    const norm = normalizeWinPath(candidate);
    if (!norm) return false;
    return ownedRoots.some((root) => norm.startsWith(root));
  };

  // Every <Exec> action in the task must belong to our runtime or Lens install dir and our nexusHome.
  for (const match of execBlocks) {
    const block = match[1];
    const command = normalizeWinPath(extractXmlTagText(block, "Command"));
    const args = extractXmlTagText(block, "Arguments");
    const argNexusHome = extractNexusHomeFromArgs(args);
    if (argNexusHome && normNexusHome && normalizeWinPath(argNexusHome) !== normNexusHome) {
      return false;
    }
    if (underOwnedRoot(command)) {
      continue;
    }
    // Legacy 0.3.6 PowerShell task pointing at `<nexusHome>\daemon-task.ps1` whose script invokes
    // a binary under our runtime root or Lens install dir.
    let legacyOwned = false;
    if (command.endsWith("powershell.exe") && nexusHome && typeof readFileFn === "function") {
      const legacyScript = normalizeWinPath(path.join(nexusHome, "daemon-task.ps1"));
      if (normalizeWinPath(args).includes(legacyScript)) {
        try {
          const scriptBody = String(readFileFn(path.join(nexusHome, "daemon-task.ps1")) || "");
          const scriptNorm = scriptBody.replaceAll("/", "\\").toLowerCase();
          const envHomeMatch = scriptBody.match(/\$env:NEXUS_HOME\s*=\s*['"]([^'"]+)['"]/i);
          const scriptArgHome = extractNexusHomeFromArgs(scriptBody);
          const homeMatches =
            (!envHomeMatch ||
              !normNexusHome ||
              normalizeWinPath(envHomeMatch[1]) === normNexusHome) &&
            (!scriptArgHome ||
              !normNexusHome ||
              normalizeWinPath(scriptArgHome) === normNexusHome);
          if (homeMatches && ownedRoots.some((root) => scriptNorm.includes(root))) {
            legacyOwned = true;
          }
        } catch {
          legacyOwned = false;
        }
      }
    }
    if (!legacyOwned) {
      return false;
    }
  }
  return true;
}

function readEndpointManifestPath(nexusHome, fsMod = fs) {
  if (!nexusHome || !fsMod) return "";
  try {
    const parsed = JSON.parse(fsMod.readFileSync(path.join(nexusHome, "daemon-ipc-endpoint.json"), "utf8"));
    const candidates = [
      parsed?.path,
      parsed?.socketPath,
      parsed?.socket_path,
      parsed?.pipe,
      parsed?.pipePath,
      parsed?.pipe_path,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) return c.trim();
    }
  } catch {
    // ignore missing/unreadable endpoint manifest
  }
  return "";
}

function parsePipeServerOwnerOutput(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const sidMatch = line.match(/\bSID=(S-1-[0-9-]+)\b/i);
    const pidMatch = line.match(/\bPID=(\d+)\b/i);
    const ownerMatch = line.match(/\bOWNER=([^\r\n;]+)/i);
    const pid = pidMatch ? Number(pidMatch[1]) : null;
    if (ownerMatch && ownerMatch[1].trim().toUpperCase() === "INACCESSIBLE") {
      return { available: true, inaccessible: true, pid, owner: "N/A" };
    }
    if (sidMatch) {
      return { available: true, inaccessible: false, pid, owner: sidMatch[1] };
    }
    if (ownerMatch && ownerMatch[1].trim()) {
      return { available: true, inaccessible: false, pid, owner: ownerMatch[1].trim() };
    }
  }
  return { available: false, inaccessible: false, pid: null, owner: null };
}

async function probeWindowsPipeServerOwner(
  pipePath,
  { env = process.env, execFileFn = defaultExecFile, commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {},
) {
  if (!pipePath || !/^\\\\\.\\pipe\\/i.test(pipePath)) {
    return { available: false, inaccessible: false, pid: null, owner: null };
  }
  // Query the Windows kernel for the actual named-pipe server PID and its token SID without
  // interpolating the pipe path into the command string (passed strictly via NEXUS_PIPE_PATH env).
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$sig = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class PipeOwnerNative {",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);",
    "  [DllImport(\"advapi32.dll\", SetLastError = true)]",
    "  public static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  public static extern bool CloseHandle(IntPtr h);",
    "}",
    "'@",
    "Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue | Out-Null",
    "$h = [PipeOwnerNative]::CreateFileW($env:NEXUS_PIPE_PATH, 0, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)",
    "if ($h -eq [IntPtr]::new(-1)) { exit 1 }",
    "$pidVal = [uint32]0",
    "$ok = [PipeOwnerNative]::GetNamedPipeServerProcessId($h, [ref]$pidVal)",
    "[void][PipeOwnerNative]::CloseHandle($h)",
    "if (-not $ok -or $pidVal -eq 0) { exit 2 }",
    "$p = [PipeOwnerNative]::OpenProcess(0x1000, $false, $pidVal)",
    "if ($p -eq [IntPtr]::Zero) { Write-Output \"PID=$pidVal;OWNER=INACCESSIBLE\"; exit 0 }",
    "$tok = [IntPtr]::Zero",
    "$tokOk = [PipeOwnerNative]::OpenProcessToken($p, 0x0008, [ref]$tok)",
    "[void][PipeOwnerNative]::CloseHandle($p)",
    "if (-not $tokOk -or $tok -eq [IntPtr]::Zero) { Write-Output \"PID=$pidVal;OWNER=INACCESSIBLE\"; exit 0 }",
    "try {",
    "  $id = New-Object System.Security.Principal.WindowsIdentity($tok)",
    "  $sid = $id.User.Value",
    "  Write-Output \"PID=$pidVal;SID=$sid\"",
    "} finally { [void][PipeOwnerNative]::CloseHandle($tok) }",
  ].join("\n");
  try {
    const res = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      {
        timeout: commandTimeoutMs,
        windowsHide: true,
        env: { ...env, NEXUS_PIPE_PATH: pipePath },
      },
      execFileFn,
    );
    return parsePipeServerOwnerOutput(res.stdout);
  } catch {
    return { available: false, inaccessible: false, pid: null, owner: null };
  }
}

function checkLiveDaemonOwnership(
  priorProbe,
  {
    nexusHome = "",
    env = null,
    currentSid = null,
    currentUserId = null,
    fsMod = null,
    processOwner = null,
    pipeServerOwner = null,
  } = {},
) {
  if (!priorProbe || typeof priorProbe !== "object") {
    return { foreign: false, unverified: false, message: null };
  }
  if (priorProbe.foreign === true) {
    return {
      foreign: true,
      unverified: false,
      message:
        typeof priorProbe.foreignMessage === "string" && priorProbe.foreignMessage.trim()
          ? priorProbe.foreignMessage.trim()
          : "A Nexus daemon belonging to another home or another user is running; Lens left it untouched.",
    };
  }
  if (!priorProbe.ok && (priorProbe.reason === "EACCES" || priorProbe.reason === "EPERM")) {
    return {
      foreign: true,
      unverified: false,
      message:
        "A Nexus daemon owned by another user is occupying the local IPC endpoint; Lens left it untouched.",
    };
  }

  // Production-shaped Windows endpoint check: verify the named pipe matches our nexusHome's FNV-1a pipe name
  // even when the probe was indeterminate (e.g. ipc_timeout).
  const candidatePath =
    (typeof priorProbe.socketPath === "string" && priorProbe.socketPath.trim()) ||
    (typeof priorProbe.path === "string" && priorProbe.path.trim()) ||
    (priorProbe.ok ? readEndpointManifestPath(nexusHome, fsMod) : "");
  const isWindowsPipe = Boolean(candidatePath && /^\\\\[^\\]+\\pipe\\/i.test(candidatePath));
  if (isWindowsPipe && nexusHome) {
    const expectedPipe = expectedWindowsDaemonPipePath(nexusHome);
    if (candidatePath.toLowerCase() !== expectedPipe.toLowerCase()) {
      return {
        foreign: true,
        unverified: false,
        message: `The running Nexus IPC pipe (${candidatePath}) does not match this Nexus home; Lens left it untouched.`,
      };
    }
  }

  if (!priorProbe.ok) {
    return { foreign: false, unverified: false, message: null };
  }

  const probeHome =
    typeof priorProbe.nexusHome === "string" && priorProbe.nexusHome.trim()
      ? priorProbe.nexusHome.trim()
      : typeof priorProbe.nexus_home === "string" && priorProbe.nexus_home.trim()
        ? priorProbe.nexus_home.trim()
        : "";
  if (probeHome && nexusHome && normalizeWinPath(probeHome) !== normalizeWinPath(nexusHome)) {
    return {
      foreign: true,
      unverified: false,
      message: `A Nexus daemon belonging to another home (${probeHome}) is running; Lens left it untouched.`,
    };
  }

  let verifiedOwner = false;

  if (pipeServerOwner && pipeServerOwner.available) {
    if (pipeServerOwner.inaccessible) {
      return {
        foreign: true,
        unverified: false,
        message:
          "A Nexus daemon owned by another user (inaccessible pipe server owner) is running; Lens left it untouched.",
      };
    }
    if (pipeServerOwner.owner) {
      if (!isSameWindowsUser(pipeServerOwner.owner, env, { currentSid, currentUserId })) {
        return {
          foreign: true,
          unverified: false,
          message: `A Nexus daemon owned by another user (${pipeServerOwner.owner}) is running on the IPC pipe; Lens left it untouched.`,
        };
      }
      verifiedOwner = true;
    }
  }

  const probeUser =
    typeof priorProbe.user === "string" && priorProbe.user.trim()
      ? priorProbe.user.trim()
      : typeof priorProbe.ownerUser === "string" && priorProbe.ownerUser.trim()
        ? priorProbe.ownerUser.trim()
        : "";
  if (probeUser) {
    if (!isSameWindowsUser(probeUser, env, { currentSid, currentUserId })) {
      return {
        foreign: true,
        unverified: false,
        message: `A Nexus daemon owned by another user (${probeUser}) is running; Lens left it untouched.`,
      };
    }
    verifiedOwner = true;
  }

  if (processOwner && processOwner.available) {
    if (processOwner.inaccessible) {
      return {
        foreign: true,
        unverified: false,
        message:
          "A Nexus daemon owned by another user (inaccessible process owner) is running; Lens left it untouched.",
      };
    }
    if (processOwner.user) {
      if (!isSameWindowsUser(processOwner.user, env, { currentSid, currentUserId })) {
        return {
          foreign: true,
          unverified: false,
          message: `A Nexus daemon owned by another user (${processOwner.user}) is running; Lens left it untouched.`,
        };
      }
      verifiedOwner = true;
    }
  }

  // On a live Windows named pipe, require positive owner verification (pipe server SID/owner,
  // verified PID owner, or verified principal). Never assume ownership when lookup is unavailable.
  if (isWindowsPipe && !verifiedOwner) {
    return {
      foreign: false,
      unverified: true,
      message:
        "Lens could not verify the owner of the running Nexus Windows IPC pipe; Lens left it untouched.",
    };
  }

  return { foreign: false, unverified: false, message: null };
}

function parseWorkingAgentsFromRoster(parsed) {
  if (!parsed || typeof parsed !== "object" || parsed.ok === false) {
    return { ok: false, unknown: true, workingAgents: [], reason: "roster_error" };
  }
  const agents = parsed?.result?.agents;
  if (!Array.isArray(agents)) {
    return { ok: false, unknown: true, workingAgents: [], reason: "roster_missing_agents" };
  }
  const workingAgents = [];
  for (const item of agents) {
    if (!item || typeof item !== "object") continue;
    const kind = String(item.kind || "").trim().toLowerCase();
    if (kind !== "agent") continue;
    const computer = String(item.computer || "").trim().toLowerCase();
    if (computer && computer !== "local") continue;
    const remoteNode = String(item.computerName || item.node || "").trim();
    if (remoteNode) continue;
    if (item.active === false) continue;
    const presence = String(item.presence || "").trim().toLowerCase();
    if (presence === "offline") continue;

    const openQuestions = Array.isArray(item.openQuestions) ? item.openQuestions : [];
    const paused = item.paused === true;
    const waiting = presence === "waiting" || openQuestions.length > 0 || paused;
    const turnActive = item.turnActive === true;
    const bgTasks = Number.isFinite(Number(item.backgroundTasks)) ? Number(item.backgroundTasks) : 0;
    const activelyWorking =
      !waiting && (presence === "busy" || presence === "working" || turnActive || bgTasks > 0);
    if (activelyWorking) {
      const agentId = String(item.agentId || "").trim();
      const name = String(item.name || "").trim() || agentId || "agent";
      const currentWork = String(item.currentWork || "").trim() || null;
      workingAgents.push({ agentId, name, currentWork });
    }
  }
  return { ok: true, unknown: false, workingAgents, reason: null };
}

function queryDaemonWorkingAgents(nexusHome, timeoutMs = DEFAULT_SERVICE_HEALTH_TIMEOUT_MS, fsMod = fs) {
  let info = null;
  try {
    info = JSON.parse(fsMod.readFileSync(path.join(nexusHome, "daemon-ipc-endpoint.json"), "utf8"));
  } catch {
    return Promise.resolve({ ok: false, unknown: true, workingAgents: [], reason: "endpoint_missing" });
  }
  const rawPath =
    typeof info?.path === "string" && info.path.trim()
      ? info.path.trim()
      : typeof info?.socketPath === "string" && info.socketPath.trim()
        ? info.socketPath.trim()
        : typeof info?.socket_path === "string" && info.socket_path.trim()
          ? info.socket_path.trim()
          : typeof info?.pipe === "string" && info.pipe.trim()
            ? info.pipe.trim()
            : typeof info?.pipePath === "string" && info.pipePath.trim()
              ? info.pipePath.trim()
              : typeof info?.pipe_path === "string" && info.pipe_path.trim()
                ? info.pipe_path.trim()
                : "";
  if (!rawPath || typeof info?.token !== "string" || !info.token) {
    return Promise.resolve({ ok: false, unknown: true, workingAgents: [], reason: "endpoint_invalid" });
  }

  const body = Buffer.from(
    JSON.stringify({
      version: 1,
      requestId: crypto.randomUUID(),
      token: info.token,
      caller: {
        name: "operator",
        project: "default",
        sessionId: "local-operator",
        runtimeId: "local-operator",
        kind: "human",
        tier: "admin",
      },
      call: { mode: "query", method: "agents.roster", params: {} },
    }),
  );
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };
    const socket = net.createConnection({ path: rawPath });
    let answer = Buffer.alloc(0);
    const timer = setTimeout(
      () => finish({ ok: false, unknown: true, workingAgents: [], reason: "ipc_timeout" }),
      timeoutMs,
    );
    if (typeof timer.unref === "function") timer.unref();
    socket.once("error", (err) =>
      finish({ ok: false, unknown: true, workingAgents: [], reason: err?.code || "ipc_error" }),
    );
    socket.once("close", () =>
      finish({ ok: false, unknown: true, workingAgents: [], reason: "ipc_closed" }),
    );
    socket.once("connect", () => socket.write(Buffer.concat([head, body])));
    socket.on("data", (chunk) => {
      answer = Buffer.concat([answer, chunk]);
      if (answer.length < 4) return;
      const frameLen = answer.readUInt32BE(0);
      if (frameLen > 4 * 1024 * 1024) {
        finish({ ok: false, unknown: true, workingAgents: [], reason: "frame_too_large" });
        return;
      }
      if (answer.length < 4 + frameLen) return;
      try {
        const parsed = JSON.parse(answer.subarray(4, 4 + frameLen).toString("utf8"));
        finish(parseWorkingAgentsFromRoster(parsed));
      } catch {
        finish({ ok: false, unknown: true, workingAgents: [], reason: "invalid_json" });
      }
    });
  });
}

function currentWindowsUserId(env = process.env) {
  const user = env && typeof env.USERNAME === "string" ? env.USERNAME.trim() : "";
  if (!user) return "";
  const domain = env && typeof env.USERDOMAIN === "string" ? env.USERDOMAIN.trim() : "";
  const computer = env && typeof env.COMPUTERNAME === "string" ? env.COMPUTERNAME.trim() : "";
  // On non-domain Windows machines, USERDOMAIN is often "WORKGROUP", which schtasks /Create /XML
  // rejects with "No mapping between account names and security IDs was done". Prefer COMPUTERNAME.
  if (domain && domain.toUpperCase() !== "WORKGROUP") {
    return `${domain}\\${user}`;
  }
  return computer ? `${computer}\\${user}` : user;
}

async function resolveWindowsUserPrincipal({
  env = process.env,
  execFileFn = defaultExecFile,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) {
  let userId = "";
  let sid =
    env && typeof env.USER_SID === "string" && env.USER_SID.trim() ? env.USER_SID.trim() : null;
  try {
    const res = await execFileAsync(
      "whoami.exe",
      ["/user", "/fo", "csv", "/nh"],
      { timeout: commandTimeoutMs, env },
      execFileFn,
    );
    const parsed = parseWhoamiUserCsv(res.stdout);
    if (parsed) {
      if (parsed.userId && !parsed.userId.toUpperCase().startsWith("WORKGROUP\\")) {
        userId = parsed.userId;
      }
      if (parsed.sid) sid = parsed.sid;
    }
  } catch {
    // Fall back to bare whoami.exe / env.
  }
  if (!userId) {
    try {
      const res = await execFileAsync("whoami.exe", [], { timeout: commandTimeoutMs, env }, execFileFn);
      const trimmed = String(res.stdout || "").trim().split(/\r?\n/)[0]?.trim() || "";
      if (trimmed && !trimmed.toUpperCase().startsWith("WORKGROUP\\")) {
        userId = trimmed;
      }
    } catch {
      // Fall back to environment-derived COMPUTERNAME\USERNAME.
    }
  }
  if (!userId) {
    userId = currentWindowsUserId(env);
  }
  return { userId, sid };
}

async function resolveWindowsTaskUserId({
  env = process.env,
  execFileFn = defaultExecFile,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) {
  const principal = await resolveWindowsUserPrincipal({ env, execFileFn, commandTimeoutMs });
  return principal.userId;
}

async function probeWindowsProcessOwner(
  pid,
  { env = process.env, execFileFn = defaultExecFile, commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { available: false, inaccessible: false, user: null };
  }
  try {
    const res = await execFileAsync(
      "tasklist.exe",
      ["/FI", `PID eq ${pid}`, "/V", "/FO", "CSV", "/NH"],
      { timeout: commandTimeoutMs, env },
      execFileFn,
    );
    return parseTasklistOwnerCsv(res.stdout, pid);
  } catch {
    return { available: false, inaccessible: false, user: null };
  }
}

function extractProbeIdentity(probe) {
  if (!probe || typeof probe !== "object") return null;
  const bootId =
    typeof probe.daemonBootId === "string" && probe.daemonBootId.trim()
      ? probe.daemonBootId.trim()
      : typeof probe.bootId === "string" && probe.bootId.trim()
        ? probe.bootId.trim()
        : null;
  const pid = Number.isInteger(probe.pid) && probe.pid > 0 ? probe.pid : null;
  if (!bootId && !pid) return null;
  return { bootId, pid };
}

function isConfirmedDaemonAbsent(probe) {
  if (!probe || typeof probe !== "object") return false;
  if (probe.ok !== false) return false;
  if (probe.indeterminate === true) return false;
  if (extractProbeIdentity(probe)) return false;
  if (!probe.reason) return true;
  return /^(endpoint_missing|enoent|econnrefused|ipc_down|stopped|not_running|unhealthy)$/i.test(
    String(probe.reason).trim(),
  );
}

function isIndeterminateProbe(probe) {
  if (!probe || typeof probe !== "object") return true;
  if (probe.ok === true) return false;
  return !isConfirmedDaemonAbsent(probe);
}

function isSameProbeIdentity(liveProbe, priorIdentity) {
  if (!priorIdentity) return false;
  const live = liveProbe && liveProbe.ok ? extractProbeIdentity(liveProbe) : null;
  if (!live) return true;
  if (priorIdentity.bootId) {
    if (!live.bootId) return true;
    return live.bootId === priorIdentity.bootId;
  }
  if (priorIdentity.pid) {
    if (!live.pid) return true;
    return live.pid === priorIdentity.pid;
  }
  return false;
}

function buildReplacementGuard(priorProbe) {
  if (!priorProbe || (priorProbe.ok === false && isConfirmedDaemonAbsent(priorProbe))) {
    return null;
  }
  return {
    priorHealthy: true,
    identity: extractProbeIdentity(priorProbe),
    observedStopped: false,
  };
}

function isReplacementProbeVerified(liveProbe, replacementGuard) {
  if (!liveProbe || !liveProbe.ok) return false;
  if (!replacementGuard || !replacementGuard.priorHealthy) return true;
  const live = extractProbeIdentity(liveProbe);
  if (!live) return false;
  if (replacementGuard.identity) {
    return !isSameProbeIdentity(liveProbe, replacementGuard.identity);
  }
  return Boolean(replacementGuard.observedStopped);
}

function inferInstallDirFromBundle(sourceBundleDir) {
  if (!sourceBundleDir || typeof sourceBundleDir !== "string") return "";
  const norm = sourceBundleDir.replaceAll("/", "\\").replace(/\\+$/, "");
  const suffix = "\\resources\\nexus";
  if (norm.toLowerCase().endsWith(suffix)) {
    return norm.slice(0, norm.length - suffix.length);
  }
  return "";
}

function createWindowsServiceController(options = {}) {
  const {
    runtimeRoot,
    nexusHome,
    installDir = "",
    platform = process.platform,
    env = process.env,
    fsMod = fs,
    execFileFn = defaultExecFile,
    spawnFn = defaultSpawn,
    probeHealth = async () => ({ ok: false }),
    probeProcessOwner = null,
    probePipeServerOwner = null,
    queryWorkingAgents = null,
    confirmUpgradeWithActiveAgents = null,
    healthTimeoutMs = DEFAULT_SERVICE_HEALTH_TIMEOUT_MS,
    healthPollMs = DEFAULT_SERVICE_HEALTH_POLL_MS,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
    log = () => {},
  } = options;

  const readFileUtf8 = (p) => fsMod.readFileSync(p, "utf8");

  function effectiveInstallDir(sourceBundleDir = "") {
    if (installDir && String(installDir).trim()) return String(installDir).trim();
    const inferred = inferInstallDirFromBundle(sourceBundleDir);
    if (inferred) return inferred;
    const localAppData = env && typeof env.LOCALAPPDATA === "string" ? env.LOCALAPPDATA.trim() : "";
    return localAppData ? path.win32.join(localAppData, "Programs", "Egregore Lens") : "";
  }

  async function queryTaskXml() {
    try {
      const res = await execFileAsync(
        "schtasks.exe",
        ["/Query", "/TN", WINDOWS_TASK_NAME, "/XML"],
        { timeout: commandTimeoutMs },
        execFileFn,
      );
      return { exists: true, confirmedMissing: false, xml: res.stdout, queryError: null };
    } catch (err) {
      const msg = `${err?.stderr || ""} ${err?.message || ""}`;
      const confirmedMissing = /cannot find the file|not found|does not exist/i.test(msg);
      return {
        exists: false,
        confirmedMissing,
        xml: "",
        queryError: confirmedMissing ? null : (err && err.message ? err.message : String(err)),
      };
    }
  }

  let cachedPrincipal = null;

  async function getCurrentPrincipal() {
    if (cachedPrincipal) return cachedPrincipal;
    cachedPrincipal = await resolveWindowsUserPrincipal({ env, execFileFn, commandTimeoutMs });
    return cachedPrincipal;
  }

  async function taskIsOwned(taskInfo, sourceBundleDir = "") {
    if (!taskInfo || !taskInfo.exists) return false;
    const taskUserId = extractXmlTagText(taskInfo.xml, "UserId");
    const principal = taskUserId ? await getCurrentPrincipal() : { userId: "", sid: null };
    return isOwnedWindowsTaskXml(taskInfo.xml, {
      runtimeRoot,
      installDir: effectiveInstallDir(sourceBundleDir),
      nexusHome,
      env,
      currentSid: principal.sid,
      currentUserId: principal.userId,
      readFileFn: readFileUtf8,
    });
  }

  async function inspectLiveDaemonOwnership(probe) {
    if (!probe || typeof probe !== "object") return { foreign: false, unverified: false, message: null };
    const candidatePath =
      (typeof probe.socketPath === "string" && probe.socketPath.trim()) ||
      (typeof probe.path === "string" && probe.path.trim()) ||
      (probe.ok ? readEndpointManifestPath(nexusHome, fsMod) : "");
    const isWindowsPipe = Boolean(candidatePath && /^\\\\[^\\]+\\pipe\\/i.test(candidatePath));
    // Short-circuit immediately when the Windows pipe name already belongs to another home
    // (avoids spawning pipe-owner or tasklist probes for a mismatched pipe).
    if (isWindowsPipe && nexusHome) {
      const expectedPipe = expectedWindowsDaemonPipePath(nexusHome);
      if (candidatePath.toLowerCase() !== expectedPipe.toLowerCase()) {
        return {
          foreign: true,
          unverified: false,
          message: `The running Nexus IPC pipe (${candidatePath}) does not match this Nexus home; Lens left it untouched.`,
        };
      }
    }

    let pipeServerOwner = null;
    if (probe.ok && isWindowsPipe) {
      if (typeof probePipeServerOwner === "function") {
        try {
          pipeServerOwner = await probePipeServerOwner(candidatePath, probe);
        } catch {
          pipeServerOwner = null;
        }
      } else {
        pipeServerOwner = await probeWindowsPipeServerOwner(candidatePath, {
          env,
          execFileFn,
          commandTimeoutMs,
        });
      }
    }

    let processOwner = null;
    const pidToCheck =
      Number.isInteger(probe.pid) && probe.pid > 0
        ? probe.pid
        : pipeServerOwner && Number.isInteger(pipeServerOwner.pid) && pipeServerOwner.pid > 0
          ? pipeServerOwner.pid
          : null;
    if (probe.ok && pidToCheck) {
      if (typeof probeProcessOwner === "function") {
        try {
          processOwner = await probeProcessOwner(pidToCheck);
        } catch {
          processOwner = null;
        }
      } else {
        processOwner = await probeWindowsProcessOwner(pidToCheck, {
          env,
          execFileFn,
          commandTimeoutMs,
        });
      }
    }

    const needsPrincipal = Boolean(
      probe.user ||
        probe.ownerUser ||
        (pipeServerOwner && pipeServerOwner.available && pipeServerOwner.owner && !pipeServerOwner.inaccessible) ||
        (processOwner && processOwner.available && processOwner.user && !processOwner.inaccessible),
    );
    const principal = needsPrincipal ? await getCurrentPrincipal() : { userId: "", sid: null };
    return checkLiveDaemonOwnership(probe, {
      nexusHome,
      env,
      currentSid: principal.sid,
      currentUserId: principal.userId,
      fsMod,
      processOwner,
      pipeServerOwner,
    });
  }

  async function validateOwnershipForLifecycle({ sourceBundleDir = "", existingTask = null, probe = null } = {}) {
    const taskInfo = existingTask || (await queryTaskXml());
    if (!taskInfo.confirmedMissing && !(await taskIsOwned(taskInfo, sourceBundleDir))) {
      const isForeign = taskInfo.exists;
      return {
        ok: false,
        taskInfo,
        foreignTaskDetected: isForeign,
        taskQueryUnverified: !isForeign,
        foreignDaemonDetected: false,
        daemonOwnerUnverified: false,
        queryError: taskInfo.queryError || null,
        reason: isForeign ? "foreign_task_exists" : "task_query_unverified",
        message: isForeign
          ? "Another EgregoreNexusDaemon scheduled task (from a different install, home, or user) already exists on this computer; Lens left it untouched."
          : "Windows did not allow verifying the existing EgregoreNexusDaemon scheduled task; Lens left it untouched.",
      };
    }
    const live = probe !== null ? probe : await probeHealth();
    const liveOwnership = await inspectLiveDaemonOwnership(live);
    if (liveOwnership.foreign || liveOwnership.unverified) {
      return {
        ok: false,
        taskInfo,
        probe: live,
        foreignTaskDetected: false,
        taskQueryUnverified: false,
        foreignDaemonDetected: Boolean(liveOwnership.foreign),
        daemonOwnerUnverified: Boolean(liveOwnership.unverified),
        reason: liveOwnership.foreign ? "foreign_daemon_running" : "daemon_owner_unverified",
        message: liveOwnership.message,
      };
    }
    return { ok: true, taskInfo, probe: live };
  }

  async function inspectWorkingAgents() {
    const fn =
      typeof queryWorkingAgents === "function"
        ? queryWorkingAgents
        : () => queryDaemonWorkingAgents(nexusHome, healthTimeoutMs, fsMod);
    try {
      const res = await fn();
      if (!res || typeof res !== "object" || res.ok !== true || !Array.isArray(res.workingAgents)) {
        return {
          ok: false,
          unknown: true,
          workingAgents: [],
          reason: (res && res.reason) || "unknown_activity",
        };
      }
      return {
        ok: true,
        unknown: false,
        workingAgents: res.workingAgents,
        reason: null,
      };
    } catch (err) {
      return {
        ok: false,
        unknown: true,
        workingAgents: [],
        reason: err && err.message ? err.message : "query_failed",
      };
    }
  }

  async function registerTaskForLauncher(launcherPath) {
    fsMod.mkdirSync(nexusHome, { recursive: true, mode: 0o700 });
    const xmlPath = path.join(nexusHome, `daemon-task.${process.pid}.xml`);
    const userId = await resolveWindowsTaskUserId({ env, execFileFn, commandTimeoutMs });
    const xml = windowsServiceTaskXml({
      launcherPath,
      nexusHome,
      userId,
    });
    fsMod.writeFileSync(xmlPath, encodeUtf16LeWithBom(xml));
    try {
      await execFileAsync(
        "schtasks.exe",
        ["/Create", "/TN", WINDOWS_TASK_NAME, "/XML", xmlPath, "/F"],
        { timeout: commandTimeoutMs },
        execFileFn,
      );
    } finally {
      try {
        fsMod.rmSync(xmlPath, { force: true });
      } catch {
        // ignore
      }
    }
    // Remove obsolete 0.3.6 PowerShell wrapper once replaced by the console-free launcher task.
    try {
      fsMod.rmSync(path.join(nexusHome, "daemon-task.ps1"), { force: true });
    } catch {
      // ignore
    }
  }

  async function waitForHealthy(timeoutMs = healthTimeoutMs, { replacementGuard = null } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastProbe = null;
    while (Date.now() < deadline) {
      const probe = await probeHealth();
      lastProbe = probe;
      if (probe && probe.ok && isReplacementProbeVerified(probe, replacementGuard)) {
        return { ok: true, probe };
      }
      await sleepFn(healthPollMs);
    }
    const finalProbe = await probeHealth();
    if (finalProbe && finalProbe.ok && isReplacementProbeVerified(finalProbe, replacementGuard)) {
      return { ok: true, probe: finalProbe };
    }
    return {
      ok: false,
      probe: finalProbe || lastProbe,
      unchangedIdentity: Boolean(
        replacementGuard &&
          finalProbe &&
          finalProbe.ok &&
          !isReplacementProbeVerified(finalProbe, replacementGuard),
      ),
    };
  }

  async function waitForStopped(timeoutMs = Math.min(healthTimeoutMs, 5000)) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const probe = await probeHealth();
      if (isConfirmedDaemonAbsent(probe)) return true;
      await sleepFn(healthPollMs);
    }
    const finalProbe = await probeHealth();
    return isConfirmedDaemonAbsent(finalProbe);
  }

  async function stopService({
    sourceBundleDir = "",
    existingTask = null,
    fallbackBinaryPath = null,
    ownershipVerified = false,
  } = {}) {
    let taskInfo = existingTask;
    if (!ownershipVerified) {
      const check = await validateOwnershipForLifecycle({ sourceBundleDir, existingTask });
      if (!check.ok) {
        log("lens.nexus.service.stop_foreign_refused", {
          reason: check.reason,
          message: check.message,
        });
        return check;
      }
      taskInfo = check.taskInfo;
    }

    const state = readCurrentState(runtimeRoot, fsMod);
    // Prefer signaling the running native nexus-tray.exe so it drains nexus.exe cleanly and
    // releases its single-instance named mutex before Task Scheduler /End.
    if (state?.activeLauncherPath && fsMod.existsSync(state.activeLauncherPath)) {
      try {
        await execFileAsync(
          state.activeLauncherPath,
          ["--nexus-home", nexusHome, "--stop"],
          { timeout: commandTimeoutMs, env: { ...env, NEXUS_HOME: nexusHome } },
          execFileFn,
        );
      } catch {
        // Fall through to daemon stop + owned Task Scheduler /End.
      }
    }
    // Orderly IPC shutdown via `nexus daemon stop` works for both versioned installs and an older
    // pre-service daemon (e.g. a 0.3.7 child of an old Lens or a 0.3.6 PowerShell task with no current.json).
    const stopBinary =
      state?.activeBinaryPath && fsMod.existsSync(state.activeBinaryPath)
        ? state.activeBinaryPath
        : fallbackBinaryPath && fsMod.existsSync(fallbackBinaryPath)
          ? fallbackBinaryPath
          : null;
    if (stopBinary) {
      try {
        await execFileAsync(
          stopBinary,
          ["daemon", "stop"],
          { timeout: commandTimeoutMs, env: { ...env, NEXUS_HOME: nexusHome } },
          execFileFn,
        );
        await waitForStopped();
      } catch {
        // Fall through to owned Task Scheduler /End so a non-responsive service still stops.
      }
    }
    // Never call /End on an unrelated same-name task belonging to a separate user install.
    const resolvedTask = taskInfo || (await queryTaskXml());
    if (await taskIsOwned(resolvedTask, sourceBundleDir)) {
      try {
        await execFileAsync(
          "schtasks.exe",
          ["/End", "/TN", WINDOWS_TASK_NAME],
          { timeout: commandTimeoutMs },
          execFileFn,
        );
        await waitForStopped(Math.min(healthTimeoutMs, 2000));
      } catch {
        // Task may already be stopped.
      }
    }
    return { ok: true };
  }

  function launchDetachedTray(launcherPath) {
    const child = spawnFn(launcherPath, ["--nexus-home", nexusHome], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...env, NEXUS_HOME: nexusHome },
    });
    if (child && typeof child.unref === "function") {
      child.unref();
    }
  }

  async function startService(
    fallbackLauncherPath = null,
    { replacementGuard = null, taskVerifiedOwned = false, sourceBundleDir = "" } = {},
  ) {
    if (!taskVerifiedOwned) {
      const taskInfo = await queryTaskXml();
      if (!(await taskIsOwned(taskInfo, sourceBundleDir))) {
        if (taskInfo.exists || !taskInfo.confirmedMissing) {
          return {
            ok: false,
            foreignTaskDetected: taskInfo.exists,
            taskQueryUnverified: !taskInfo.exists,
            queryError: taskInfo.queryError || null,
            reason: taskInfo.exists ? "foreign_task_exists" : "task_query_unverified",
            probe: await probeHealth(),
            usedDirectFallback: false,
            autostartWarning: null,
          };
        }
        const state = readCurrentState(runtimeRoot, fsMod);
        const launcher = fallbackLauncherPath || state?.activeLauncherPath;
        if (launcher && fsMod.existsSync(launcher)) {
          launchDetachedTray(launcher);
          const res = await waitForHealthy(healthTimeoutMs, { replacementGuard });
          return {
            ...res,
            usedDirectFallback: true,
            autostartWarning:
              "No owned Nexus logon task is registered; Nexus was started directly in the system tray for this session.",
          };
        }
        return { ok: false, probe: await probeHealth(), usedDirectFallback: false, autostartWarning: null };
      }
    }
    try {
      await execFileAsync(
        "schtasks.exe",
        ["/Run", "/TN", WINDOWS_TASK_NAME],
        { timeout: commandTimeoutMs },
        execFileFn,
      );
      const res = await waitForHealthy(healthTimeoutMs, { replacementGuard });
      return { ...res, usedDirectFallback: false, autostartWarning: null };
    } catch (err) {
      const state = readCurrentState(runtimeRoot, fsMod);
      const launcher = fallbackLauncherPath || state?.activeLauncherPath;
      if (launcher && fsMod.existsSync(launcher)) {
        const detail = err && err.message ? err.message : String(err);
        const autostartWarning =
          "Windows did not allow starting the scheduled task; Nexus was started directly in the system tray for this session and may not start automatically at next sign-in.";
        log("lens.nexus.service.schtasks_run_fallback", {
          error: detail,
          launcher,
        });
        launchDetachedTray(launcher);
        const res = await waitForHealthy(healthTimeoutMs, { replacementGuard });
        return {
          ...res,
          usedDirectFallback: true,
          autostartWarning,
        };
      }
      throw err;
    }
  }

  async function restartService({ sourceBundleDir = "" } = {}) {
    const check = await validateOwnershipForLifecycle({ sourceBundleDir });
    if (!check.ok) {
      log("lens.nexus.service.restart_foreign_refused", {
        reason: check.reason,
        message: check.message,
      });
      return check;
    }
    const replacementGuard = buildReplacementGuard(check.probe);
    const state = readCurrentState(runtimeRoot, fsMod);
    if (state?.activeLauncherPath && fsMod.existsSync(state.activeLauncherPath)) {
      try {
        await execFileAsync(
          state.activeLauncherPath,
          ["--nexus-home", nexusHome, "--restart"],
          { timeout: commandTimeoutMs, env: { ...env, NEXUS_HOME: nexusHome } },
          execFileFn,
        );
        const healthy = await waitForHealthy(healthTimeoutMs, { replacementGuard });
        if (healthy.ok) return healthy;
      } catch {
        // Fall back to full stop + start if nexus-tray was not running.
      }
    }
    await stopService({ sourceBundleDir, existingTask: check.taskInfo, ownershipVerified: true });
    if (replacementGuard) {
      const postStop = await probeHealth();
      if (isConfirmedDaemonAbsent(postStop)) {
        replacementGuard.observedStopped = true;
      }
    }
    return startService(null, { replacementGuard, sourceBundleDir });
  }

  async function installOrUpdate({ sourceBundleDir, version }) {
    const staged = stageVersionedRuntime({
      runtimeRoot,
      sourceBundleDir,
      version,
      platform,
      fsMod,
    });
    const prevState = readCurrentState(runtimeRoot, fsMod);
    const prevVersion =
      prevState?.activeVersion && prevState.activeVersion !== staged.version
        ? prevState.activeVersion
        : null;
    const prevPaths = prevVersion
      ? runtimePathsForDir(versionDirOf(runtimeRoot, prevVersion), platform)
      : null;
    const hasValidPrevious = Boolean(
      prevPaths &&
        fsMod.existsSync(prevPaths.binaryPath) &&
        fsMod.existsSync(prevPaths.launcherPath),
    );

    const existingTask = await queryTaskXml();
    // Ownership gate: require verified task absence OR verified ownership before touching
    // Task Scheduler (/End, /Create /F, or /Run). Never overwrite or run a foreign or
    // unreadable (e.g. Access is denied) same-name task.
    if (!existingTask.confirmedMissing && !(await taskIsOwned(existingTask, sourceBundleDir))) {
      const isForeign = existingTask.exists;
      log(
        isForeign
          ? "lens.nexus.service.foreign_task_refused"
          : "lens.nexus.service.task_query_unverified",
        {
          taskName: WINDOWS_TASK_NAME,
          error: existingTask.queryError || null,
        },
      );
      return {
        ok: false,
        rolledBack: false,
        foreignTaskDetected: isForeign,
        taskQueryUnverified: !isForeign,
        queryError: existingTask.queryError || null,
        message: isForeign
          ? "Another EgregoreNexusDaemon scheduled task (from a different install, home, or user) already exists on this computer; Lens left it untouched."
          : "Windows did not allow verifying the existing EgregoreNexusDaemon scheduled task; Lens left it untouched.",
        failedVersion: staged.version,
        activeDir: staged.versionDir,
        binaryPath: staged.binaryPath,
        launcherPath: staged.launcherPath,
        reason: isForeign ? "foreign_task_exists" : "task_query_unverified",
        probe: await probeHealth(),
      };
    }

    const taskCommand = normalizeWinPath(extractXmlTagText(existingTask.xml, "Command"));
    const targetLauncherNorm = normalizeWinPath(staged.launcherPath);
    const taskPointsToTarget = existingTask.exists && taskCommand === targetLauncherNorm;

    // Fast path: task already points at this exact version and daemon is healthy.
    if (taskPointsToTarget && prevState?.activeVersion === staged.version) {
      const live = await probeHealth();
      const liveOwnership = await inspectLiveDaemonOwnership(live);
      if (liveOwnership.foreign || liveOwnership.unverified) {
        log("lens.nexus.service.foreign_daemon_refused", {
          reason: liveOwnership.foreign ? "foreign_daemon_running" : "daemon_owner_unverified",
          message: liveOwnership.message,
        });
        return {
          ok: false,
          rolledBack: false,
          foreignDaemonDetected: Boolean(liveOwnership.foreign),
          daemonOwnerUnverified: Boolean(liveOwnership.unverified),
          message: liveOwnership.message,
          failedVersion: staged.version,
          activeDir: staged.versionDir,
          binaryPath: staged.binaryPath,
          launcherPath: staged.launcherPath,
          reason: liveOwnership.foreign ? "foreign_daemon_running" : "daemon_owner_unverified",
          probe: live,
        };
      }
      if (live && live.ok) {
        return {
          ok: true,
          action: "connected",
          autostartRegistered: prevState.autostartRegistered !== false,
          autostartWarning: prevState.autostartWarning || null,
          version: staged.version,
          previousVersion: prevState.previousVersion || null,
          activeDir: staged.versionDir,
          binaryPath: staged.binaryPath,
          launcherPath: staged.launcherPath,
          probe: live,
        };
      }
      if (isConfirmedDaemonAbsent(live)) {
        // Service registered at this version and confirmed stopped: start it.
        const started = await startService(staged.launcherPath, {
          taskVerifiedOwned: true,
          sourceBundleDir,
        });
        if (started.ok) {
          const autostartRegistered = !started.usedDirectFallback;
          const autostartWarning = started.autostartWarning || null;
          if (started.usedDirectFallback) {
            writeCurrentState(
              runtimeRoot,
              {
                ...prevState,
                autostartRegistered,
                autostartWarning,
                updatedAt: new Date().toISOString(),
              },
              fsMod,
            );
          }
          return {
            ok: true,
            action: started.usedDirectFallback ? "started_without_task" : "started",
            autostartRegistered,
            autostartWarning,
            version: staged.version,
            previousVersion: prevState.previousVersion || null,
            activeDir: staged.versionDir,
            binaryPath: staged.binaryPath,
            launcherPath: staged.launcherPath,
            probe: started.probe,
          };
        }
      }
    }

    // Snapshot the currently running daemon BEFORE stopping so we:
    // 1. Refuse to touch a foreign daemon (different home/pipe or different user),
    // 2. Ask before stopping if any agent turn is running OR health/activity is indeterminate,
    // 3. Verify a real replacement daemon took over before committing or pruning.
    const priorProbe = await probeHealth();
    const priorOwnership = await inspectLiveDaemonOwnership(priorProbe);
    if (priorOwnership.foreign || priorOwnership.unverified) {
      log("lens.nexus.service.foreign_daemon_refused", {
        reason: priorOwnership.foreign ? "foreign_daemon_running" : "daemon_owner_unverified",
        message: priorOwnership.message,
      });
      return {
        ok: false,
        rolledBack: false,
        foreignDaemonDetected: Boolean(priorOwnership.foreign),
        daemonOwnerUnverified: Boolean(priorOwnership.unverified),
        message: priorOwnership.message,
        failedVersion: staged.version,
        activeDir: staged.versionDir,
        binaryPath: staged.binaryPath,
        launcherPath: staged.launcherPath,
        reason: priorOwnership.foreign ? "foreign_daemon_running" : "daemon_owner_unverified",
        probe: priorProbe,
      };
    }

    const priorIndeterminate = isIndeterminateProbe(priorProbe);
    if ((priorProbe && priorProbe.ok) || priorIndeterminate) {
      const activity = priorIndeterminate
        ? {
            ok: false,
            unknown: true,
            workingAgents: [],
            reason: (priorProbe && priorProbe.reason) || "indeterminate_health",
          }
        : await inspectWorkingAgents();
      if (!activity.ok || activity.workingAgents.length > 0) {
        let approved = false;
        if (typeof confirmUpgradeWithActiveAgents === "function") {
          try {
            approved = Boolean(
              await confirmUpgradeWithActiveAgents({
                workingAgents: activity.workingAgents,
                unknownActivity: !activity.ok,
                indeterminateHealth: priorIndeterminate,
                probeReason: priorIndeterminate ? (priorProbe && priorProbe.reason) || "unknown" : null,
                targetVersion: staged.version,
                previousVersion: prevVersion,
              }),
            );
          } catch {
            approved = false;
          }
        }
        if (!approved) {
          const reason = priorIndeterminate
            ? "upgrade_deferred_unverified_daemon"
            : "upgrade_deferred_active_agents";
          const message = priorIndeterminate
            ? "Nexus update postponed because the running Nexus health check did not complete; restart Nexus when ready."
            : !activity.ok
              ? "Nexus update postponed because Lens could not verify whether agents are still working; restart Nexus when ready."
              : `Nexus update postponed while ${activity.workingAgents.length} agent${activity.workingAgents.length === 1 ? " is" : "s are"} working; restart Nexus when ready.`;
          log("lens.nexus.service.upgrade_deferred_active_agents", {
            reason,
            targetVersion: staged.version,
            workingCount: activity.workingAgents.length,
            unknownActivity: !activity.ok,
            indeterminateHealth: priorIndeterminate,
          });
          return {
            ok: false,
            deferred: true,
            rolledBack: false,
            reason,
            message,
            workingAgents: activity.workingAgents,
            unknownActivity: !activity.ok,
            indeterminateHealth: priorIndeterminate,
            failedVersion: staged.version,
            activeVersion: prevVersion,
            activeDir: prevPaths?.versionDir || staged.versionDir,
            binaryPath: prevPaths?.binaryPath || staged.binaryPath,
            launcherPath: prevPaths?.launcherPath || staged.launcherPath,
            probe: priorProbe,
          };
        }
      }
    }

    const replacementGuard = buildReplacementGuard(priorProbe);

    // Stop previous owned service (or old 0.3.7 child / 0.3.6 task), point task to new versioned launcher, start, verify.
    await stopService({
      sourceBundleDir,
      existingTask,
      fallbackBinaryPath: staged.binaryPath,
      ownershipVerified: true,
    });
    if (replacementGuard) {
      const postStop = await probeHealth();
      if (isConfirmedDaemonAbsent(postStop)) {
        replacementGuard.observedStopped = true;
      }
    }
    let taskUpdatedToStaged = false;
    let autostartRegistered = true;
    let autostartWarning = null;
    try {
      await registerTaskForLauncher(staged.launcherPath);
      taskUpdatedToStaged = true;
    } catch (err) {
      autostartRegistered = false;
      const detail = err && err.message ? err.message : String(err);
      autostartWarning =
        "Windows did not allow registering the logon task; Nexus is running in the system tray for this session but will not start automatically at next sign-in.";
      log("lens.nexus.service.task_register_denied_fallback", {
        error: detail,
        launcher: staged.launcherPath,
      });
    }
    const started = taskUpdatedToStaged
      ? await startService(staged.launcherPath, {
          replacementGuard,
          taskVerifiedOwned: true,
          sourceBundleDir,
        })
      : await (async () => {
          launchDetachedTray(staged.launcherPath);
          const res = await waitForHealthy(healthTimeoutMs, { replacementGuard });
          return { ...res, usedDirectFallback: true, autostartWarning };
        })();

    if (started.usedDirectFallback) {
      autostartRegistered = false;
      if (!autostartWarning && started.autostartWarning) {
        autostartWarning = started.autostartWarning;
      }
    }

    if (started.ok) {
      writeCurrentState(
        runtimeRoot,
        {
          activeVersion: staged.version,
          previousVersion: hasValidPrevious ? prevVersion : null,
          activeDir: staged.versionDir,
          activeBinaryPath: staged.binaryPath,
          activeLauncherPath: staged.launcherPath,
          autostartRegistered,
          autostartWarning,
          updatedAt: new Date().toISOString(),
        },
        fsMod,
      );
      // Only remove older versions AFTER the new version's replacement identity is proven healthy.
      const pruned = pruneOldVersions(runtimeRoot, [staged.version], fsMod);
      const action = !autostartRegistered
        ? "started_without_task"
        : prevVersion
          ? "upgraded"
          : "installed";
      log("lens.nexus.service.ready", {
        action,
        version: staged.version,
        previousVersion: prevVersion,
        autostartRegistered,
        pruned,
      });
      return {
        ok: true,
        action,
        autostartRegistered,
        autostartWarning,
        version: staged.version,
        previousVersion: prevVersion,
        activeDir: staged.versionDir,
        binaryPath: staged.binaryPath,
        launcherPath: staged.launcherPath,
        probe: started.probe,
      };
    }

    const failReason = started.unchangedIdentity
      ? "replacement_not_verified"
      : "service_start_unhealthy";

    // Health check failed (or old daemon never stopped): roll back task to previous healthy
    // version when available without pruning the previous version.
    if (hasValidPrevious && prevPaths) {
      log("lens.nexus.service.rollback", {
        failedVersion: staged.version,
        restoringVersion: prevVersion,
        reason: failReason,
      });
      if (!started.unchangedIdentity) {
        await stopService({ sourceBundleDir, ownershipVerified: true });
      }
      let taskRestoredToPrevious = false;
      let taskRestoreFailed = false;
      let rollbackAutostartWarning = null;
      if (taskUpdatedToStaged) {
        try {
          await registerTaskForLauncher(prevPaths.launcherPath);
          taskRestoredToPrevious = true;
        } catch (err) {
          taskRestoreFailed = true;
          const detail = err && err.message ? err.message : String(err);
          rollbackAutostartWarning =
            "Windows did not allow restoring the logon task to the previous Nexus version; the previous version was started directly in the system tray for this session, and the scheduled task still points to the failed version.";
          log("lens.nexus.service.rollback_task_restore_failed", {
            failedVersion: staged.version,
            restoringVersion: prevVersion,
            error: detail,
          });
        }
      }
      let restored;
      if (started.unchangedIdentity) {
        restored = await waitForHealthy(healthTimeoutMs);
      } else if (taskRestoreFailed) {
        // Never call schtasks /Run when restoring the task failed: it still points to broken staged version.
        launchDetachedTray(prevPaths.launcherPath);
        restored = {
          ...(await waitForHealthy(healthTimeoutMs)),
          usedDirectFallback: true,
          autostartWarning: rollbackAutostartWarning,
        };
      } else {
        restored = await startService(prevPaths.launcherPath, {
          taskVerifiedOwned: taskRestoredToPrevious,
          sourceBundleDir,
        });
      }
      const rollbackAutostartRegistered = !taskRestoreFailed && !restored.usedDirectFallback;
      if (!rollbackAutostartWarning && restored.autostartWarning) {
        rollbackAutostartWarning = restored.autostartWarning;
      }
      if (!rollbackAutostartRegistered && rollbackAutostartWarning) {
        writeCurrentState(
          runtimeRoot,
          {
            ...(prevState || {}),
            activeVersion: prevVersion,
            activeDir: prevPaths.versionDir,
            activeBinaryPath: prevPaths.binaryPath,
            activeLauncherPath: prevPaths.launcherPath,
            autostartRegistered: false,
            autostartWarning: rollbackAutostartWarning,
            updatedAt: new Date().toISOString(),
          },
          fsMod,
        );
      }
      return {
        ok: false,
        rolledBack: true,
        rollbackHealthy: Boolean(restored.ok),
        taskRestoreFailed,
        autostartRegistered: rollbackAutostartRegistered,
        autostartWarning: rollbackAutostartWarning,
        failedVersion: staged.version,
        activeVersion: prevVersion,
        activeDir: prevPaths.versionDir,
        binaryPath: prevPaths.binaryPath,
        launcherPath: prevPaths.launcherPath,
        reason: started.unchangedIdentity
          ? "replacement_not_verified_rolled_back"
          : "new_version_unhealthy_rolled_back",
        probe: restored.probe,
      };
    }

    return {
      ok: false,
      rolledBack: false,
      autostartRegistered,
      autostartWarning,
      failedVersion: staged.version,
      activeDir: staged.versionDir,
      binaryPath: staged.binaryPath,
      launcherPath: staged.launcherPath,
      reason: failReason,
      probe: started.probe,
    };
  }

  return {
    installOrUpdate,
    startService,
    stopService,
    restartService,
    queryTaskXml,
  };
}

module.exports = {
  WINDOWS_TASK_NAME,
  CURRENT_STATE_FILE,
  resolveRuntimeRoot,
  validateVersionToken,
  versionDirOf,
  runtimePathsForDir,
  readCurrentState,
  writeCurrentState,
  stageVersionedRuntime,
  pruneOldVersions,
  windowsServiceTaskXml,
  encodeUtf16LeWithBom,
  isOwnedWindowsTaskXml,
  expectedWindowsDaemonPipePath,
  isConfirmedDaemonAbsent,
  isIndeterminateProbe,
  checkLiveDaemonOwnership,
  parseWorkingAgentsFromRoster,
  queryDaemonWorkingAgents,
  createWindowsServiceController,
};
