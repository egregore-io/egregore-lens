const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createMockupHost, readMockupVersion } = require("./mockupHostCore.cjs");
const { createMobileDesktop } = require("./mobileDesktop.cjs");
const { mobileMockups } = require("./mobileMockups.cjs");

async function fixture(t, bytes) {
  const dataHome = await fs.mkdtemp(path.join(os.tmpdir(), "lens-version-"));
  t.after(() => fs.rm(dataHome, { recursive: true, force: true }));
  const dir = path.join(dataHome, "review-files", "blobs");
  const root = path.join(dataHome, "project-mockups");
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(root);
  const file = path.join(root, "draft.html");
  await fs.writeFile(file, "<h1>Newer</h1>");
  const sourceHash = createHash("sha256").update(bytes).digest("hex");
  const blob = path.join(dir, sourceHash + ".html");
  await fs.writeFile(blob, bytes);
  const review = { version: 1, sourceHash };
  const invoke = async (command, args) => {
    assert.equal(command, "comments.review_content");
    assert.deepEqual(args, { path: file, version: 1, source_only: true });
    return { source_hash: sourceHash, data_url: "" };
  };
  return { dataHome, file, root, blob, review, invoke };
}

test("desktop and phone serve a large pinned UTF-8 version with the original asset root", async t => {
  const text = "<p>Édition — 文書 🧭</p>".repeat(80000);
  const { dataHome, file, root, review, invoke } = await fixture(t, text);
  const html = await readMockupVersion(file, review, invoke, dataHome);
  const host = createMockupHost();
  const desktop = host.open({ root, file, html, owner: 1 });
  const mobile = createMobileDesktop({ dataHome, invoke }, () => {});
  const phone = await mobile.invoke("mockupOpen", { filePath: file, review });
  await fs.writeFile(path.join(root, "style.css"), "p{}");
  for (const [server, { url }] of [[host, desktop], [mobileMockups, phone]]) {
    const read = url => server.handle({ method: "GET", url });
    assert.equal((await read(url)).body.toString(), text);
    assert.equal((await read(url.replace("draft.html", "style.css"))).body.toString(), "p{}");
  }
  mobile.close();
  host.closeOwner(1);
});

test("invalid UTF-8, wrong version and changed snapshot produce distinct errors", async t => {
  const { dataHome, file, blob, review, invoke } = await fixture(t, Buffer.from([0xf0, 0x90]));
  const read = () => readMockupVersion(file, review, invoke, dataHome);
  await assert.rejects(read, /UTF-8/);
  await assert.rejects(readMockupVersion(file, { ...review, sourceHash: "a".repeat(64) }, invoke, dataHome), /changed/);
  await fs.writeFile(blob, "wrong");
  await assert.rejects(read, /integrity/);
});

test("phone closing during snapshot lookup cannot leak a token", async t => {
  const { file, dataHome, review, invoke } = await fixture(t, "<p>Old</p>");
  const before = mobileMockups.size();
  const mobile = createMobileDesktop({ dataHome, invoke: (...args) => {
    mobile.close();
    return invoke(...args);
  } }, () => {});
  await assert.rejects(mobile.invoke("mockupOpen", { filePath: file, review }), /unavailable/);
  assert.equal(mobileMockups.size(), before);
});
