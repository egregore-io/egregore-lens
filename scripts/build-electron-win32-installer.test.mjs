import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nsiPath = path.join(root, "scripts", "windows", "lens-installer.nsi");

test("Windows NSIS installer uses zlib, single-instance mutex, staged atomic swap, and 30s lock retry", async () => {
  const nsi = await fs.readFile(nsiPath, "utf8");

  assert.match(nsi, /^\s*SetCompressor\s+zlib\b/m, "must use non-solid zlib for fast startup and install");
  assert.doesNotMatch(nsi, /SetCompressor\s+\/SOLID\s+lzma/i, "must not use slow solid LZMA");
  assert.match(nsi, /RequestExecutionLevel\s+user\b/, "must remain per-user without admin UAC");
  assert.match(nsi, /Caption\s+"\$\{INSTALLER_CAPTION\}"/, "must show an immediate titled progress window");
  assert.match(nsi, /CreateMutexW.*INSTALLER_MUTEX/, "must enforce a single installer instance via mutex");
  assert.match(nsi, /\$1 == 183/, "must detect ERROR_ALREADY_EXISTS and bring first window forward");
  assert.match(nsi, /SetForegroundWindow/, "must bring the running installer window to the foreground");
  assert.match(nsi, /SetOverwrite\s+try\b/, "must never show NSIS built-in Abort/Retry/Ignore modal");
  assert.match(nsi, /\$INSTDIR\.staging-\$Pid-\$AttemptNum/, "must unpack into an INSTDIR-relative sibling staging directory");
  assert.match(nsi, /\$INSTDIR\.old-\$Pid-\$AttemptNum/, "must use an INSTDIR-relative attempt-scoped backup directory");
  assert.match(nsi, /VerifyStagedPayload/, "must verify every staged file and size before swap");
  assert.match(nsi, /verify-staged-payload\.ps1/, "must run verify-staged-payload.ps1 before swap");
  assert.match(nsi, /stop-own-processes\.ps1/, "must run stop-own-processes.ps1 scoped to install dir");
  assert.doesNotMatch(nsi, /taskkill\.exe.*\/IM\s+nexus\.exe/i, "must never kill unrelated Nexus processes by image name");
  assert.match(nsi, /MoveFileExW/, "must swap staging and target directories via rename");
  assert.match(nsi, /MOVE_MAX_RETRIES\s+120/, "must retry locked directory renames for 30s (120 * 250ms)");
  assert.match(nsi, /MB_RETRYCANCEL.*\/SD IDCANCEL/, "must default silent mode to IDCANCEL on Retry/Cancel prompts");
  assert.match(nsi, /RMDir\s+\/r\s+\/REBOOTOK\s+"\$BackupDir"/, "must clean up backup directory without blocking launch");

  const stopPs1 = await fs.readFile(path.join(root, "scripts", "windows", "stop-own-processes.ps1"), "utf8");
  assert.match(stopPs1, /\$exePath\.StartsWith\(\$root,\s*\[System\.StringComparison\]::OrdinalIgnoreCase\)/, "must scope process termination strictly to owned roots including InstallDir");
  assert.match(stopPs1, /Test-OwnedPath\s+\(\[string\]\$p\.ExecutablePath\)/, "must check each process ExecutablePath against owned roots");
  assert.match(stopPs1, /@\(\s*'daemon'\s*,\s*'stop'\s*\)|daemon stop/, "must gracefully stop our own bundled Nexus before killing");

  assert.match(nsi, /remove-own-nexus-service\.ps1/, "uninstall must clean up Lens-managed Windows Nexus service");
  const removeSvcPs1 = await fs.readFile(
    path.join(root, "scripts", "windows", "remove-own-nexus-service.ps1"),
    "utf8",
  );
  assert.match(removeSvcPs1, /EgregoreNexusDaemon/, "must target EgregoreNexusDaemon");
  assert.match(removeSvcPs1, /Egregore\\nexus\\runtime/, "must scope task ownership to Lens runtime store or InstallDir");
  assert.match(removeSvcPs1, /schtasks\.exe \/Delete \/TN \$taskName \/F/, "must delete owned task on uninstall");

  const verifyPs1 = await fs.readFile(path.join(root, "scripts", "windows", "verify-staged-payload.ps1"), "utf8");
  assert.match(verifyPs1, /install-manifest\.txt/, "must verify against build-time install-manifest.txt");
  assert.match(verifyPs1, /EnumerateFiles/, "must use single-pass .NET DirectoryInfo.EnumerateFiles for <3s verification");
  assert.match(verifyPs1, /\$actualSize -ne \$expectedSize/, "must verify exact byte size of every staged file");
  assert.match(verifyPs1, /\\\\\?\\/, "must handle long Windows paths (>260 chars)");
  assert.match(nsi, /Checking installed files\.\.\./, "must display honest progress text during verification");
  assert.match(nsi, /install\.log/, "must write diagnostic installer log");
  assert.match(nsi, /could not verify the unpacked files/, "must report honest verification failure reason");
  assert.match(
    nsi,
    /WriteUninstaller "\$StagingDir\\Uninstall\.exe"[\s\S]*?SetOutPath "\$TEMP"[\s\S]*?Call MoveDirWithRetry/,
    "must reset SetOutPath out of $StagingDir before MoveDirWithRetry so installer CWD never locks staging rename",
  );
});

test("Windows installer build script writes build-time install-manifest.txt", async () => {
  const buildScript = await fs.readFile(
    path.join(root, "scripts", "build-electron-win32-installer.mjs"),
    "utf8",
  );
  assert.match(buildScript, /writeInstallManifest/);
  assert.match(buildScript, /install-manifest\.txt/);
});

test("the installed app loads Nexus without borrowing the checkout's SDK or ws", async (t) => {
  const { stampReleaseChannel, verifyNexusPackage } = await import("./verify-nexus-package.mjs");
  const payload = await fs.mkdtemp(path.join(root, "package-check-"));
  t.after(() => fs.rm(payload, { recursive: true, force: true }));
  const modules = path.join(payload, "resources", "app", "node_modules");
  for (const name of ["ws", "@egregore/nexus-sdk"]) {
    await fs.cp(path.join(root, "node_modules", name), path.join(modules, name), { recursive: true });
  }
  await fs.mkdir(path.join(payload, "resources", "nexus"));
  await stampReleaseChannel(payload, true);
  await verifyNexusPackage(payload);
  for (const entry of ["ws", "@egregore/nexus-sdk", "@egregore/nexus-sdk/dist/objects.mjs"]) {
    const source = path.join(modules, entry);
    await fs.rename(source, source + ".absent");
    await assert.rejects(verifyNexusPackage(payload));
    await fs.rename(source + ".absent", source);
  }
});

test("Lens and Nexus must both carry the requested package channel", async (t) => {
  const { stampReleaseChannel, verifyReleaseChannel } = await import("./verify-nexus-package.mjs");
  const payload = await fs.mkdtemp(path.join(root, "channel-check-"));
  t.after(() => fs.rm(payload, { recursive: true, force: true }));
  const resources = path.join(payload, "resources");
  await fs.mkdir(path.join(resources, "nexus", "bin"), { recursive: true });
  for (const channel of ["canary", "released"]) {
    const env = { LENS_RELEASE_CHANNEL: channel };
    await stampReleaseChannel(payload, true, env);
    await verifyReleaseChannel(payload, env);
    for (const dir of [resources, path.join(resources, "nexus")]) {
      const file = path.join(dir, "RELEASE-CHANNEL");
      assert.equal(await fs.readFile(file, "utf8"), channel + "\n");
      await fs.unlink(file);
      await assert.rejects(verifyReleaseChannel(payload, env), /RELEASE-CHANNEL/);
      await fs.writeFile(file, "dev\n");
      await assert.rejects(verifyReleaseChannel(payload, env), /RELEASE-CHANNEL/);
      await stampReleaseChannel(payload, true, env);
    }
  }
  await fs.writeFile(path.join(resources, "nexus", "bin", "RELEASE-CHANNEL"), "canary\n");
  await assert.rejects(verifyReleaseChannel(payload, { LENS_RELEASE_CHANNEL: "released" }), /RELEASE-CHANNEL/);
});
