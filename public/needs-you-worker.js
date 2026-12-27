// Needs-you phone Web Push service worker.
// Cache only the release's fingerprinted code and styles, and its fonts (a
// changed font gets a new name; the largest has 2 MB). The entry, manifest,
// sign-in, RPC and other user-specific traffic always go through the Gateway.
const ASSET_CACHE = "lens-renderer-assets-v1";
const ASSET_LIMIT = 768;
const ASSET_PATH = /^\/lens\/(?:assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(?:m?js|css)|fonts\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.woff2)$/;

function validAsset(response, extension) {
  // "default" is a response this worker put together itself (fetchAsset).
  if (response?.status !== 200 || response.redirected || !["basic", "default"].includes(response.type)) return false;
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  return extension === "css" ? mime === "text/css" : extension === "woff2" ? mime === "font/woff2" :
    mime === "application/javascript" || mime === "text/javascript";
}

async function lookupAsset(url) {
  // Storage may be disabled, or stalled while a browser background task runs.
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const cache = await caches.open(ASSET_CACHE);
        return { cache, hit: await cache.match(url) };
      })(),
      new Promise(resolve => { timer = setTimeout(() => resolve({}), 250); }),
    ]);
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

// Coalesce concurrent chunk writes into one FIFO trim per wave.
let writers = 0;
async function saveAsset(cache, url, copy) {
  writers++;
  try {
    // A URL-only key keeps request headers out of storage.
    await cache.put(url, copy);
  } finally {
    if (--writers === 0) {
      const keys = await cache.keys();
      const excess = keys.length - ASSET_LIMIT;
      if (excess > 0) await Promise.all(keys.slice(0, excess).map(key => cache.delete(key)));
    }
  }
}

// A phone that changes networks can leave a download on the old connection: no
// more bytes, and no error either. The browser waits for it without end, and
// so does everything that imports the file. Ask again when nothing arrives.
// A slow line that loses packets is quiet for ten seconds and more, too, and
// asking again throws away what arrived. Only a longer silence of all files says
// that the connection is gone.
const QUIET_MS = 30_000;
const ATTEMPTS = 5;
// Bytes of any file count: on a slow link the files wait for each other.
let lastBytesAt = 0;

async function unlessQuiet(work, controller, limit) {
  const startedAt = Date.now();
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      const check = () => {
        const left = Math.max(startedAt, lastBytesAt) + limit - Date.now();
        if (left > 0) { timer = setTimeout(check, left); return; }
        controller.abort();
        reject(new TypeError("The download stopped."));
      };
      timer = setTimeout(check, limit);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAsset(request, extension) {
  let failures = 0;
  let source; // the connection in use: { controller, reader, skip }
  let sent = 0;

  async function keepTrying(step) {
    for (;;) {
      try {
        return await step();
      } catch (error) {
        source = undefined;
        if (++failures >= ATTEMPTS) throw error;
        await new Promise(resolve => setTimeout(resolve, failures * 500));
      }
    }
  }
  const limit = () => QUIET_MS * Math.min(failures + 1, 3);

  async function connect() {
    const controller = new AbortController();
    const response = await unlessQuiet(fetch(request, { signal: controller.signal }), controller, limit());
    return { controller, response };
  }

  async function read() {
    if (!source) {
      const { controller, response } = await connect();
      if (!validAsset(response, extension) || !response.body) throw new TypeError("The file is not available.");
      // The name carries the hash of the content: skip what the page has.
      source = { controller, reader: response.body.getReader(), skip: sent };
    }
    for (;;) {
      const { done, value } = await unlessQuiet(source.reader.read(), source.controller, limit());
      if (done) return undefined;
      lastBytesAt = Date.now();
      if (value.length <= source.skip) { source.skip -= value.length; continue; }
      const fresh = value.subarray(source.skip);
      source.skip = 0;
      sent += fresh.length;
      failures = 0;
      return fresh;
    }
  }

  const { controller, response } = await keepTrying(connect);
  if (!validAsset(response, extension) || !response.body) return response;
  source = { controller, reader: response.body.getReader(), skip: 0 };
  return new Response(new ReadableStream({
    async pull(stream) {
      const bytes = await keepTrying(read);
      if (bytes) stream.enqueue(bytes);
      else stream.close();
    },
    cancel() { source?.controller.abort(); },
  }), { status: 200, headers: response.headers });
}

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || request.mode === "navigate" || request.headers.has("range")) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.search || url.hash) return;
  if (!ASSET_PATH.test(url.pathname)) return;
  const extension = url.pathname.split(".").at(-1);

  const result = (async () => {
    const { cache, hit } = await lookupAsset(url.href);
    if (validAsset(hit, extension)) return { response: hit };
    const response = await fetchAsset(request, extension);
    if (!cache || !validAsset(response, extension)) return { response };
    return { response, saved: saveAsset(cache, url.href, response.clone()) };
  })();
  // Stream immediately. Quota errors during background persistence may never
  // turn a successful transfer into a failed import.
  event.respondWith(result.then(item => item.response));
  event.waitUntil(result.then(item => item.saved).catch(() => {}));
});

const TAG_PREFIX = "lens-needs-you:";
const LEGACY_TAG = "lens-needs-you";
const ICON_PATH = "/lens/lens-mobile-512.png";
const FALLBACK_BODY = "Open Lens to review a pending request.";

function titleForKind(kind) {
  if (kind === "decision") return "Lens · Decision";
  if (kind === "conversation") return "Lens · Conversation";
  if (kind === "action") return "Lens · Action";
  return "Lens · Needs you";
}

function parsePushPayload(event) {
  const fallback = { id: "", kind: "action", reason: FALLBACK_BODY };
  if (!event.data) return fallback;
  try {
    const parsed = event.data.json();
    if (!parsed || typeof parsed !== "object") return fallback;
    const id = typeof parsed.id === "string" ? parsed.id.trim().slice(0, 128) : "";
    const kind = typeof parsed.kind === "string" ? parsed.kind.trim().toLowerCase() : "action";
    const rawReason = typeof parsed.reason === "string" ? parsed.reason.replace(/\s+/g, " ").trim() : "";
    return {
      id,
      kind,
      reason: rawReason ? rawReason.slice(0, 160) : FALLBACK_BODY,
    };
  } catch {
    return fallback;
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const payload = parsePushPayload(event);
  event.waitUntil((async () => {
    const scope = self.registration.scope;
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const foreground = pages.some(
      (client) =>
        typeof client.url === "string" &&
        client.url.startsWith(scope) &&
        (client.visibilityState === "visible" || client.focused === true),
    );
    if (foreground) return;
    const tag = payload.id ? TAG_PREFIX + payload.id : LEGACY_TAG;
    await self.registration.showNotification(titleForKind(payload.kind), {
      body: payload.reason,
      tag,
      renotify: false,
      icon: ICON_PATH,
      badge: ICON_PATH,
      data: { id: payload.id, kind: payload.kind },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  const tag = event.notification.tag || "";
  if (tag !== LEGACY_TAG && !tag.startsWith(TAG_PREFIX)) return;
  event.notification.close();
  const data = event.notification.data && typeof event.notification.data === "object"
    ? event.notification.data
    : null;
  const itemId = data && typeof data.id === "string" ? data.id.trim() : "";
  event.waitUntil((async () => {
    const scope = self.registration.scope;
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = pages.find(
      (client) =>
        typeof client.url === "string" &&
        client.url.startsWith(scope) &&
        (!client.frameType || client.frameType === "top-level"),
    );
    if (!page) {
      const target = itemId
        ? new URL("?needsYou=" + encodeURIComponent(itemId), scope).href
        : scope;
      return self.clients.openWindow(target);
    }
    await page.focus();
    page.postMessage({ type: "lens:needsYouOpen", itemId });
  })());
});
