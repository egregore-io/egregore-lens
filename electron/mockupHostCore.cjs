const { createHash, randomBytes } = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { contentTypes, scriptTypes, htmlPolicy, inside } = require("./reviewHtmlPolicy.cjs");

// Lens itself serves mock-ups to the Mock-ups pane, in-process, through its own protocol on a
// private session. There is no server and no port. This module holds the rules and the request
// handler; mockupHost.cjs binds them to Electron. No Electron imports, so it tests under plain Node.

const MOCKUP_ORIGIN = "https://lens-mockups.invalid";
const MOCKUP_PARTITION = "lens-mockups";
// The single switch for a mock-up's own scripts (on). On: the page's own inline
// and same-root scripts run, still sealed: no network (CSP connect-src 'none' and the session's
// request filter), no frames, workers, navigation, windows, dialogs or permissions, and no Lens
// access (no preload, node or bridge in the guest). Off: the CSP forbids every script and .js/.mjs
// files are refused. Lens's element picking runs in an isolated world either way.
const MOCKUP_SCRIPTS = true;

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOKEN_BYTES = 64 * 1024 * 1024;
const MOCKUP_MARKER = ".mockup-owner";

function isHtmlPath(filePath) {
  return /\.html?$/i.test(filePath);
}

async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

// A mock-up folder: named "mockups" or "<topic>-mockups", or holding a .mockup-owner file.
async function isMockupFolder(dir) {
  const name = path.basename(dir);
  return name === "mockups" || /-mockups$/.test(name) || (await exists(path.join(dir, MOCKUP_MARKER)));
}

// The root a mock-up may load files from: the project that holds it, else the nearest mock-up
// folder above it, else its own folder (a file opened with "Open in Mock-ups").
async function resolveMockupRoot(filePath, projectRoots = []) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || !isHtmlPath(filePath)) return null;
  const actual = await fsp.realpath(filePath).catch(() => null);
  if (!actual || !isHtmlPath(actual)) return null;
  const stat = await fsp.stat(actual).catch(() => null);
  if (!stat || !stat.isFile()) return null;
  const project = projectRoots
    .filter((root) => typeof root === "string" && inside(root, actual))
    .sort((left, right) => right.length - left.length)[0];
  if (project) return { root: project, file: actual, source: "project" };
  for (let dir = path.dirname(actual); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!inside(dir, actual)) break;
    if (await isMockupFolder(dir)) return { root: dir, file: actual, source: "mockup-folder" };
  }
  const own = path.dirname(actual);
  return inside(own, actual) ? { root: own, file: actual, source: "file" } : null;
}

// Only the review store chooses the snapshot. A renderer supplies a version and
// expected digest, never a path to a private blob. Assets keep the original root.
async function readMockupVersion(file, review, invoke, dataHome) {
  if (!Number.isSafeInteger(review?.version) || review.version < 1 ||
      typeof review.sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(review.sourceHash) || !isHtmlPath(file)) {
    throw Error("Invalid mock-up version.");
  }
  const result = await invoke("comments.review_content", {
    path: file, version: review.version, source_only: true,
  });
  if (result?.source_hash !== review.sourceHash) throw Error("This mock-up version changed. Reopen it.");
  const home = await fsp.realpath(dataHome);
  const blob = path.join(home, "review-files", "blobs", review.sourceHash + path.extname(file).toLowerCase());
  if (await fsp.realpath(blob) !== blob) throw Error("Invalid mock-up snapshot.");
  const handle = await fsp.open(blob, fsp.constants.O_RDONLY | fsp.constants.O_NOFOLLOW | fsp.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw Error("Mock-up snapshots must be at most 16 MiB.");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size || (await handle.stat()).size !== stat.size ||
        createHash("sha256").update(bytes).digest("hex") !== review.sourceHash) {
      throw Error("Stored mock-up failed its integrity check.");
    }
    return decodeMockup(bytes);
  } finally {
    await handle.close();
  }
}

// The same for the shared reviews, by file ID. `content` is the command of the review store in the main
// process: it reads review-files/versions/<sha256> and checks the bytes. No path comes from the renderer.
async function readSharedMockupVersion(file, review, content) {
  const { fileId, projectId, version, sourceHash } = review ?? {};
  if (!Number.isSafeInteger(version) || version < 1 || typeof sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(sourceHash) ||
      typeof fileId !== "string" || !/^file_[0-9a-f]{32}$/.test(fileId) ||
      (projectId !== null && typeof projectId !== "string") || !isHtmlPath(file)) {
    throw Error("Invalid mock-up version.");
  }
  const stored = await content({ fileId, projectId }, version);
  if (await fsp.realpath(stored.path).catch(() => null) !== file) throw Error("This mock-up was moved. Reopen it.");
  if (stored.sha256 !== sourceHash) throw Error("This mock-up version changed. Reopen it.");
  if (stored.bytes.byteLength > MAX_FILE_BYTES) throw Error("Mock-up snapshots must be at most 16 MiB.");
  return decodeMockup(stored.bytes);
}

function decodeMockup(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw Error("This mock-up is not valid UTF-8. Save it as UTF-8 and reopen it.");
  }
}

function entryPathFor(root, file) {
  return path.relative(root, file).split(path.sep).map(encodeURIComponent).join("/");
}

function reply(status, body = null, headers = {}) {
  return { status, body, headers: { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...headers } };
}

function createMockupHost(options = {}) {
  const scripts = options.scripts ?? MOCKUP_SCRIPTS;
  const token = options.token ?? (() => randomBytes(16).toString("hex"));
  const maxFile = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotal = options.maxTokenBytes ?? MAX_TOKEN_BYTES;
  const policy = htmlPolicy({ scripts });
  const sessions = new Map();

  // One registration per shown document. `html` serves a version from memory (compare shows two at
  // once); without it the file is read from disk on each load, so a reload shows the latest save.
  function open({ root, file, html, owner }) {
    if (!inside(root, file) || !isHtmlPath(file)) throw Error("Invalid mock-up path.");
    if (html !== undefined && (typeof html !== "string" || Buffer.byteLength(html) > maxFile))
      throw Error("Invalid mock-up source.");
    const id = token();
    const entry = entryPathFor(root, file);
    const entryDecoded = path.relative(root, file).split(path.sep).join("/");
    sessions.set(id, { root, file, entry, entryDecoded, html, owner, served: 0 });
    return { token: id, url: `${MOCKUP_ORIGIN}/${id}/${entry}` };
  }

  function close(id, owner) {
    const session = sessions.get(id);
    if (session && (owner === undefined || session.owner === owner)) sessions.delete(id);
  }

  function closeOwner(owner) {
    for (const [id, session] of sessions) if (session.owner === owner) sessions.delete(id);
  }

  async function readCapped(session, file) {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return reply(404);
    session.served += stat.size;
    if (stat.size > maxFile || session.served > maxTotal) return reply(413);
    return { ok: await fsp.readFile(file) };
  }

  async function handle(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return reply(400);
    }
    if (url.origin !== MOCKUP_ORIGIN || request.method !== "GET") return reply(403);
    const [, id, ...rest] = url.pathname.split("/");
    const session = sessions.get(id);
    if (!session) return reply(404);
    let decoded;
    try {
      decoded = decodeURIComponent(rest.join("/"));
    } catch {
      return reply(400);
    }
    if (decoded === session.entryDecoded) {
      const headers = { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": policy };
      if (session.html !== undefined) return reply(200, session.html, headers);
      try {
        const canonical = await fsp.realpath(session.file);
        if (!inside(session.root, canonical)) return reply(403);
        const read = await readCapped(session, canonical);
        return read.ok ? reply(200, read.ok, headers) : read;
      } catch {
        return reply(404);
      }
    }
    const lexical = path.resolve(session.root, "." + path.sep + decoded);
    if (!inside(session.root, lexical)) return reply(403);
    const extension = path.extname(lexical).toLowerCase();
    const mime = contentTypes[extension];
    if (!mime || (!scripts && scriptTypes.has(extension))) return reply(403);
    try {
      const canonical = await fsp.realpath(lexical);
      if (!inside(session.root, canonical) || path.extname(canonical).toLowerCase() !== extension) return reply(403);
      const read = await readCapped(session, canonical);
      return read.ok ? reply(200, read.ok, { "Content-Type": mime }) : read;
    } catch {
      return reply(404);
    }
  }

  /** The file that a registration shows, for its owner only. */
  function fileOf(id, owner) {
    const session = sessions.get(id);
    return session && session.owner === owner ? session.file : null;
  }

  return { open, close, closeOwner, fileOf, handle, scripts, policy, size: () => sessions.size };
}

// Only requests the protocol handler can answer leave the mock-up session.
function isAllowedMockupRequest({ method, url, resourceType }) {
  if (typeof url !== "string") return false;
  if (url.startsWith("data:")) return resourceType === "image" || resourceType === "font";
  return method === "GET" && url.startsWith(MOCKUP_ORIGIN + "/");
}

// A mock-up's scripts run, so its webview must not block the host with alert/confirm/prompt.
function hardenMockupWebviewPreferences(webPreferences) {
  webPreferences.disableDialogs = true;
  return webPreferences;
}

module.exports = {
  MOCKUP_ORIGIN,
  MOCKUP_PARTITION,
  MOCKUP_SCRIPTS,
  createMockupHost,
  resolveMockupRoot,
  readMockupVersion,
  readSharedMockupVersion,
  isMockupFolder,
  isAllowedMockupRequest,
  hardenMockupWebviewPreferences,
};
