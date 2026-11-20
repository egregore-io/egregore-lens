// Isolated Electron regression: no Lens main, Python bridge, or runtime calls.
// Run: timeout 60s xvfb-run -a node tests/browser/guest-attachment.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "../..");

async function electronFixture() {
  const { app, BrowserWindow, ipcMain, session } = require("electron");
  const { createBrowserGuestHost } = require("../../electron/browserGuestHost.cjs");
  const { installBrowserGuestSecurity } = require("../../electron/browserGuestSecurity.cjs");
  app.setPath("userData", process.env.LENS_ATTACHMENT_USER_DATA);
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-background-networking");
  await app.whenReady();

  const host = createBrowserGuestHost({ electronSession: session });
  const pending = new Map();
  const attempts = [];
  const attached = new Map();
  const fileBlocks = [];
  let popupCount = 0;
  globalThis.attachmentFixture = { host, pending, attempts, attached, fileBlocks };

  // The production preload and IPC payload are unchanged. Only the response
  // timing is controlled so rejection cannot depend on machine/IPC speed.
  ipcMain.handle("lens:browser-resolve-guest", async (event, input) => {
    await new Promise((resolve) => pending.set(input.surfaceId, resolve));
    pending.delete(input.surfaceId);
    const handle = host.resolveGuest(input.binding);
    handle.attach(input.surfaceId, null);
    event.sender.once("destroyed", () => host.dispose(handle.identity, input.surfaceId));
    return { identity: handle.identity, partition: handle.partition };
  });
  ipcMain.handle("lens:browser-dispose-guest", (_event, input) => {
    host.dispose(input.identity, input.surfaceId);
  });

  const window = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: {
      preload: path.join(root, "electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  });
  installBrowserGuestSecurity(window, session, {
    isKnownPartition: (partition) => host.isKnownPartition(partition),
  });
  window.webContents.on("will-attach-webview", (event, preferences, params) => {
    attempts.push({
      src: params.src,
      partition: params.partition ?? "",
      prevented: event.defaultPrevented,
      preferences: { ...preferences },
    });
  });
  window.webContents.on("did-attach-webview", (_event, guest) => {
    attached.set(guest.id, guest);
    guest.on("did-create-window", () => { popupCount += 1; });
    guest.on("console-message", (_event, _level, message) => {
      if (message.includes("Not allowed to load local resource:")) fileBlocks.push(message);
    });
  });
  globalThis.attachmentFixture.popupCount = () => popupCount;
  await window.loadURL(`${process.env.LENS_ATTACHMENT_ORIGIN}/shell`);
}

async function regression() {
  const { _electron } = require("playwright");
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "lens-browser-attachment-"));
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    response.end(request.url === "/shell"
      ? "<!doctype html><title>Attachment fixture</title><main></main>"
      : "<!doctype html><title>Guest loaded</title><h1>Guest loaded</h1>");
  });
  let electron;
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    electron = await _electron.launch({
      args: [__filename, "--no-sandbox"],
      timeout: 10_000,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "",
        LENS_ATTACHMENT_USER_DATA: userData,
        LENS_ATTACHMENT_ORIGIN: origin,
      },
    });
    const page = await electron.firstWindow({ timeout: 10_000 });
    page.setDefaultTimeout(5_000);
    await page.waitForFunction(() => typeof window.lensElectron?.browserResolveGuest === "function");
    await page.evaluate(() => {
      window.resolutions = {};
      window.mountGuest = (id, url, partition) => {
        const view = document.createElement("webview");
        view.id = id;
        // Electron locks partition when src starts navigation/attachment.
        if (partition !== undefined) view.setAttribute("partition", partition);
        view.setAttribute("src", url);
        view.style.cssText = "display:flex;width:640px;height:360px";
        view.addEventListener("dom-ready", () => { view.dataset.ready = "true"; });
        document.querySelector("main").append(view);
      };
      window.resolveGuest = (id, url) => {
        window.resolutions[id] = window.lensElectron.browserResolveGuest({
          surfaceId: id,
          binding: { guest: { source: { kind: "url", url }, allowlistScope: "browser:url" } },
        });
      };
    });

    const waitFor = async (label, read, accept) => {
      const deadline = Date.now() + 5_000;
      let value;
      while (Date.now() < deadline) {
        value = await read();
        if (accept(value)) return value;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail(`${label}: ${JSON.stringify(value)}`);
    };
    const attempts = () => electron.evaluate(() => globalThis.attachmentFixture.attempts);
    const waitForAttempt = (url) => waitFor(
      `attach ${url}`,
      attempts,
      (values) => values.some((value) => value.src === url),
    ).then((values) => values.find((value) => value.src === url));
    const release = async (id) => {
      await waitFor("pending resolution", () => electron.evaluate(
        (_electron, surfaceId) => globalThis.attachmentFixture.pending.has(surfaceId), id,
      ), Boolean);
      await electron.evaluate((_electron, surfaceId) => {
        globalThis.attachmentFixture.pending.get(surfaceId)();
      }, id);
    };

    const prematureUrl = `${origin}/guest?premature`;
    await page.evaluate((url) => {
      window.resolveGuest("premature", url);
      window.mountGuest("premature", url);
    }, prematureUrl);
    const premature = await waitForAttempt(prematureUrl);
    assert.equal(premature.partition, "");
    assert.equal(premature.prevented, true, "src-first mounting must fail closed");
    assert.equal(await electron.evaluate(() => globalThis.attachmentFixture.host.guestCount()), 0);
    assert.equal(requests.includes("/guest?premature"), false);
    await release("premature");
    await page.evaluate(async () => {
      await window.resolutions.premature;
      document.getElementById("premature").remove();
    });
    assert.equal(await electron.evaluate(() => globalThis.attachmentFixture.attached.size), 0);
    console.log("PASS premature src/mount is rejected before host partition resolution");

    const unknownUrl = `${origin}/guest?unknown`;
    await page.evaluate((url) => window.mountGuest("unknown", url, "persist:unissued"), unknownUrl);
    assert.equal((await waitForAttempt(unknownUrl)).prevented, true);
    assert.equal(requests.includes("/guest?unknown"), false);
    await page.evaluate(() => document.getElementById("unknown").remove());
    console.log("PASS unknown renderer-selected partition is rejected");

    const correctUrl = `${origin}/guest?partition-first`;
    await page.evaluate((url) => window.resolveGuest("correct", url), correctUrl);
    await release("correct");
    const handle = await page.evaluate(async (url) => {
      const resolved = await window.resolutions.correct;
      window.mountGuest("correct", url, resolved.partition);
      return resolved;
    }, correctUrl);
    await page.waitForFunction(() => document.getElementById("correct")?.dataset.ready === "true");
    const correct = await waitForAttempt(correctUrl);
    assert.equal(correct.prevented, false);
    assert.equal(correct.partition, handle.partition);
    assert.equal(requests.includes("/guest?partition-first"), true);
    for (const key of ["nodeIntegration", "nodeIntegrationInSubFrames", "allowRunningInsecureContent"]) {
      assert.equal(correct.preferences[key], false, key);
    }
    for (const key of ["contextIsolation", "sandbox", "webSecurity"]) {
      assert.equal(correct.preferences[key], true, key);
    }
    assert.equal(correct.preferences.preload, undefined);
    const guestState = await page.evaluate(() => document.getElementById("correct").executeJavaScript(
      "({ title: document.title, node: typeof require, preload: typeof window.lensElectron })",
    ));
    assert.deepEqual(guestState, { title: "Guest loaded", node: "undefined", preload: "undefined" });
    console.log("PASS host-issued partition set before src loads a hardened Chromium guest");

    const fileUrl = pathToFileURL(path.join(userData, "forbidden.html")).href;
    await page.evaluate(({ url, partition }) => window.mountGuest("file", url, partition), {
      url: fileUrl, partition: handle.partition,
    });
    assert.equal((await waitForAttempt(fileUrl)).prevented, true);
    await page.evaluate(() => document.getElementById("file").remove());
    await page.evaluate((url) => document.getElementById("correct").executeJavaScript(
      `location.href = ${JSON.stringify(url)}; undefined`,
    ), fileUrl);
    await waitFor("file navigation blocked", () => electron.evaluate(
      () => globalThis.attachmentFixture.fileBlocks,
    ), (values) => values.some((value) => value.includes(fileUrl)));
    assert.equal(await page.evaluate(() => document.getElementById("correct").getURL()), correctUrl);
    console.log("PASS file attachment and guest file navigation are blocked");

    const popup = await page.evaluate((url) => document.getElementById("correct").executeJavaScript(
      `window.open(${JSON.stringify(url)}, '_blank') === null`,
    ), `${origin}/popup`);
    assert.equal(popup, true);
    assert.equal(await electron.evaluate(() => globalThis.attachmentFixture.popupCount()), 0);
    assert.equal(requests.includes("/popup"), false);
    assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
    console.log("PASS guest popups remain denied");
  } finally {
    await electron?.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

(process.versions.electron ? electronFixture() : regression()).catch((error) => {
  console.error(error);
  if (process.versions.electron) require("electron").app.exit(1);
  else process.exitCode = 1;
});
