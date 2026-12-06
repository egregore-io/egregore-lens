const { test } = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  MOCKUP_ORIGIN,
  MOCKUP_SCRIPTS,
  createMockupHost,
  resolveMockupRoot,
  isAllowedMockupRequest,
  hardenMockupWebviewPreferences,
} = require("./mockupHostCore.cjs");

async function tree(files) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "lens-mockups-")));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(base, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, body);
  }
  return base;
}

const get = (host, url) => host.handle({ method: "GET", url });

test("scripts are on by default, and the switch turns them off", () => {
  assert.equal(MOCKUP_SCRIPTS, true);
  assert.equal(createMockupHost({ token: () => "t" }).scripts, true);
  assert.match(createMockupHost({ token: () => "t" }).policy, /connect-src 'none'/);
});

test("with scripts off the CSP forbids script and .js files are refused", async () => {
  const base = await tree({ "a-mockups/page.html": "<h1>Hi</h1>", "a-mockups/app.js": "x()", "a-mockups/s.css": "b{}" });
  try {
    const host = createMockupHost({ scripts: false, token: () => "t1" });
    const { url } = host.open({ root: path.join(base, "a-mockups"), file: path.join(base, "a-mockups/page.html") });
    assert.equal(url, `${MOCKUP_ORIGIN}/t1/page.html`);
    const page = await get(host, url);
    assert.equal(page.status, 200);
    assert.match(page.headers["Content-Security-Policy"], /script-src 'none'/);
    assert.equal(page.headers["X-Content-Type-Options"], "nosniff");
    assert.equal((await get(host, `${MOCKUP_ORIGIN}/t1/app.js`)).status, 403);
    const css = await get(host, `${MOCKUP_ORIGIN}/t1/s.css`);
    assert.equal(css.status, 200);
    assert.equal(css.headers["Content-Type"], "text/css");
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test("the script switch allows the page's own scripts", async () => {
  const base = await tree({ "m/page.html": "<p>", "m/app.js": "x()" });
  try {
    const host = createMockupHost({ scripts: true, token: () => "t" });
    host.open({ root: path.join(base, "m"), file: path.join(base, "m/page.html") });
    assert.match((await get(host, `${MOCKUP_ORIGIN}/t/page.html`)).headers["Content-Security-Policy"], /script-src 'self'/);
    assert.equal((await get(host, `${MOCKUP_ORIGIN}/t/app.js`)).status, 200);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test("nothing outside the root, no dot files, no symlink escapes, no unknown types", async () => {
  const base = await tree({ "root/page.html": "<p>", "secret.css": "s", "root/.hidden.css": "h", "root/notes.txt": "n" });
  try {
    await fsp.symlink(path.join(base, "secret.css"), path.join(base, "root/link.css"));
    const host = createMockupHost({ token: () => "t" });
    host.open({ root: path.join(base, "root"), file: path.join(base, "root/page.html") });
    for (const rel of ["..%2Fsecret.css", "%2E%2E/secret.css", ".hidden.css", "link.css", "notes.txt", "%E0%A4%A"]) {
      const { status } = await get(host, `${MOCKUP_ORIGIN}/t/${rel}`);
      assert.ok(status >= 400, `${rel} answered ${status}`);
    }
    assert.equal((await get(host, `${MOCKUP_ORIGIN}/nope/page.html`)).status, 404);
    assert.equal((await get(host, `https://evil.invalid/t/page.html`)).status, 403);
    assert.equal((await host.handle({ method: "POST", url: `${MOCKUP_ORIGIN}/t/page.html` })).status, 403);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test("a version is served from memory, two at once, and closing ends them", async () => {
  const base = await tree({ "m/page.html": "<p>disk</p>" });
  try {
    let n = 0;
    const host = createMockupHost({ token: () => "v" + ++n });
    const file = path.join(base, "m/page.html");
    const one = host.open({ root: path.join(base, "m"), file, html: "<p>v1</p>", owner: 7 });
    const two = host.open({ root: path.join(base, "m"), file, html: "<p>v2</p>", owner: 7 });
    assert.equal((await get(host, one.url)).body, "<p>v1</p>");
    assert.equal((await get(host, two.url)).body, "<p>v2</p>");
    host.close(one.token, 8);
    assert.equal((await get(host, one.url)).status, 200, "another owner cannot close it");
    host.closeOwner(7);
    assert.equal((await get(host, one.url)).status, 404);
    assert.equal(host.size(), 0);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test("size caps answer 413", async () => {
  const base = await tree({ "m/page.html": "<p>", "m/big.png": Buffer.alloc(40) });
  try {
    const host = createMockupHost({ token: () => "t", maxFileBytes: 32, maxTokenBytes: 1000 });
    host.open({ root: path.join(base, "m"), file: path.join(base, "m/page.html") });
    assert.equal((await get(host, `${MOCKUP_ORIGIN}/t/big.png`)).status, 413);
    assert.throws(() => host.open({ root: path.join(base, "m"), file: path.join(base, "m/page.html"), html: "x".repeat(33) }));
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test("root: project first, then the nearest mock-up folder, then the file's own folder", async () => {
  const base = await tree({
    "proj/mockups/a.html": "<p>",
    "temp/topic-mockups/sub/b.html": "<p>",
    "owned/x/.mockup-owner": "box",
    "owned/x/c.html": "<p>",
    "loose/d.html": "<p>",
    "loose/e.txt": "",
  });
  try {
    const project = path.join(base, "proj");
    assert.deepEqual(await resolveMockupRoot(path.join(base, "proj/mockups/a.html"), [project]),
      { root: project, file: path.join(base, "proj/mockups/a.html"), source: "project" });
    assert.equal((await resolveMockupRoot(path.join(base, "temp/topic-mockups/sub/b.html"))).root, path.join(base, "temp/topic-mockups"));
    assert.equal((await resolveMockupRoot(path.join(base, "owned/x/c.html"))).root, path.join(base, "owned/x"));
    assert.equal((await resolveMockupRoot(path.join(base, "loose/d.html"))).source, "file");
    assert.equal(await resolveMockupRoot(path.join(base, "loose/e.txt")), null);
    assert.equal(await resolveMockupRoot("relative/a.html"), null);
    assert.equal(await resolveMockupRoot(path.join(base, "missing.html")), null);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test("the session lets out only its own origin and data: images and fonts", () => {
  assert.ok(isAllowedMockupRequest({ method: "GET", url: `${MOCKUP_ORIGIN}/t/a.css`, resourceType: "stylesheet" }));
  assert.ok(isAllowedMockupRequest({ method: "GET", url: "data:image/png;base64,AA", resourceType: "image" }));
  assert.ok(!isAllowedMockupRequest({ method: "GET", url: "data:text/html,x", resourceType: "subFrame" }));
  assert.ok(!isAllowedMockupRequest({ method: "GET", url: "https://example.com/x", resourceType: "image" }));
  assert.ok(!isAllowedMockupRequest({ method: "POST", url: `${MOCKUP_ORIGIN}/t/a`, resourceType: "xhr" }));
  assert.ok(!isAllowedMockupRequest({ method: "GET", url: `${MOCKUP_ORIGIN}.evil/t`, resourceType: "image" }));
});

test("hardenMockupWebviewPreferences disables dialogs on mock-up guests", () => {
  const prefs = { sandbox: true, disableDialogs: false };
  const result = hardenMockupWebviewPreferences(prefs);
  assert.equal(result, prefs);
  assert.equal(result.disableDialogs, true);
});
