const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const source = readFileSync(require.resolve("../public/needs-you-worker.js"), "utf8");
const origin = "https://relay.example";
const css = origin + "/lens/assets/main-AbCd1234.css";
const js = origin + "/lens/assets/entry-AbCd1234.js";

function asset(mime = "text/css", overrides = {}) {
  const response = new Response("test", { headers: { "Content-Type": mime } });
  return Object.assign(Object.create(null), {
    type: "basic", status: 200, headers: response.headers,
    clone: () => asset(mime), ...overrides,
  });
}

function fixture() {
  const events = {};
  const rows = new Map();
  const calls = [];
  const cache = {
    match: async key => rows.get(key),
    put: async (key, value) => rows.set(key, value),
    keys: async () => [...rows.keys()],
    delete: async key => rows.delete(key),
  };
  const caches = { open: async () => cache };
  const runtime = {
    AbortController, ReadableStream, Response, URL, caches, clearTimeout, setTimeout,
    self: { location: { origin }, addEventListener: (type, handler) => { events[type] = handler; } },
    fetch: async request => {
      calls.push(request.url);
      return request.url.endsWith(".css") ? asset() : asset("application/javascript; charset=utf-8");
    },
  };
  vm.runInNewContext(source, runtime);
  function send(url, overrides = {}) {
    let response, saved;
    events.fetch({
      request: { url, method: "GET", headers: new Headers(), ...overrides },
      respondWith: value => { response = value; },
      waitUntil: value => { saved = value; },
    });
    return { response, saved };
  }
  return { send, calls, rows, cache, caches, runtime };
}

test("hashed CSS and JS are cache-first with header-free keys and FIFO eviction", async () => {
  const { send, calls, rows } = fixture();
  for (let i = 0; i < 768; i++) rows.set(String(i), asset());
  for (const url of [css, js]) {
    const { response, saved } = send(url, { headers: new Headers({ "X-Test": "private" }) });
    assert.equal((await response).status, 200);
    await saved;
    assert.equal(await send(url).response, rows.get(url));
  }
  assert.deepEqual(calls, [css, js]);
  assert.equal(rows.size, 768);
  assert.equal(rows.has("0"), false);
  assert.equal(rows.has("1"), false);
});

test("a font comes over the line once", async () => {
  const { send, calls, rows, runtime } = fixture();
  const font = origin + "/lens/fonts/google-sans/GoogleSansFlex-Variable.woff2";
  runtime.fetch = async request => { calls.push(request.url); return asset("font/woff2"); };
  for (let i = 0; i < 2; i++) {
    const { response, saved } = send(font);
    assert.equal((await response).status, 200);
    await saved;
  }
  assert.deepEqual(calls, [font]);
  assert.deepEqual([...rows.keys()], [font]);
  assert.equal(send(origin + "/lens/fonts/google-sans/LICENSE.txt").response, undefined);
});

test("entry, sign-in, API, unversioned, cross-origin and partial requests bypass fetch handling", () => {
  const { send } = fixture();
  for (const url of [origin+"/lens/", origin+"/lens/index.html", origin+"/login",
    origin+"/api/v1/me", origin+"/lens/socket", origin+"/lens/assets/main.css",
    origin+"/lens/needs-you-worker.js", css+"?x=1", css.replace(origin, "https://example.org")]) {
    assert.equal(send(url).response, undefined);
  }
  for (const options of [{ mode: "navigate" }, { method: "POST" }, { headers: new Headers({ range: "bytes=0-1" }) }]) {
    assert.equal(send(css, options).response, undefined);
  }
});

test("never persist login, redirects, invalid MIME, opaque, partial or failed responses", async () => {
  const { send, rows, runtime } = fixture();
  for (const response of [asset("text/html"), asset("text/javascript"), asset("text/css", { redirected: true }),
    asset("text/css", { type: "opaque" }), asset("text/css", { status: 206 }), asset("text/css", { status: 503 })]) {
    runtime.fetch = async () => response;
    const result = send(css);
    assert.equal(await result.response, response);
    await result.saved;
    assert.equal(rows.size, 0);
  }
});

test("cache denial, stalled reads and quota failures cannot block a live response", async () => {
  const { send, cache, caches } = fixture();
  cache.put = async () => { throw Error("quota"); };
  const result = send(css);
  assert.equal((await result.response).status, 200);
  await result.saved;
  caches.open = async () => { throw Error("disabled"); };
  assert.equal((await send(js).response).status, 200);
  caches.open = () => new Promise(() => {});
  assert.equal((await send(css).response).status, 200);
});

function download(chunks, { stops = false } = {}) {
  const body = new ReadableStream({
    start(stream) {
      for (const chunk of chunks) stream.enqueue(new TextEncoder().encode(chunk));
      if (!stops) stream.close(); // Otherwise: no bytes, no end, no error.
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/javascript" } });
  Object.defineProperty(response, "type", { value: "basic" });
  return response;
}

async function settle(t, work) {
  let settled = false;
  void work.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 400 && !settled; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  assert(settled, "The download never settled");
  return work;
}

test("a download that goes silent halfway is asked for again and arrives whole", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { send, rows, runtime } = fixture();
  Object.assign(runtime, { Date, setTimeout, clearTimeout });
  const answers = [() => new Promise(() => {}), () => download(["import ", "\"./a"], { stops: true }),
    () => download(["imp", "ort \"./a.js", "\";"])];
  let asked = 0;
  runtime.fetch = async () => answers[asked++]();
  const { response, saved } = send(js);
  const text = settle(t, Promise.resolve(response).then(value => value.text()));
  assert.equal(await text, "import \"./a.js\";");
  assert.equal(asked, 3);
  await saved;
  assert.equal(await rows.get(js).text(), "import \"./a.js\";");
});

test("a link that stays dead ends in an error, not in endless waiting", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { send, rows, runtime } = fixture();
  Object.assign(runtime, { Date, setTimeout, clearTimeout });
  runtime.fetch = () => new Promise(() => {});
  const { response } = send(js);
  await assert.rejects(settle(t, Promise.resolve(response)), /stopped/);
  assert.equal(rows.size, 0);
});
