"use strict";

const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  AUTOSTART_FILE,
  MANAGED_MARKER,
  ensureLinuxTrayRunning,
  installLinuxTrayAutostart,
  stageLinuxTrayBinary,
} = require("./linuxTray.cjs");

test("stageLinuxTrayBinary copies ephemeral AppImage tray into XDG_DATA_HOME and preserves /opt deb path", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lens-linux-tray-stage-"));
  try {
    const src = path.join(root, "mount", "bin", "nexus-tray");
    const dataHome = path.join(root, "xdg-data");
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, "#!/bin/sh\nexit 0\n");

    const staged = stageLinuxTrayBinary({
      bundledTrayPath: src,
      env: { XDG_DATA_HOME: dataHome },
    });
    assert.equal(staged, path.join(dataHome, "egregore-lens", "bin", "nexus-tray"));
    assert.equal(fs.readFileSync(staged, "utf8"), "#!/bin/sh\nexit 0\n");
    assert.equal((fs.statSync(staged).mode & 0o111) !== 0, true);

    const debPath = "/opt/egregore-lens/resources/nexus/bin/nexus-tray";
    const debResolved = stageLinuxTrayBinary({
      bundledTrayPath: debPath,
      env: { XDG_DATA_HOME: dataHome },
      fsMod: {
        statSync(candidate) {
          if (candidate === debPath) return { isFile: () => true };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      },
    });
    assert.equal(debResolved, debPath);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("installLinuxTrayAutostart writes managed XDG autostart entry, preserves user opt-outs across upgrades, and refuses unmanaged user files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lens-linux-tray-autostart-"));
  try {
    const configHome = path.join(root, "xdg-config");
    const desktopPath = path.join(configHome, "autostart", AUTOSTART_FILE);

    const first = await installLinuxTrayAutostart({
      trayPath: "/opt/egregore-lens/resources/nexus/bin/nexus-tray",
      nexusHome: "/home/tester/.nexus",
      env: { XDG_CONFIG_HOME: configHome },
      platform: "linux",
    });
    assert.equal(first, true);
    const content = fs.readFileSync(desktopPath, "utf8");
    assert.match(content, /^\[Desktop Entry\]/m);
    assert.match(
      content,
      /^Exec="\/opt\/egregore-lens\/resources\/nexus\/bin\/nexus-tray" --nexus-home "\/home\/tester\/\.nexus"$/m,
    );
    assert.match(content, /^X-GNOME-Autostart-enabled=true$/m);
    assert.match(content, new RegExp(`^${MANAGED_MARKER}$`, "m"));

    // User disables login startup with X-GNOME-Autostart-enabled=false and Hidden=true;
    // upgrading Exec must preserve both opt-outs instead of re-enabling autostart.
    fs.writeFileSync(
      desktopPath,
      `${content.replace("X-GNOME-Autostart-enabled=true", "X-GNOME-Autostart-enabled=false")}Hidden=true\n`,
      "utf8",
    );
    const upgraded = await installLinuxTrayAutostart({
      trayPath: "/home/tester/.local/share/egregore-lens/bin/nexus-tray",
      nexusHome: "/home/tester/.nexus",
      env: { XDG_CONFIG_HOME: configHome },
      platform: "linux",
    });
    assert.equal(upgraded, true);
    const afterUpgrade = fs.readFileSync(desktopPath, "utf8");
    assert.match(
      afterUpgrade,
      /^Exec="\/home\/tester\/\.local\/share\/egregore-lens\/bin\/nexus-tray" --nexus-home "\/home\/tester\/\.nexus"$/m,
    );
    assert.match(afterUpgrade, /^X-GNOME-Autostart-enabled=false$/m);
    assert.match(afterUpgrade, /^Hidden=true$/m);
    assert.equal(/X-GNOME-Autostart-enabled=true/.test(afterUpgrade), false);

    // Replace with an unmanaged user file; installLinuxTrayAutostart must leave it untouched.
    const userContent = "[Desktop Entry]\nType=Application\nName=Custom\nExec=/bin/true\n";
    fs.writeFileSync(desktopPath, userContent, "utf8");
    const second = await installLinuxTrayAutostart({
      trayPath: "/opt/egregore-lens/resources/nexus/bin/nexus-tray",
      nexusHome: "/home/tester/.nexus",
      env: { XDG_CONFIG_HOME: configHome },
      platform: "linux",
    });
    assert.equal(second, false);
    assert.equal(fs.readFileSync(desktopPath, "utf8"), userContent);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ensureLinuxTrayRunning awaits spawn success, surfaces EACCES failure, and skips headless sessions", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lens-linux-tray-run-"));
  try {
    const src = path.join(root, "resources", "nexus", "bin", "nexus-tray");
    const dataHome = path.join(root, "data");
    const configHome = path.join(root, "config");
    const nexusHome = path.join(root, "nexus-home");
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, "tray-bin");

    const spawned = [];
    const makeFakeSpawn = (mode) => (cmd, args, opts) => {
      const child = new EventEmitter();
      const rec = { cmd, args, opts, unrefCalled: false };
      child.unref = () => {
        rec.unrefCalled = true;
      };
      spawned.push(rec);
      queueMicrotask(() => {
        if (mode === "eacces") {
          child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
        } else {
          child.emit("spawn");
        }
      });
      return child;
    };

    const headless = await ensureLinuxTrayRunning({
      bundledTrayPath: src,
      nexusHome,
      env: { XDG_DATA_HOME: dataHome, XDG_CONFIG_HOME: configHome },
      platform: "linux",
      spawnFn: makeFakeSpawn("ok"),
    });
    assert.deepEqual(headless, { started: false, reason: "headless" });
    assert.equal(spawned.length, 0);

    const denied = await ensureLinuxTrayRunning({
      bundledTrayPath: src,
      nexusHome,
      env: { DISPLAY: ":0", XDG_DATA_HOME: dataHome, XDG_CONFIG_HOME: configHome },
      platform: "linux",
      spawnFn: makeFakeSpawn("eacces"),
    });
    assert.equal(denied.started, false);
    assert.equal(denied.reason, "spawn-error");
    assert.match(denied.error, /EACCES/);
    assert.equal(spawned[0].unrefCalled, false);

    const started = await ensureLinuxTrayRunning({
      bundledTrayPath: src,
      nexusHome,
      env: { DISPLAY: ":0", XDG_DATA_HOME: dataHome, XDG_CONFIG_HOME: configHome },
      platform: "linux",
      spawnFn: makeFakeSpawn("ok"),
    });
    assert.equal(started.started, true);
    assert.equal(started.autostartInstalled, true);
    assert.equal(spawned.length, 2);
    assert.equal(spawned[1].cmd, path.join(dataHome, "egregore-lens", "bin", "nexus-tray"));
    assert.deepEqual(spawned[1].args, ["--nexus-home", nexusHome]);
    assert.equal(spawned[1].opts.detached, true);
    assert.equal(spawned[1].opts.stdio, "ignore");
    assert.equal(spawned[1].unrefCalled, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
