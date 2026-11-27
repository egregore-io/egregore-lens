const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { BaseWindow, WebContentsView, session } = require("electron");

const origin = "https://lens-review.invalid";
const width = 1200;
const height = 760;
const contentTypes = {
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};
const policy =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative &&
    !relative.startsWith(".." + path.sep) &&
    relative !== ".." &&
    !path.isAbsolute(relative) &&
    relative.split(path.sep).every((segment) => !segment.startsWith("."))
  );
}

// Runs in an isolated world of the disposable page. Only geometry, strings and a screenshot leave it.
async function measureReviewDocument() {
  await document.fonts.ready;
  await new Promise((resolve) => setTimeout(resolve, 60));
  const targets = [];
  const paths = new Map([[document.body, ""]]);
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (
          node.nodeType === Node.ELEMENT_NODE &&
          /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|OBJECT|EMBED)$/.test(
            node.tagName,
          )
        )
          return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    },
  );
  const nodes = [];
  for (let node; (node = walker.nextNode());) {
    const parent = node.parentNode;
    const index = Array.prototype.indexOf.call(parent.childNodes, node);
    const suffix = paths.get(parent);
    const key = suffix ? suffix + "." + index : String(index);
    paths.set(node, key);
    const isText = node.nodeType === Node.TEXT_NODE;
    if (isText && !node.nodeValue.trim()) continue;
    const locator = (isText ? "html:" : "element:") + key;
    nodes.push([node, isText, locator]);
    if (nodes.length > 40000)
      throw Error("The mock-up is too large to capture.");
  }
  const w = innerWidth;
  const h = Math.max(
    innerHeight,
    document.documentElement.scrollHeight,
    document.body.scrollHeight,
  );
  if (h > 16000)
    throw Error("The mock-up exceeds the maximum review page height.");
  for (const [node, isText, key] of nodes) {
    const element = isText ? node.parentElement : node;
    if (
      !element.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
    )
      continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = isText
      ? range.getBoundingClientRect()
      : node.getBoundingClientRect();
    const left = Math.max(0, box.left + scrollX),
      right = Math.min(w, box.right + scrollX);
    const top = Math.max(0, box.top + scrollY),
      bottom = Math.min(h, box.bottom + scrollY);
    if (right <= left || bottom <= top) continue;
    let typography;
    if (isText && node.nodeValue.length <= 16384) {
      const style = getComputedStyle(element);
      let background = "white";
      for (let p = element; p; p = p.parentElement) {
        const color = getComputedStyle(p).backgroundColor;
        if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") {
          background = color;
          break;
        }
      }
      typography = {
        quote: node.nodeValue,
        color: style.color,
        background,
        fontFamily: style.fontFamily,
        fontSize: parseFloat(style.fontSize),
        fontWeight: style.fontWeight,
      };
    }
    targets.push({
      page: 1,
      key,
      x: left / w,
      y: top / h,
      width: (right - left) / w,
      height: (bottom - top) / h,
      ...typography,
    });
  }
  return { width: w, height: h, targets };
}

// Electron retains sessions for the life of the app. Serialize fresh captures in
// one in-memory partition, cleared after each document.
let captureQueue = Promise.resolve();
function captureReviewHtml(input) {
  const result = captureQueue.then(() => renderDocument(input));
  captureQueue = result.catch(() => {});
  return result;
}
async function renderDocument({ filePath, root, html }) {
  if (
    !(typeof html === "string" || Buffer.isBuffer(html)) ||
    Buffer.byteLength(html) > 16 * 1024 * 1024
  )
    throw Error("Invalid HTML review source.");
  const base = root ? await fs.realpath(root) : null;
  const logicalPath = path.resolve(filePath);
  if ((base && !inside(base, logicalPath)) || !/\.html?$/i.test(logicalPath))
    throw Error("Invalid review document path.");
  const entry = base
    ? "/" +
      path
        .relative(base, logicalPath)
        .split(path.sep)
        .map(encodeURIComponent)
        .join("/")
    : "/index.html";
  const partition = session.fromPartition("lens-review-rendition", {
    cache: false,
  });
  partition.setPermissionRequestHandler((_web, _permission, respond) =>
    respond(false),
  );
  partition.setPermissionCheckHandler(() => false);
  const denyDownload = (event) => event.preventDefault();
  partition.on("will-download", denyDownload);
  partition.webRequest.onBeforeRequest((request, respond) => {
    const allowed =
      request.method === "GET" &&
      (request.url.startsWith(origin + "/") ||
        (request.url.startsWith("data:") &&
          ["image", "font"].includes(request.resourceType)));
    respond({ cancel: !allowed });
  });
  let served = 0;
  partition.protocol.handle("https", async (request) => {
    const url = new URL(request.url);
    if (url.origin !== origin || request.method !== "GET")
      return new Response(null, { status: 403 });
    if (url.pathname === entry)
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": policy,
        },
      });
    if (!base) return new Response(null, { status: 403 });
    try {
      const lexical = path.resolve(
        base,
        "." + decodeURIComponent(url.pathname),
      );
      if (!inside(base, lexical)) return new Response(null, { status: 403 });
      const canonical = await fs.realpath(lexical);
      const mime = contentTypes[path.extname(canonical).toLowerCase()];
      if (!mime || !inside(base, canonical))
        return new Response(null, { status: 403 });
      const stat = await fs.stat(canonical);
      served += stat.size;
      if (
        !stat.isFile() ||
        stat.size > 16 * 1024 * 1024 ||
        served > 64 * 1024 * 1024
      )
        return new Response(null, { status: 413 });
      return new Response(await fs.readFile(canonical), {
        headers: { "Content-Type": mime, "X-Content-Type-Options": "nosniff" },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  const win = new BaseWindow({
    show: false,
    useContentSize: true,
    width,
    height,
  });
  const view = new WebContentsView({
    webPreferences: {
      session: partition,
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      backgroundThrottling: false,
      webSecurity: true,
      disableDialogs: true,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false,
    },
  });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width, height });
  const web = view.webContents;
  web.setWindowOpenHandler(() => ({ action: "deny" }));
  for (const name of [
    "will-navigate",
    "will-frame-navigate",
    "will-redirect",
    "will-attach-webview",
  ])
    web.on(name, (event) => event.preventDefault());
  web.setAudioMuted(true);
  web.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  let timer;
  let stage = "load";
  try {
    const capture = async () => {
      await web.loadURL(origin + entry);
      stage = "measure";
      const result = await web.executeJavaScriptInIsolatedWorld(1002, [
        { code: "(" + measureReviewDocument.toString() + ")()" },
      ]);
      stage = "capture";
      web.debugger.attach("1.3");
      const { data } = await web.debugger.sendCommand(
        "Page.captureScreenshot",
        {
          format: "png",
          fromSurface: true,
          captureBeyondViewport: true,
          clip: {
            x: 0,
            y: 0,
            width: result.width,
            height: result.height,
            scale: 1,
          },
        },
      );
      return { ...result, image: "data:image/png;base64," + data };
    };
    return await Promise.race([
      capture(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Mock-up " + stage + " timed out.")),
          12000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (!web.isDestroyed()) web.close({ waitForBeforeUnload: false });
    if (!win.isDestroyed()) win.destroy();
    partition.protocol.unhandle("https");
    partition.webRequest.onBeforeRequest(null);
    partition.removeListener("will-download", denyDownload);
    await partition.clearStorageData();
  }
}
async function authorizedReviewRoot(filePath, roots) {
  const actual = await fs.realpath(filePath).catch(() => null);
  if (!actual) return null;
  const match = roots
    .map((entry) => entry.root)
    .filter(
      (root) => inside(root, actual) && inside(root, path.resolve(filePath)),
    )
    .sort((left, right) => right.length - left.length)[0];
  return match || null;
}

const inflight = new Map();
async function getReviewRendition(cache, input) {
  const key = createHash("sha256")
    .update("review-html-v1\0")
    .update(path.resolve(input.filePath))
    .update("\0")
    .update(input.html)
    .digest("hex");
  const target = path.join(cache, key + ".json");
  try {
    return JSON.parse(await fs.readFile(target, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (inflight.has(target)) return inflight.get(target);
  const task = (async () => {
    await fs.mkdir(cache, { recursive: true, mode: 0o700 });
    const shot = await captureReviewHtml(input);
    const temp = target + "." + randomUUID();
    try {
      await fs.writeFile(temp, JSON.stringify(shot), {
        flag: "wx",
        mode: 0o600,
      });
      // Atomic, exclusive publication also settles races between Electron instances.
      try {
        await fs.link(temp, target);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        return JSON.parse(await fs.readFile(target, "utf8"));
      }
      return shot;
    } finally {
      await fs.unlink(temp).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  })();
  inflight.set(target, task);
  try {
    return await task;
  } finally {
    inflight.delete(target);
  }
}
module.exports = {
  captureReviewHtml,
  getReviewRendition,
  authorizedReviewRoot,
};
