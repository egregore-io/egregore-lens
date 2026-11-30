const { spawn } = require("node:child_process");
const { userInfo } = require("node:os");
const path = require("node:path");

const XDG_USER_DIRS = [
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
];

function inside(directory, root) {
  if (!directory || !root) return false;
  const relative = path.relative(root, directory);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function desktopBrowserEnv(env, accountHome) {
  const openerEnv = { ...env, HOME: accountHome };
  const privateHome = env.HOME && path.resolve(env.HOME) !== path.resolve(accountHome);
  const lensData = env.LENS_DATA_HOME || env.EGREGORE_LENS_DATA_HOME;
  for (const name of XDG_USER_DIRS) {
    // Keep desktop overrides on ordinary launches. A disposable HOME or
    // Lens-owned XDG directory cannot supply the desktop's MIME associations.
    if (privateHome || inside(env[name], lensData)) delete openerEnv[name];
  }
  return openerEnv;
}

async function openExternalWebUrl(
  url,
  shell,
  {
    platform = process.platform,
    env = process.env,
    accountHome = () => userInfo().homedir,
    spawnOpener = spawn,
  } = {},
) {
  const parsed = new URL(String(url));
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Refusing to open non-http(s) URL externally: ${parsed.protocol}`);
  }
  if (platform !== "linux") {
    await shell.openExternal(parsed.href);
    return;
  }
  // xdg-open owns the desktop lookup and BROWSER fallback. Its generic
  // launcher may stay alive as long as the browser, so only await spawning.
  const opener = spawnOpener("xdg-open", [parsed.href], {
    env: desktopBrowserEnv(env, accountHome()),
    detached: true,
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    opener.once("error", reject);
    opener.once("spawn", () => {
      opener.unref();
      resolve();
    });
  });
}

module.exports = { openExternalWebUrl };
