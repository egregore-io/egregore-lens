const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function isolateInstaller(mod, root, script) {
  return script.replaceAll(mod.INSTALL_DIR, path.join(root, "opt/egregore-lens"))
    .replaceAll("/etc/apparmor.d", path.join(root, "etc/apparmor.d"));
}

async function loadModule() {
  const modPath = path.resolve(__dirname, "..", "scripts", "build-electron-deb.mjs");
  return import(pathToFileURL(modPath).href);
}

test("Debian control file includes 22.04 and 24.04 t64 dependency alternatives", async () => {
  const mod = await loadModule();
  const control = mod.renderControlFile({ version: "0.1.11", arch: "amd64", installedSizeKb: 250000 });
  assert.match(control, /^Package: egregore-lens$/m);
  assert.match(control, /^Version: 0\.1\.11$/m);
  assert.match(control, /^Architecture: amd64$/m);
  assert.match(control, /^Depends: curl,/m);
  assert.match(control, /libgtk-3-0t64 \| libgtk-3-0/);
  assert.match(control, /libatspi2\.0-0t64 \| libatspi2\.0-0/);
  assert.match(control, /libasound2t64 \| libasound2/);
  assert.match(control, /libcups2t64 \| libcups2/);
  assert.match(control, /libglib2\.0-0t64 \| libglib2\.0-0/);
});

test("installer and desktop share the Lens description, icon and license", async () => {
  const mod = await loadModule();
  const summary = "Work with Claude, Codex, Antigravity and OpenCode in one app";
  const control = mod.renderControlFile({ version: "0.1.11", arch: "amd64", installedSizeKb: 1 });
  assert.ok(control.includes("Description: Egregore Lens\n " + summary + ".\n"));
  assert.ok(mod.renderDesktopEntry().includes("Comment=" + summary + "."));
  const xml = mod.renderAppStream();
  assert.ok(xml.includes("<summary>" + summary + "</summary>"));
  assert.ok(xml.includes("<name>Egregore Lens</name>"));
  assert.ok(xml.includes("<project_license>MIT</project_license>"));
  assert.ok(xml.includes("<category>Development</category>"));
  assert.ok(xml.includes('<launchable type="desktop-id">egregore-lens.desktop</launchable>'));
  assert.ok(xml.includes('<icon type="stock">egregore-lens</icon>'));
});

test("desktop entry sets StartupWMClass and /usr/bin launcher", async () => {
  const mod = await loadModule();
  const desktop = mod.renderDesktopEntry();
  assert.match(desktop, /^Name=Egregore Lens$/m);
  assert.match(desktop, /^Exec=\/usr\/bin\/egregore-lens %U$/m);
  assert.match(desktop, /^TryExec=\/usr\/bin\/egregore-lens$/m);
  assert.match(desktop, /^Icon=egregore-lens$/m);
  assert.match(desktop, /^StartupWMClass=egregore-lens-electron-prealpha$/m);
});

test("AppArmor profile allows userns for /opt/egregore-lens/egregore-lens and launcher keeps sandbox enabled", async () => {
  const mod = await loadModule();
  const profile = mod.renderAppArmorProfile();
  assert.match(profile, /abi <abi\/4\.0>,/);
  assert.match(profile, /profile egregore-lens \/opt\/egregore-lens\/egregore-lens flags=\(unconfined\)/);
  assert.match(profile, /\buserns,/);

  const launcher = mod.renderLauncherScript();
  assert.match(launcher, /exec "\$HERE\/egregore-lens" "\$@"/);
  assert.match(launcher, /LENS_ELECTRON_DISABLE_SANDBOX/);
  assert.match(launcher, /PYTHONDONTWRITEBYTECODE=1/);
  assert.match(launcher, /\$HOME\/\.local\/bin/);
  assert.match(launcher, /\$HOME\/\.opencode\/bin/);
  assert.match(launcher, /\$HOME\/\.hermes\/bin/);
  assert.doesNotMatch(launcher, /\[\[ -d "\$_user_bin" \]\]/);
});

test("postinst installs AppArmor conditionally, fixes chrome-sandbox mode, and prerm/postrm clean package artifacts without touching user data", async () => {
  const mod = await loadModule();
  const postinst = mod.renderPostinstScript();
  assert.match(postinst, /chmod 4755 "\$SANDBOX"/);
  assert.match(postinst, /apparmor_parser --skip-kernel-load --debug "\$APPARMOR_SRC"/);
  assert.match(postinst, /systemd-run --machine=/);
  assert.match(postinst, /desktop_user_count" -eq 1/);
  assert.match(postinst, /LENS_DEB_NO_AUTOSTART/);

  const prerm = mod.renderPrermScript();
  assert.match(prerm, /__pycache__/);
  assert.doesNotMatch(prerm, /\/home\/|\$HOME|\.config|\.nexus/);

  const postrm = mod.renderPostrmScript();
  assert.match(postrm, /apparmor_parser -R "\$APPARMOR_DST"/);
  assert.match(postrm, /rm -f "\$APPARMOR_DST"/);
  assert.doesNotMatch(postrm, /\/home\/|\$HOME|\.config|\.nexus/);
});

test("CLI parser accepts --appimage, --source, --out, --version, --icon-png, --icon-svg, and --skip-prealpha", async () => {
  const mod = await loadModule();
  const parsed = mod.parseCliArgs([
    "--appimage",
    "/tmp/test.AppImage",
    "--out=/tmp/out.deb",
    "--version",
    "0.1.12",
    "--icon-png",
    "/tmp/ring.png",
    "--icon-svg=/tmp/ring.svg",
    "--skip-prealpha",
  ], {});
  assert.equal(parsed.appimage, "/tmp/test.AppImage");
  assert.equal(parsed.out, "/tmp/out.deb");
  assert.equal(parsed.version, "0.1.12");
  assert.equal(parsed.iconPng, "/tmp/ring.png");
  assert.equal(parsed.iconSvg, "/tmp/ring.svg");
  assert.equal(parsed.skipPrealpha, true);
});

test("normalizePackagePermissions fixes root-unreadable 0600/0700 payload files and preserves 4755 chrome-sandbox", async () => {
  const mod = await loadModule();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-deb-perm-test-"));
  try {
    const pluginDir = path.join(tmp, "opt", "egregore-lens", "resources", "nexus", "plugins", "pact");
    const binDir = path.join(pluginDir, "bin");
    const usrBinDir = path.join(tmp, "usr", "bin");
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(usrBinDir, { recursive: true });

    const manifest = path.join(pluginDir, "nexus-plugin.json");
    const workerBin = path.join(binDir, "pact-memory-mcp");
    const sandbox = path.join(tmp, "opt", "egregore-lens", "chrome-sandbox");
    await fs.writeFile(manifest, "{}\n", { mode: 0o600 });
    await fs.writeFile(workerBin, "#!/bin/sh\n", { mode: 0o700 });
    await fs.writeFile(sandbox, "", { mode: 0o755 });
    await fs.chmod(pluginDir, 0o700);
    await fs.symlink("/opt/egregore-lens/egregore-lens-launcher", path.join(usrBinDir, "egregore-lens"));

    await mod.normalizePackagePermissions(tmp);

    assert.equal((await fs.stat(pluginDir)).mode & 0o777, 0o755);
    assert.equal((await fs.stat(manifest)).mode & 0o777, 0o644);
    assert.equal((await fs.stat(workerBin)).mode & 0o777, 0o755);
    assert.equal((await fs.lstat(sandbox)).mode & 0o7777, 0o4755);
    assert.equal((await fs.lstat(path.join(usrBinDir, "egregore-lens"))).isSymbolicLink(), true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("postinst skips auto-launch when two active local Wayland users exist even if only one has a bus socket", async () => {
  const mod = await loadModule();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-deb-postinst-test-"));
  let server;
  try {
    const binDir = path.join(tmp, "bin");
    const runUserDir = path.join(tmp, "run-user");
    const busDir1000 = path.join(runUserDir, "1000");
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(busDir1000, { recursive: true });

    const busSocketPath = path.join(busDir1000, "bus");
    server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(busSocketPath, resolve);
    });

    const postinstPath = path.join(tmp, "postinst");
    await fs.writeFile(postinstPath, isolateInstaller(mod, tmp, mod.renderPostinstScript(binDir, tmp)), { mode: 0o755 });

    const launchLog = path.join(tmp, "launch.log");
    await fs.writeFile(
      path.join(binDir, "systemd-run"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${launchLog}"\n`,
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(binDir, "pgrep"),
      "#!/bin/sh\nexit 1\n",
      { mode: 0o755 },
    );

    const writeLoginctl = async (sessions) => {
      const listLines = sessions.map((s) => `${s.id} ${s.uid} ${s.name}`).join("\\n");
      const caseArms = sessions
        .map(
          (s) => `      ${s.id}:Type) echo "${s.type}" ;;
      ${s.id}:State) echo "${s.state}" ;;
      ${s.id}:Active) echo "${s.active}" ;;
      ${s.id}:Remote) echo "${s.remote}" ;;
      ${s.id}:User) echo "${s.uid}" ;;
      ${s.id}:Name) echo "${s.name}" ;;`,
        )
        .join("\n");
      await fs.writeFile(
        path.join(binDir, "loginctl"),
        `#!/bin/sh
if [ "$1" = "list-sessions" ]; then
  printf '${listLines}\\n'
  exit 0
fi
if [ "$1" = "show-session" ]; then
  sid="$2"
  prop="$4"
  case "$sid:$prop" in
${caseArms}
  esac
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );
    };

    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:/usr/bin:/bin`,
      LENS_DEB_RUN_USER_DIR: runUserDir,
    };

    // Case 1: Two active local Wayland users (1000 with bus, 1001 without bus) -> must NOT launch.
    await writeLoginctl([
      { id: "1", uid: "1000", name: "alice", type: "wayland", state: "active", active: "yes", remote: "no" },
      { id: "2", uid: "1001", name: "bob", type: "wayland", state: "active", active: "yes", remote: "no" },
    ]);
    execFileSync("/bin/sh", [postinstPath, "configure"], { env: baseEnv });
    await assert.rejects(fs.stat(launchLog), { code: "ENOENT" });

    // Case 2: Single active local Wayland user (1000 with bus) -> launches for alice.
    await writeLoginctl([
      { id: "1", uid: "1000", name: "alice", type: "wayland", state: "active", active: "yes", remote: "no" },
    ]);
    execFileSync("/bin/sh", [postinstPath, "configure"], { env: baseEnv });
    const launched = await fs.readFile(launchLog, "utf8");
    assert.match(launched, /--machine=alice@\.host/);
    assert.match(launched, /\/usr\/bin\/egregore-lens/);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("lens-cmd from a package runs the packaged code with the packaged Python, also through the link in /usr/bin", async () => {
  const mod = await loadModule();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-deb-command-test-"));
  try {
    const resources = path.join(tmp, "opt", "egregore-lens", "resources");
    const scripts = path.join(resources, "app", "scripts");
    const cli = path.join(resources, "app", "src-tauri", "src-python", "lens", "cli.py");
    const python = path.join(resources, "python", "bin", "python3");
    const usrBinDir = path.join(tmp, "usr", "bin");
    for (const dir of [scripts, path.dirname(cli), path.dirname(python), usrBinDir]) await fs.mkdir(dir, { recursive: true });
    await assert.rejects(mod.linkCommands(path.join(tmp, "opt", "egregore-lens"), usrBinDir), /lens-cmd/);
    for (const name of ["lens-cmd", "lens", "lens-cli"]) {
      await fs.copyFile(path.join(__dirname, "..", "scripts", name), path.join(scripts, name));
    }
    await fs.writeFile(cli, "");
    await fs.writeFile(python, "#!/bin/sh\necho packaged \"$@\"\n", { mode: 0o755 });

    await mod.linkCommands(path.join(tmp, "opt", "egregore-lens"), usrBinDir);
    assert.equal(await fs.readlink(path.join(usrBinDir, "egregore-lens")), "/opt/egregore-lens/egregore-lens-launcher");
    assert.equal(await fs.readlink(path.join(usrBinDir, "lens-cmd")), "/opt/egregore-lens/resources/app/scripts/lens-cmd");

    assert.equal(await fs.readlink(path.join(usrBinDir, "lens")), "/opt/egregore-lens/resources/app/scripts/lens");

    // The installed link is absolute; the same one inside this folder shows that it is followed to the package.
    const link = path.join(tmp, "lens-cmd");
    await fs.symlink(path.join(scripts, "lens-cmd"), link);
    const env = { PATH: "/usr/bin:/bin" };
    assert.equal(execFileSync(link, ["thread", "reply"], { env, encoding: "utf8" }), `packaged -I ${cli} thread reply\n`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Debian installation exposes the bundled Nexus and leaves a replacement command alone", async t => {
  const mod = await loadModule();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lens-cli-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const daemon = path.join(root, "resources/nexus/bin/nexus");
  const command = path.join(bin, "nexus");
  await fs.mkdir(bin);
  await fs.mkdir(path.dirname(daemon), { recursive: true });
  await fs.symlink(process.execPath, daemon);
  for (const name of ["ln", "readlink", "rm"]) await fs.symlink("/usr/bin/" + name, path.join(bin, name));
  const env = { PATH: bin, LENS_DEB_NO_AUTOSTART: "1" };
  const configure = () => execFileSync("/bin/sh", ["-c", isolateInstaller(mod, root, mod.renderPostinstScript(bin, root)), "postinst", "configure"], { env });
  const remove = () => execFileSync("/bin/sh", ["-c", isolateInstaller(mod, root, mod.renderPostrmScript(bin, root)), "postrm", "remove"], { env });
  configure();
  assert.equal(execFileSync("nexus", ["--version"], { env, encoding: "utf8" }).trim(), process.version);
  remove();
  await assert.rejects(fs.lstat(command), { code: "ENOENT" });
  await fs.symlink("/opt/user/nexus", command);
  configure();
  remove();
  assert.equal(await fs.readlink(command), "/opt/user/nexus");
});
