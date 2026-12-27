const path = require("node:path");

const guarded = new WeakSet();
// For each page, the download whose Save window may still be open.
const asking = new WeakMap();
const MAX_NAME_BYTES = 200;
// Addresses the person just gave to the Browser, each good for one download.
const TYPED_MS = 10_000;
let typed = [];

function withoutHash(value) {
  try {
    const url = new URL(value);
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

/** A Lens window says that the person asked for `url`: in a guest it hosts, or,
 *  before its webview exists, in the session of that site. */
function noteTypedAddress(owner, { url, guest, guestSession }, now = Date.now()) {
  const address = typeof url === "string" ? withoutHash(url) : null;
  if (!address || !/^https?:/.test(address)) return false;
  if (guest ? guest.hostWebContents !== owner : !guestSession) return false;
  typed = typed.filter((entry) => now - entry.at < TYPED_MS && !(entry.owner === owner && entry.url === address));
  typed.push({ owner, url: address, guest, guestSession, at: now });
  return true;
}

/** Whether this download is the address the person gave. True once. */
function takeTypedAddress(contents, item, now = Date.now()) {
  const first = withoutHash(item.getURLChain()[0]);
  const index = typed.findIndex((entry) => now - entry.at < TYPED_MS && entry.url === first &&
    entry.owner === contents.hostWebContents &&
    (entry.guest ? entry.guest === contents : entry.guestSession === contents.session));
  if (index < 0) return false;
  typed.splice(index, 1);
  return true;
}

/** The name a site suggests, as a plain file name: no folders, nothing invisible. */
function suggestedDownloadName(value) {
  const base = String(value ?? "").split(/[\\/]/).pop();
  const plain = base.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").replace(/^[\s.]+|[\s.]+$/g, "") || "download";
  const ending = /\.[a-z\d]{1,12}$/i.exec(plain)?.[0] ?? "";
  let stem = [...plain.slice(0, plain.length - ending.length)];
  while (Buffer.byteLength(stem.join("") + ending) > MAX_NAME_BYTES) stem = stem.slice(0, -1);
  return stem.join("") + ending;
}

/** A page saves a file only right after the person pressed something in it or
 *  gave its address, and only through the system's Save window, one at a time. Lens picks no place
 *  for the file and never opens it. */
function guardBrowserGuestDownloads(guestSession, downloadsFolder) {
  if (!guestSession?.on || guarded.has(guestSession)) return;
  guarded.add(guestSession);
  guestSession.on("will-download", (event, item, contents) => {
    const open = contents && asking.get(contents);
    // A chosen place means that the Save window of that one is closed.
    if (!contents || (open && !open.getSavePath()) || !(item.hasUserGesture() || takeTypedAddress(contents, item))) {
      event.preventDefault();
      return;
    }
    asking.set(contents, item);
    item.once("done", () => {
      if (asking.get(contents) === item) asking.delete(contents);
    });
    const name = suggestedDownloadName(item.getFilename());
    item.setSaveDialogOptions({ defaultPath: downloadsFolder ? path.join(downloadsFolder(), name) : name });
  });
}

module.exports = { guardBrowserGuestDownloads, noteTypedAddress, suggestedDownloadName };
