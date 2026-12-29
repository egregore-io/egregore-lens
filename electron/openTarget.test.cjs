"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  CLOSE_NOTICE_BODY_OTHER,
  CLOSE_NOTICE_BODY_WINDOWS,
  CLOSE_NOTICE_TITLE,
  LENS_INSTALL_FILE,
  formatFirstCloseNotice,
  parseOpenTargetFromArgv,
  recordLensInstallPath,
  resolvePersistentExecutablePath,
  showFirstCloseNoticeOnce,
} = require("./openTarget.cjs");

test("parseOpenTargetFromArgv validates focus, agent, needs_you, needs_you_all, and logs", () => {
  assert.deepEqual(
    parseOpenTargetFromArgv([
      "egregore-lens.exe",
      "--open-target",
      JSON.stringify({ target: "agent", agent_id: "a_1", session_id: "s_1", name: "builder" }),
    ]),
    { target: "agent", agentId: "a_1", sessionId: "s_1", name: "builder" },
  );

  assert.deepEqual(
    parseOpenTargetFromArgv([
      "egregore-lens.exe",
      `--open-target=${JSON.stringify({ target: "needs_you", agent_id: "a_2", name: "reviewer", decision_id: "d_9" })}`,
    ]),
    { target: "needs_you", agentId: "a_2", name: "reviewer", decisionId: "d_9" },
  );

  assert.deepEqual(
    parseOpenTargetFromArgv(["egregore-lens.exe", "--open-target", JSON.stringify({ target: "logs" })]),
    { target: "logs" },
  );

  assert.equal(
    parseOpenTargetFromArgv(["egregore-lens.exe", "--open-target", JSON.stringify({ target: "evil" })]),
    null,
  );
  assert.equal(
    parseOpenTargetFromArgv(["egregore-lens.exe", "--open-target", "{not-json"]),
    null,
  );
});

test("formatFirstCloseNotice includes small-arrow sentence only on Windows", () => {
  assert.deepEqual(formatFirstCloseNotice("win32"), {
    title: CLOSE_NOTICE_TITLE,
    body: CLOSE_NOTICE_BODY_WINDOWS,
  });
  assert.match(CLOSE_NOTICE_BODY_WINDOWS, /small arrow/);
  assert.deepEqual(formatFirstCloseNotice("linux"), {
    title: CLOSE_NOTICE_TITLE,
    body: CLOSE_NOTICE_BODY_OTHER,
  });
  assert.equal(/small arrow/i.test(CLOSE_NOTICE_BODY_OTHER), false);
});

test("showFirstCloseNoticeOnce shows once and persists state", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-close-notice-"));
  const shown = [];
  class FakeNotification {
    constructor(opts) {
      this.opts = opts;
    }
    static isSupported() {
      return true;
    }
    show() {
      shown.push(this.opts);
    }
  }
  try {
    assert.equal(
      showFirstCloseNoticeOnce({ dataHome: dir, Notification: FakeNotification, platform: "win32" }),
      true,
    );
    assert.equal(shown.length, 1);
    assert.equal(shown[0].title, CLOSE_NOTICE_TITLE);
    assert.equal(shown[0].body, CLOSE_NOTICE_BODY_WINDOWS);

    // Second close must not repeat the notice
    assert.equal(
      showFirstCloseNoticeOnce({ dataHome: dir, Notification: FakeNotification, platform: "win32" }),
      false,
    );
    assert.equal(shown.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recordLensInstallPath writes executablePath and optional userDataDir atomically into nexusHome", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-install-path-"));
  try {
    assert.equal(
      recordLensInstallPath({
        nexusHome: dir,
        executablePath: "C:\\Users\\op\\AppData\\Local\\Programs\\Egregore Lens\\egregore-lens.exe",
        userDataDir: "/tmp/lens-profile",
      }),
      true,
    );
    const saved = JSON.parse(fs.readFileSync(path.join(dir, LENS_INSTALL_FILE), "utf8"));
    assert.equal(
      saved.executablePath,
      "C:\\Users\\op\\AppData\\Local\\Programs\\Egregore Lens\\egregore-lens.exe",
    );
    assert.equal(saved.userDataDir, "/tmp/lens-profile");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolvePersistentExecutablePath prefers APPIMAGE and .deb launcher over ephemeral or raw paths on Linux", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-persist-exe-"));
  const fakeAppImage = path.join(dir, "Egregore_Lens.AppImage");
  fs.writeFileSync(fakeAppImage, "stub");
  try {
    assert.equal(
      resolvePersistentExecutablePath({
        platform: "linux",
        execPath: "/tmp/.mount_Egrego12345/usr/lib/egregore-lens/egregore-lens",
        env: { APPIMAGE: fakeAppImage },
      }),
      fakeAppImage,
    );
    assert.equal(
      resolvePersistentExecutablePath({
        platform: "linux",
        execPath: "/opt/egregore-lens/egregore-lens",
        env: {},
        fsMod: {
          statSync(candidate) {
            if (candidate === "/opt/egregore-lens/egregore-lens-launcher") {
              return { isFile: () => true };
            }
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        },
      }),
      "/opt/egregore-lens/egregore-lens-launcher",
    );
    assert.equal(
      resolvePersistentExecutablePath({
        platform: "win32",
        execPath: "C:\\Program Files\\Egregore Lens\\egregore-lens.exe",
        env: { APPIMAGE: fakeAppImage },
      }),
      "C:\\Program Files\\Egregore Lens\\egregore-lens.exe",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
