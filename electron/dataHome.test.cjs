"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { dataHomeOf, prepareDataHome } = require("./dataHome.cjs");

const posix = { skip: process.platform === "win32" };
const modeOf = (file) => fs.statSync(file).mode & 0o7777;

function room(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lens-data-home-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function openFolder(dir, mode) {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, mode);
  return dir;
}

test("a new data folder is private under every usual umask, and the folders above it keep theirs", posix, (t) => {
  const root = room(t);
  for (const [umask, above] of [["000", 0o777], ["002", 0o775], ["022", 0o755], ["077", 0o700]]) {
    const dir = path.join(root, umask, "share", "lens");
    execFileSync(process.execPath, ["-e",
      `process.umask(0o${umask}); require(${JSON.stringify(require.resolve("./dataHome.cjs"))}).prepareDataHome(${JSON.stringify(dir)})`]);
    assert.equal(modeOf(dir), 0o700);
    assert.equal(modeOf(path.dirname(dir)), above);
  }
});

test("a too open default folder is tightened without a word, and nothing inside it changes", posix, (t) => {
  const dir = openFolder(path.join(room(t), "lens"), 0o775);
  const inside = openFolder(path.join(dir, "sessions"), 0o775);
  const file = path.join(inside, "state.json");
  fs.writeFileSync(file, "{}");
  fs.chmodSync(file, 0o664);
  assert.equal(prepareDataHome(dir), null);
  assert.equal(modeOf(dir), 0o700);
  assert.equal(modeOf(inside), 0o775);
  assert.equal(modeOf(file), 0o664);
  prepareDataHome(dir);
  assert.equal(modeOf(dir), 0o700);
});

test("a data folder that is a link still works, and what it points to is not changed", posix, (t) => {
  const root = room(t);
  const target = openFolder(path.join(root, "elsewhere"), 0o775);
  const link = path.join(root, "lens");
  fs.symlinkSync(target, link);
  const notice = prepareDataHome(link);
  assert.match(notice, /Agents cannot answer comments/);
  assert.ok(notice.includes(fs.realpathSync(target)));
  assert.equal(modeOf(target), 0o775);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test("a default folder of somebody else is refused in plain words and left alone, also behind a link", posix, (t) => {
  const root = room(t);
  const dir = openFolder(path.join(root, "lens"), 0o775);
  const link = path.join(root, "link");
  fs.symlinkSync(dir, link);
  for (const place of [dir, link]) {
    assert.throws(() => prepareDataHome(place, { uid: process.getuid() + 1 }), (error) => {
      assert.equal(error.refused, true);
      assert.ok(error.message.includes(place));
      assert.match(error.message, /belongs to another user of this computer/);
      return true;
    });
  }
  assert.equal(modeOf(dir), 0o775);
});

/** What Lens leaves behind once agents could answer through this folder. */
function answeredBefore(dir) {
  const door = path.join(dir, "comment-reply");
  fs.mkdirSync(door, { mode: 0o700 });
  fs.writeFileSync(path.join(door, "ingress.lock"), "", { mode: 0o600 });
  return door;
}

test("a named folder that does not exist is made private, by a full or a relative path", posix, (t) => {
  const root = fs.realpathSync(room(t));
  assert.equal(prepareDataHome(path.join(root, "full"), { named: true }), null);
  assert.equal(modeOf(path.join(root, "full")), 0o700);
  const said = execFileSync(process.execPath, ["-e",
    `process.umask(0o002); process.stdout.write(String(require(${JSON.stringify(require.resolve("./dataHome.cjs"))}).prepareDataHome("some/relative", { named: true })))`],
  { cwd: root, encoding: "utf8" });
  assert.equal(said, "null");
  assert.equal(modeOf(path.join(root, "some", "relative")), 0o700);
});

test("a named folder that Lens used before is tightened", posix, (t) => {
  const dir = openFolder(path.join(room(t), "own"), 0o775);
  answeredBefore(dir);
  assert.equal(prepareDataHome(dir, { named: true }), null);
  assert.equal(modeOf(dir), 0o700);
});

test("a named folder that is shared stays as it is, also as . and by a relative path, and says what to do", posix, (t) => {
  const root = fs.realpathSync(room(t));
  const dir = openFolder(path.join(root, "team"), 0o2775);
  // What Lens writes in every data folder is no sign: it would close the folder at the second start.
  fs.writeFileSync(path.join(dir, "state.json"), "{}");
  fs.writeFileSync(path.join(dir, "action_board.db"), "");
  const say = (place, cwd) => execFileSync(process.execPath, ["-e",
    `process.stdout.write(require(${JSON.stringify(require.resolve("./dataHome.cjs"))}).prepareDataHome(${JSON.stringify(place)}, { named: true }))`],
  { cwd, encoding: "utf8" });
  for (const notice of [prepareDataHome(dir, { named: true }), say(".", dir), say("team", root)]) {
    assert.match(notice, /Agents cannot answer comments/);
    assert.match(notice, /other users of this computer can open/);
    assert.ok(notice.includes(`chmod 700 "${dir}"`), notice);
    assert.match(notice, /LENS_DATA_HOME/);
    assert.equal(modeOf(dir), 0o2775);
  }
  fs.chmodSync(dir, 0o700);
  assert.equal(prepareDataHome(dir, { named: true }), null);
});

test("only the real private folder of the reply door is a sign, and never in a project folder", posix, (t) => {
  const root = room(t);
  const cases = {
    "open door": (dir) => fs.chmodSync(answeredBefore(dir), 0o755),
    "no lock": (dir) => fs.rmSync(path.join(answeredBefore(dir), "ingress.lock")),
    "linked door": (dir) => {
      const other = openFolder(path.join(root, "other"), 0o700);
      fs.symlinkSync(answeredBefore(other), path.join(dir, "comment-reply"));
    },
    project: (dir) => { answeredBefore(dir); fs.mkdirSync(path.join(dir, ".git")); },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const dir = openFolder(path.join(root, name), 0o775);
    arrange(dir);
    assert.match(prepareDataHome(dir, { named: true }), /Agents cannot answer/, name);
    assert.equal(modeOf(dir), 0o775, name);
  }
});

test("a named folder of somebody else is left alone, and Lens may start in it", posix, (t) => {
  const dir = openFolder(path.join(room(t), "team"), 0o775);
  assert.match(prepareDataHome(dir, { named: true, uid: process.getuid() + 1 }), /belongs to another user/);
  assert.equal(modeOf(dir), 0o775);
});

test("the data folder is the same for every part of Lens: a named one is made absolute, from where Lens was started", posix, () => {
  const at = (env) => dataHomeOf(env, { cwd: "/team/folder", home: "/home/person" });
  assert.deepEqual(at({}), { dir: "/home/person/.local/share/egregore-lens", named: false, env: {} });
  assert.deepEqual(at({ XDG_DATA_HOME: "/data" }), { dir: "/data/egregore-lens", named: false, env: { XDG_DATA_HOME: "/data" } });
  assert.deepEqual(at({ LENS_DATA_HOME: "." }), { dir: "/team/folder", named: true, env: { LENS_DATA_HOME: "/team/folder" } });
  assert.deepEqual(at({ LENS_DATA_HOME: "own/lens" }).env, { LENS_DATA_HOME: "/team/folder/own/lens" });
  assert.deepEqual(at({ LENS_DATA_HOME: "~/lens" }).env, { LENS_DATA_HOME: "/home/person/lens" });
  assert.deepEqual(at({ EGREGORE_LENS_DATA_HOME: "x" }), { dir: "/team/folder/x", named: true, env: { EGREGORE_LENS_DATA_HOME: "/team/folder/x" } });
  // Named, but it is the default one.
  assert.equal(at({ LENS_DATA_HOME: "/home/person/.local/share/egregore-lens/" }).named, false);
});

test("on Windows nothing is made or changed", (t) => {
  const dir = path.join(room(t), "lens");
  prepareDataHome(dir, { platform: "win32" });
  assert.equal(fs.existsSync(dir), false);
});
