const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { openExternalWebUrl } = require("./openExternal.cjs");

const desktopHome = "/home/operator";

function linuxOpener(env, error) {
  const calls = [];
  const child = new EventEmitter();
  let unrefed = false;
  child.unref = () => { unrefed = true; };
  const options = {
    platform: "linux",
    env: Object.freeze(env),
    accountHome: () => desktopHome,
    spawnOpener(program, args, config) {
      calls.push({ program, args, ...config });
      queueMicrotask(() => child.emit(error ? "error" : "spawn", error));
      return child;
    },
  };
  return { calls, options, unrefed: () => unrefed };
}

test("a disposable Lens HOME cannot redirect the Linux browser lookup", async () => {
  const probe = linuxOpener({
    HOME: "/tmp/test-lens/home",
    XDG_CONFIG_HOME: "/tmp/test-lens/config",
    XDG_DATA_HOME: "/tmp/test-lens/data",
    XDG_CACHE_HOME: "/tmp/test-lens/cache",
    XDG_STATE_HOME: "/tmp/test-lens/state",
    XDG_DATA_DIRS: "/opt/desktop/share:/usr/share",
    DISPLAY: ":7",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    BROWSER: "browser-one:browser-two %s",
  });
  const url = "https://example.com/search?a=one&b=two#part";
  await openExternalWebUrl(url, null, probe.options);
  assert.deepEqual(probe.calls, [{
    program: "xdg-open",
    args: [url],
    detached: true,
    stdio: "ignore",
    env: {
      HOME: desktopHome,
      XDG_DATA_DIRS: "/opt/desktop/share:/usr/share",
      DISPLAY: ":7",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      BROWSER: "browser-one:browser-two %s",
    },
  }]);
  assert.equal(probe.options.env.XDG_CONFIG_HOME, "/tmp/test-lens/config");
  assert.ok(probe.unrefed());
});

test("legacy Lens-owned XDG config is excluded while desktop overrides survive", async () => {
  const probe = linuxOpener({
    HOME: desktopHome,
    LENS_DATA_HOME: "/tmp/lens data",
    XDG_CONFIG_HOME: "/tmp/lens data/xdg-config",
    XDG_DATA_HOME: "/tmp/lens data-desktop",
  });
  await openExternalWebUrl("http://localhost/example", null, probe.options);
  assert.equal(probe.calls[0].env.XDG_CONFIG_HOME, undefined);
  assert.equal(probe.calls[0].env.XDG_DATA_HOME, "/tmp/lens data-desktop");
});

test("a normal launch retains the desktop user's custom configuration path", async () => {
  const probe = linuxOpener({ HOME: desktopHome, XDG_CONFIG_HOME: "/opt/operator/config" });
  await openExternalWebUrl("https://example.com", null, probe.options);
  assert.equal(probe.calls[0].env.XDG_CONFIG_HOME, "/opt/operator/config");
});

test("an unavailable xdg-open rejects the Linux handoff", async () => {
  const probe = linuxOpener({ HOME: desktopHome }, new Error("xdg-open not found"));
  await assert.rejects(openExternalWebUrl("https://example.com", null, probe.options), /not found/);
});

test("other platforms keep Electron's opener, and URLs must be HTTP(S)", async () => {
  const opened = [];
  const shell = { openExternal: async (url) => { opened.push(url); } };
  await openExternalWebUrl("https://example.com", shell, { platform: "darwin" });
  for (const url of ["file:///tmp/page", "javascript:alert(1)", "mailto:a@example.com", "--help"]) {
    await assert.rejects(openExternalWebUrl(url, shell, { platform: "darwin" }));
    const probe = linuxOpener({ HOME: desktopHome });
    await assert.rejects(openExternalWebUrl(url, shell, probe.options));
    assert.deepEqual(probe.calls, []);
  }
  assert.deepEqual(opened, ["https://example.com/"]);
});
