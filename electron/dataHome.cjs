"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const NAMES = ["LENS_DATA_HOME", "EGREGORE_LENS_DATA_HOME"];

/**
 * The data folder: the one the person named, else the default one. `env` is
 * the environment for the other parts of Lens. They start in other folders,
 * so a named folder is absolute there.
 */
function dataHomeOf(env = process.env, { cwd = process.cwd(), home = os.homedir() } = {}) {
  const full = (value) => path.resolve(cwd, value.replace(/^~(?=$|[\\/])/, () => home));
  const standard = env.XDG_DATA_HOME
    ? path.join(full(env.XDG_DATA_HOME), "egregore-lens")
    : path.join(home, ".local", "share", "egregore-lens");
  const set = NAMES.filter((name) => env[name]);
  const dir = set.length ? full(env[set[0]]) : standard;
  return {
    dir,
    named: dir !== standard,
    // Windows finds PATH in any case only in the environment itself, not in a copy.
    env: set.every((name) => path.isAbsolute(env[name])) ? env
      : { ...env, ...Object.fromEntries(set.map((name) => [name, full(env[name])])) },
  };
}

function lstat(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/**
 * Lens has used this folder as its own. Its reply door makes this private
 * folder and lock only where the data folder is private already, so they never
 * come to be in a shared one, unlike the other files Lens writes.
 */
function usedByLens(dir, uid) {
  const privateTo = (stat) => stat?.uid === uid && !(stat.mode & 0o077);
  const door = lstat(path.join(dir, "comment-reply"));
  const lock = lstat(path.join(dir, "comment-reply", "ingress.lock"));
  return Boolean(door?.isDirectory() && privateTo(door) && lock?.isFile() && privateTo(lock))
    && !lstat(path.join(dir, ".git"));
}

/** Tighten the folder itself, through a descriptor that is no link. */
function tighten(dir, uid) {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.uid === uid && stat.mode & 0o077) fs.fchmodSync(fd, stat.mode & 0o7700);
  } finally {
    fs.closeSync(fd);
  }
}

/** Why agents cannot answer from this folder and what to do, or null. */
function noticeFor(dir, uid) {
  const stat = fs.lstatSync(dir);
  const why = stat.isSymbolicLink()
    ? [`${dir} is a link.`, `set LENS_DATA_HOME to the folder itself: ${fs.realpathSync(dir)}`]
    : stat.uid !== uid
      ? [`${dir} belongs to another user of this computer.`, "set LENS_DATA_HOME to a folder of your own"]
      : stat.mode & 0o077
        ? [`other users of this computer can open ${dir}.`,
          `run chmod 700 "${dir}" if the folder is only for you, or set LENS_DATA_HOME to a folder of your own if it is shared on purpose`]
        : null;
  return why && "Agents cannot answer comments in this Lens. It keeps its data in a folder that must be private, and "
    + `${why[0]}\n\nLens did not change the folder. To let agents answer, close Lens, ${why[1]}, and start Lens again.`;
}

/**
 * Make the data folder private to this person (0700, whatever the umask). A
 * folder that is there already is tightened only when it is Lens's own (the
 * default one, or a named one Lens used before); nothing inside it changes and
 * no link is followed to change what it points to. Returns what to tell the
 * person when agents cannot answer from it, else null. Throws a `refused`
 * error, in words for the person, when the default folder is somebody else's.
 */
function prepareDataHome(dir, { named = false, platform = process.platform, uid = process.getuid?.() } = {}) {
  if (platform === "win32") return null;
  const full = path.resolve(dir);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  try {
    fs.mkdirSync(full, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  // Follows a link, to read the owner only.
  if (!named && fs.statSync(full).uid !== uid) {
    throw Object.assign(new Error(
      `Lens keeps your data in ${full}, but that folder belongs to another user of this computer.\n\n`
        + "Make your own user the owner of the folder, or set LENS_DATA_HOME to a folder of your own, and start Lens again.",
    ), { refused: true });
  }
  if (!fs.lstatSync(full).isSymbolicLink() && (!named || usedByLens(full, uid))) tighten(full, uid);
  return noticeFor(full, uid);
}

module.exports = { dataHomeOf, prepareDataHome };
