const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { BaseWindow, WebContentsView, dialog, session } = require("electron");

const EXPORT_ORIGIN = "https://lens-slides-pdf.invalid";
const EXPORT_ENTRY = "/slides.html";
const MAX_HTML_BYTES = 16 * 1024 * 1024;
const RENDER_TIMEOUT_MS = 30_000;
const EXPORT_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
const DEFAULT_PAGE_CSS = "@page { size: 13.333in 7.5in; margin: 0; }";

function sanitizePdfFileName(rawName) {
  const fallback = "slides.pdf";
  if (typeof rawName !== "string") return fallback;
  const base = rawName
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "")
    .replace(/^\.+/, "")
    .trim();
  if (!base) return fallback;
  const stem = base.replace(/\.(?:pptx?|pdf)$/i, "").trim();
  if (!stem) return fallback;
  return `${stem.slice(0, 180)}.pdf`;
}

function ensurePrintPageCss(html) {
  if (/@page\b/i.test(html)) return html;
  const styleTag = `<style>${DEFAULT_PAGE_CSS}</style>`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${styleTag}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${styleTag}</head><body>${html}</body></html>`;
}

async function writeFileAtomically(targetPath, buffer) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tempPath = path.join(dir, `.${base}.${randomUUID()}.tmp`);
  let handle = null;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

let exportQueue = Promise.resolve();

function renderHtmlToPdfBuffer(html) {
  const task = exportQueue.then(() => renderDocumentToPdf(html));
  exportQueue = task.catch(() => {});
  return task;
}

async function renderDocumentToPdf(rawHtml) {
  const html = ensurePrintPageCss(rawHtml);
  const partition = session.fromPartition("lens-slides-pdf-export", {
    cache: false,
  });
  partition.setPermissionRequestHandler((_web, _permission, respond) =>
    respond(false),
  );
  partition.setPermissionCheckHandler(() => false);
  const denyDownload = (event) => event.preventDefault();
  partition.on("will-download", denyDownload);
  partition.webRequest.onBeforeRequest((request, respond) => {
    const url = request.url || "";
    const allowed =
      request.method === "GET" &&
      (url === EXPORT_ORIGIN + EXPORT_ENTRY ||
        url === "about:blank" ||
        (url.startsWith("data:") &&
          ["image", "font"].includes(request.resourceType)));
    respond({ cancel: !allowed });
  });
  partition.protocol.handle("https", async (request) => {
    const url = new URL(request.url);
    if (
      url.origin !== EXPORT_ORIGIN ||
      url.pathname !== EXPORT_ENTRY ||
      request.method !== "GET"
    ) {
      return new Response(null, { status: 403 });
    }
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": EXPORT_CSP,
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  const win = new BaseWindow({
    show: false,
    useContentSize: true,
    width: 1280,
    height: 720,
  });
  const view = new WebContentsView({
    webPreferences: {
      session: partition,
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      javascript: false,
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
  view.setBounds({ x: 0, y: 0, width: 1280, height: 720 });
  const web = view.webContents;
  web.setWindowOpenHandler(() => ({ action: "deny" }));
  for (const eventName of [
    "will-navigate",
    "will-frame-navigate",
    "will-redirect",
    "will-attach-webview",
  ]) {
    web.on(eventName, (event) => event.preventDefault());
  }
  web.setAudioMuted(true);
  web.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");

  let timer;
  try {
    const run = async () => {
      await web.loadURL(EXPORT_ORIGIN + EXPORT_ENTRY);
      return await web.printToPDF({
        landscape: true,
        printBackground: true,
        preferCSSPageSize: true,
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });
    };
    return await Promise.race([
      run(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("PDF export timed out.")),
          RENDER_TIMEOUT_MS,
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
    await partition.clearStorageData().catch(() => {});
  }
}

async function exportSlidesPdf(input, parentWindow) {
  const html = typeof input?.html === "string" ? input.html : "";
  if (!html.trim()) {
    throw new Error("PDF export requires non-empty HTML content.");
  }
  if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
    throw new Error("Slide export HTML exceeds the 16 MiB size limit.");
  }

  const defaultName = sanitizePdfFileName(input?.defaultFileName);
  const saveResult = await dialog.showSaveDialog(parentWindow ?? undefined, {
    title: "Export PDF",
    defaultPath: defaultName,
    filters: [{ name: "PDF Document", extensions: ["pdf"] }],
  });
  if (saveResult.canceled || !saveResult.filePath) {
    return { saved: false, canceled: true };
  }

  const targetPath = saveResult.filePath;
  const pdfBuffer = await renderHtmlToPdfBuffer(html);
  await writeFileAtomically(targetPath, pdfBuffer);
  return { saved: true, path: targetPath };
}

module.exports = {
  exportSlidesPdf,
  sanitizePdfFileName,
  ensurePrintPageCss,
};
