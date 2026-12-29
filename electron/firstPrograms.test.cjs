const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {firstPrograms, _internal} = require("./firstPrograms.cjs");

test("first program check finds executable files without running them", {skip:process.platform !== "linux"}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lens-programs-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  await fs.mkdir(path.join(root, "agy"));
  await fs.mkdir(path.join(root, ".opencode/bin"),{recursive:true});
  await fs.writeFile(path.join(root, "codex"), "", {mode:0o600});
  await fs.writeFile(path.join(root, ".opencode/bin/opencode"), "", {mode:0o700});
  await fs.symlink(path.join(root, ".opencode/bin/opencode"), path.join(root,"claude"));
  assert.deepEqual(await firstPrograms({PATH:root, HOME:root}), {claude:true, codex:null, agy:false, opencode:true});
});

test("honors explicit executable overrides and keeps incomplete searches unknown", {skip:process.platform !== "linux"}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lens-programs-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const bin = path.join(root,".local/bin");
  await fs.mkdir(bin,{recursive:true});
  const file = path.join(bin,"claude");
  await fs.writeFile(file,"",{mode:0o700});
  assert.equal((await firstPrograms({PATH:root},()=>root)).claude,true);
  for (const kind of ["agy","claude","opencode","codex"]) {
    const key = "NEXUS_"+kind.toUpperCase()+"_BIN";
    assert.equal((await firstPrograms({PATH:root,HOME:root,[key]:file}))[kind],true);
    assert.equal((await firstPrograms({PATH:root,HOME:root,[key]:file+".missing"}))[kind],null);
  }
  for (const PATH of [undefined,"",root+":relative",root+":"]) {
    assert.equal((await firstPrograms({HOME:root,PATH})).codex,null);
  }
  assert.equal((await firstPrograms({PATH:root},()=>{throw Error();})).codex,null);
});

test("windows lookup finds .exe, .cmd shims, %APPDATA%\\npm, @opencode/cli, and per-user folders", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lens-programs-win-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));

  const pathDir = path.join(root, "bin");
  const appData = path.join(root, "AppData", "Roaming");
  const npmDir = path.join(appData, "npm");
  const localAppData = path.join(root, "AppData", "Local");
  const agyProgDir = path.join(localAppData, "Programs", "Antigravity");
  const opencodeCliBin = path.join(npmDir, "node_modules", "@opencode", "cli", "bin");

  await fs.mkdir(pathDir, {recursive:true});
  await fs.mkdir(npmDir, {recursive:true});
  await fs.mkdir(agyProgDir, {recursive:true});
  await fs.mkdir(opencodeCliBin, {recursive:true});

  // claude via npm .cmd shim, agy via %LOCALAPPDATA%\Programs\Antigravity\agy.exe,
  // opencode via @opencode/cli native binary under %APPDATA%\npm\node_modules, codex absent.
  await fs.writeFile(path.join(npmDir, "claude.cmd"), "@echo off\r\n");
  await fs.writeFile(path.join(agyProgDir, "agy.exe"), "");
  await fs.writeFile(path.join(opencodeCliBin, "opencode.exe"), "");

  // Case-insensitive Path key, quoted entry, and trailing ';' (standard on Windows).
  const winEnv = {
    Path: `"${pathDir}";`,
    UserProfile: root,
    AppData: appData,
    LocalAppData: localAppData,
  };
  const winOpts = { platform: "win32", arch: "x64", delimiter: ";" };

  assert.deepEqual(
    await firstPrograms(winEnv, () => root, winOpts),
    { agy: true, claude: true, codex: false, opencode: true },
  );

  // opencode.cmd alone without native opencode.exe must NOT report opencode as installed.
  await fs.rm(path.join(opencodeCliBin, "opencode.exe"));
  await fs.writeFile(path.join(npmDir, "opencode.cmd"), "@echo off\r\n");
  assert.equal((await firstPrograms(winEnv, () => root, winOpts)).opencode, false);

  // Scoped platform package (@opencode/cli-windows-x64-baseline/bin/opencode.exe) is detected.
  const scopedPkgBin = path.join(npmDir, "node_modules", "@opencode", "cli-windows-x64-baseline", "bin");
  await fs.mkdir(scopedPkgBin, {recursive:true});
  await fs.writeFile(path.join(scopedPkgBin, "opencode.exe"), "");
  assert.equal((await firstPrograms(winEnv, () => root, winOpts)).opencode, true);

  // codex.exe in %USERPROFILE%\.cargo\bin is detected; codex.cmd alone is not (matches Nexus).
  await fs.writeFile(path.join(npmDir, "codex.cmd"), "@echo off\r\n");
  assert.equal((await firstPrograms(winEnv, () => root, winOpts)).codex, false);
  const cargoBin = path.join(root, ".cargo", "bin");
  await fs.mkdir(cargoBin, {recursive:true});
  await fs.writeFile(path.join(cargoBin, "codex.exe"), "");
  assert.equal((await firstPrograms(winEnv, () => root, winOpts)).codex, true);

  // Explicit override takes priority; missing override stays unknown (null), never false.
  const customExe = path.join(pathDir, "custom-codex.exe");
  await fs.writeFile(customExe, "");
  assert.equal(
    (await firstPrograms({ ...winEnv, nexus_codex_bin: customExe }, () => root, winOpts)).codex,
    true,
  );
  assert.equal(
    (await firstPrograms({ ...winEnv, NEXUS_CODEX_BIN: customExe + ".missing" }, () => root, winOpts)).codex,
    null,
  );

  // Incomplete Windows environment (missing APPDATA or LOCALAPPDATA or empty/relative Path) stays null.
  await fs.rm(path.join(cargoBin, "codex.exe"));
  assert.equal(
    (await firstPrograms({ Path: pathDir, UserProfile: root, LocalAppData: localAppData }, () => root, winOpts)).codex,
    null,
  );
  assert.equal(
    (await firstPrograms({ Path: pathDir, UserProfile: root, AppData: appData }, () => root, winOpts)).codex,
    null,
  );
  for (const PathVal of [undefined, "", `${pathDir};relative`]) {
    assert.equal(
      (await firstPrograms({ Path: PathVal, UserProfile: root, AppData: appData, LocalAppData: localAppData }, () => root, winOpts)).codex,
      null,
    );
  }
});

test("win32 path parsing handles drive letters, quotes, trailing semicolons, and user dirs", () => {
  const parsed = _internal.parsePathEntries(
    '"C:\\Program Files\\nodejs";C:\\Users\\user\\AppData\\Local\\agy\\bin;;',
    true,
    path.win32,
    ";",
  );
  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.dirs, [
    "C:\\Program Files\\nodejs",
    "C:\\Users\\user\\AppData\\Local\\agy\\bin",
  ]);

  const user = _internal.userHarnessDirs(
    "opencode",
    "C:\\Users\\user",
    { AppData: "C:\\Users\\user\\AppData\\Roaming", LocalAppData: "C:\\Users\\user\\AppData\\Local" },
    true,
    path.win32,
  );
  assert.equal(user.complete, true);
  assert.ok(user.dirs.includes("C:\\Users\\user\\AppData\\Roaming\\npm"));
  assert.ok(user.dirs.includes("C:\\Users\\user\\AppData\\Local\\Programs\\opencode"));
  assert.ok(user.dirs.includes("C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Links"));
  assert.ok(user.dirs.includes("C:\\Users\\user\\scoop\\shims"));
  assert.ok(user.dirs.includes("C:\\Users\\user\\.opencode\\bin"));

  const agyUser = _internal.userHarnessDirs(
    "agy",
    "C:\\Users\\user",
    {
      AppData: "C:\\Users\\user\\AppData\\Roaming",
      LocalAppData: "C:\\Users\\user\\AppData\\Local",
      SCOOP: "D:\\scoop",
      SCOOP_GLOBAL: "D:\\scoop-global",
      ChocolateyInstall: "C:\\ProgramData\\chocolatey",
      ProgramData: "C:\\ProgramData",
    },
    true,
    path.win32,
  );
  assert.ok(agyUser.dirs.includes("C:\\Users\\user\\AppData\\Local\\agy\\bin"));
  assert.ok(agyUser.dirs.includes("D:\\scoop\\shims"));
  assert.ok(agyUser.dirs.includes("D:\\scoop-global\\shims"));
  assert.ok(agyUser.dirs.includes("C:\\ProgramData\\chocolatey\\bin"));
  assert.ok(agyUser.dirs.includes("C:\\ProgramData\\scoop\\shims"));

  const macPkgs = _internal.opencodePackageCandidates(
    "/opt/homebrew/bin",
    "darwin",
    "arm64",
    path.posix,
  );
  assert.ok(macPkgs.includes("/opt/homebrew/lib/node_modules/@opencode/cli-darwin-arm64/bin/opencode"));

  const pkgs = _internal.opencodePackageCandidates(
    "C:\\Users\\user\\AppData\\Roaming\\npm",
    "win32",
    "x64",
    path.win32,
  );
  assert.ok(pkgs.includes("C:\\Users\\user\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe"));
  assert.ok(pkgs.includes("C:\\Users\\user\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli-windows-x64-baseline\\bin\\opencode.exe"));
  assert.ok(pkgs.includes("C:\\Users\\user\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe"));
});
