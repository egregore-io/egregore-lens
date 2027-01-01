const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createArtifactServerRegistry } = require("./artifactServer.cjs");

const IMAGE_CASES = [
  { name: "sample.png", mime: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  { name: "sample.jpg", mime: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) },
  { name: "sample.webp", mime: "image/webp", bytes: Buffer.from("RIFF\x00\x00\x00\x00WEBP") },
  { name: "sample.svg", mime: "image/svg+xml", bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") },
  { name: "sample.gif", mime: "image/gif", bytes: Buffer.from("GIF89a") },
  { name: "sample.avif", mime: "image/avif", bytes: Buffer.from("\x00\x00\x00\x1cftypavif") },
  { name: "sample.apng", mime: "image/apng", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  { name: "sample.ico", mime: "image/x-icon", bytes: Buffer.from([0x00, 0x00, 0x01, 0x00]) },
  { name: "sample.bmp", mime: "image/bmp", bytes: Buffer.from("BM") },
];

async function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("serves image formats inside the file's own project root with exact MIME types and nosniff", async () => {
  const rootA = await makeTempDir("lens-artifact-img-a-");
  const port = 17731;
  const registry = createArtifactServerRegistry({ projectPort: port });

  try {
    for (const item of IMAGE_CASES) {
      await fsp.writeFile(path.join(rootA, item.name), item.bytes);
    }
    registry.registerRoot("project", rootA);
    await registry.start("project");

    for (const item of IMAGE_CASES) {
      const target = path.join(rootA, item.name);
      const url = registry.urlForPath("project", target, rootA);
      const response = await fetch(url);
      assert.equal(response.status, 200, `${item.name} should return 200`);
      assert.equal(response.headers.get("content-type"), item.mime, `${item.name} MIME`);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff", `${item.name} nosniff`);
      const body = Buffer.from(await response.arrayBuffer());
      assert.deepEqual(body, item.bytes, `${item.name} bytes`);
    }
  } finally {
    await registry.stop("project");
    await fsp.rm(rootA, { recursive: true, force: true });
  }
});

test("refuses ../ escape outside root in urlForPath and HTTP handleRequest", async () => {
  const parent = await makeTempDir("lens-artifact-escape-");
  const rootA = path.join(parent, "project-a");
  const outsideFile = path.join(parent, "secret.png");
  await fsp.mkdir(rootA);
  await fsp.writeFile(outsideFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const port = 17732;
  const registry = createArtifactServerRegistry({ projectPort: port });

  try {
    registry.registerRoot("project", rootA);
    await registry.start("project");

    const traversalPath = path.join(rootA, "..", "secret.png");
    assert.throws(() => registry.urlForPath("project", traversalPath, rootA));

    const realRootA = fs.realpathSync(rootA);
    const directUrl = `http://127.0.0.1:${port}/files/${encodeURIComponent(traversalPath)}?root=${encodeURIComponent(realRootA)}`;
    const response = await fetch(directUrl);
    assert.equal(response.status, 403);
  } finally {
    await registry.stop("project");
    await fsp.rm(parent, { recursive: true, force: true });
  }
});

test("refuses symlink pointing outside root AND symlink pointing into a second registered project root", async () => {
  const parent = await makeTempDir("lens-artifact-symlink-");
  const rootA = path.join(parent, "project-a");
  const rootB = path.join(parent, "project-b");
  const outsideFile = path.join(parent, "outside.png");
  const rootBFile = path.join(rootB, "other-project.png");
  const linkToOutside = path.join(rootA, "link-outside.png");
  const linkToRootB = path.join(rootA, "link-root-b.png");
  const subdir = path.join(rootA, "subdir");

  await fsp.mkdir(rootA);
  await fsp.mkdir(rootB);
  await fsp.mkdir(subdir);
  await fsp.writeFile(outsideFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fsp.writeFile(rootBFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fsp.symlink(outsideFile, linkToOutside);
  await fsp.symlink(rootBFile, linkToRootB);

  const port = 17733;
  const registry = createArtifactServerRegistry({ projectPort: port });

  try {
    registry.registerRoot("project", rootA);
    registry.registerRoot("project", rootB);
    await registry.start("project");

    // Both symlinks must be refused by urlForPath when confined to rootA.
    assert.throws(() => registry.urlForPath("project", linkToOutside, rootA));
    assert.throws(() => registry.urlForPath("project", linkToRootB, rootA));
    // Non-file (directory) must also be refused.
    assert.throws(() => registry.urlForPath("project", subdir, rootA));

    // HTTP handleRequest must ALSO refuse both symlinks and directories when ?root=rootA is specified.
    const realRootA = fs.realpathSync(rootA);
    const resOutside = await fetch(
      `http://127.0.0.1:${port}/files/${encodeURIComponent(linkToOutside)}?root=${encodeURIComponent(realRootA)}`,
    );
    assert.equal(resOutside.status, 403);

    const resRootB = await fetch(
      `http://127.0.0.1:${port}/files/${encodeURIComponent(linkToRootB)}?root=${encodeURIComponent(realRootA)}`,
    );
    assert.equal(resRootB.status, 403);

    const resDir = await fetch(
      `http://127.0.0.1:${port}/files/${encodeURIComponent(subdir)}?root=${encodeURIComponent(realRootA)}`,
    );
    assert.equal(resDir.status, 403);

    // Sanity: rootB's own file is still served when confined to rootB.
    const rootBUrl = registry.urlForPath("project", rootBFile, rootB);
    const resOwnRootB = await fetch(rootBUrl);
    assert.equal(resOwnRootB.status, 200);
  } finally {
    await registry.stop("project");
    await fsp.rm(parent, { recursive: true, force: true });
  }
});

test("refuses dotfiles, dotdirs, and symlinks to dotfiles inside confined root with 403", async () => {
  const rootA = await makeTempDir("lens-artifact-dotfiles-");
  const hiddenDir = path.join(rootA, ".hidden");
  const bashrc = path.join(rootA, ".bashrc");
  const envFile = path.join(rootA, ".env");
  const hiddenImg = path.join(hiddenDir, "img.png");
  const linkToDotfile = path.join(rootA, "innocent.png");

  await fsp.mkdir(hiddenDir);
  await fsp.writeFile(bashrc, "export SECRET=1\n");
  await fsp.writeFile(envFile, "API_KEY=secret\n");
  await fsp.writeFile(hiddenImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fsp.symlink(hiddenImg, linkToDotfile);

  const port = 17734;
  const registry = createArtifactServerRegistry({ projectPort: port });

  try {
    registry.registerRoot("project", rootA);
    await registry.start("project");

    const realRootA = fs.realpathSync(rootA);
    for (const target of [bashrc, envFile, hiddenImg, linkToDotfile]) {
      assert.throws(() => registry.urlForPath("project", target, rootA), `urlForPath should refuse ${target}`);
      const res = await fetch(
        `http://127.0.0.1:${port}/files/${encodeURIComponent(target)}?root=${encodeURIComponent(realRootA)}`,
      );
      assert.equal(res.status, 403, `HTTP GET should return 403 for ${target}`);
    }
  } finally {
    await registry.stop("project");
    await fsp.rm(rootA, { recursive: true, force: true });
  }
});

test("uses ephemeral port by default when no port option is passed", async () => {
  const rootA = await makeTempDir("lens-artifact-ephemeral-");
  const imgPath = path.join(rootA, "ok.png");
  await fsp.writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const registry = createArtifactServerRegistry();
  try {
    registry.registerRoot("project", rootA);
    const started = await registry.start("project");
    assert.ok(Number.isInteger(started.port) && started.port > 0, `expected ephemeral port > 0, got ${started.port}`);
    assert.notEqual(started.port, 17632, "should bind ephemeral port rather than fixed default 17632");

    const url = registry.urlForPath("project", imgPath, rootA);
    assert.ok(url.startsWith(`http://127.0.0.1:${started.port}/`), `url should use bound ephemeral port: ${url}`);
    const res = await fetch(url);
    assert.equal(res.status, 200);
  } finally {
    await registry.stopAll();
    await fsp.rm(rootA, { recursive: true, force: true });
  }
});

test("requires valid per-root capability token and rejects missing/wrong token or ?root= bypass with 403", async () => {
  const rootA = await makeTempDir("lens-artifact-token-a-");
  const rootB = await makeTempDir("lens-artifact-token-b-");
  const fileA = path.join(rootA, "a.png");
  const fileB = path.join(rootB, "b.png");
  await fsp.writeFile(fileA, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fsp.writeFile(fileB, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const registry = createArtifactServerRegistry();
  try {
    const regA = registry.registerRoot("project", rootA);
    registry.registerRoot("project", rootB);
    const { port } = await registry.start("project");

    const urlA = registry.urlForPath("project", fileA, rootA);
    assert.match(urlA, new RegExp(`^http://127\\.0\\.0\\.1:${port}/[a-f0-9]{48}/files/`));
    assert.ok(!urlA.includes("?root="), `URL must not include ?root= query parameter: ${urlA}`);

    // Legacy tokenless /files/... must return 403.
    const resNoToken = await fetch(`http://127.0.0.1:${port}/files/${encodeURIComponent(fileA)}`);
    assert.equal(resNoToken.status, 403);

    // Wrong token must return 403.
    const wrongToken = "0".repeat(48);
    const resWrongToken = await fetch(`http://127.0.0.1:${port}/${wrongToken}/files/${encodeURIComponent(fileA)}`);
    assert.equal(resWrongToken.status, 403);

    // Token for rootA cannot read file in rootB even if ?root=rootB is appended.
    const tokenA = regA.token;
    const resCrossToken = await fetch(
      `http://127.0.0.1:${port}/${tokenA}/files/${encodeURIComponent(fileB)}?root=${encodeURIComponent(rootB)}`,
    );
    assert.equal(resCrossToken.status, 403);

    // Valid token for rootA reads fileA.
    const resOk = await fetch(urlA);
    assert.equal(resOk.status, 200);
  } finally {
    await registry.stopAll();
    await fsp.rm(rootA, { recursive: true, force: true });
    await fsp.rm(rootB, { recursive: true, force: true });
  }
});

test("unconditionally blocks dot-segments on ALL requests (even without explicit rootPath)", async () => {
  const rootA = await makeTempDir("lens-artifact-uncond-dot-");
  const gitDir = path.join(rootA, ".git");
  await fsp.mkdir(gitDir);
  const envFile = path.join(rootA, ".env");
  const gitConfig = path.join(gitDir, "config");
  const bashrc = path.join(rootA, ".bashrc");
  await fsp.writeFile(envFile, "SECRET=1\n");
  await fsp.writeFile(gitConfig, "[core]\n");
  await fsp.writeFile(bashrc, "export A=1\n");

  const registry = createArtifactServerRegistry();
  try {
    const reg = registry.registerRoot("project", rootA);
    const { port } = await registry.start("project");

    for (const target of [envFile, gitConfig, bashrc]) {
      assert.throws(() => registry.urlForPath("project", target), `urlForPath without rootPath must refuse ${target}`);
      const res = await fetch(`http://127.0.0.1:${port}/${reg.token}/files/${encodeURIComponent(target)}`);
      assert.equal(res.status, 403, `HTTP GET with valid token must still return 403 for ${target}`);
    }
  } finally {
    await registry.stopAll();
    await fsp.rm(rootA, { recursive: true, force: true });
  }
});

test("images-only mode refuses .js/.html/.css with 403 and sends hardened security headers on 200", async () => {
  const rootA = await makeTempDir("lens-artifact-imgonly-");
  const pngFile = path.join(rootA, "ok.png");
  const jsFile = path.join(rootA, "evil.js");
  const htmlFile = path.join(rootA, "evil.html");
  const cssFile = path.join(rootA, "evil.css");
  await fsp.writeFile(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fsp.writeFile(jsFile, "alert(1)");
  await fsp.writeFile(htmlFile, "<script>alert(1)</script>");
  await fsp.writeFile(cssFile, "body { color: red; }");

  const registry = createArtifactServerRegistry();
  try {
    const imgReg = registry.registerRoot("project", rootA, { mode: "images" });
    const { port } = await registry.start("project");

    const okUrl = registry.urlForPath("project", pngFile, rootA, { mode: "images" });
    const okRes = await fetch(okUrl);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "image/png");
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(okRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(okRes.headers.get("cache-control"), "no-store");

    for (const forbidden of [jsFile, htmlFile, cssFile]) {
      assert.throws(
        () => registry.urlForPath("project", forbidden, rootA, { mode: "images" }),
        `urlForPath(mode:images) must refuse ${forbidden}`,
      );
      const res = await fetch(`http://127.0.0.1:${port}/${imgReg.token}/files/${encodeURIComponent(forbidden)}`);
      assert.equal(res.status, 403, `image-only token must refuse ${forbidden} with 403`);
    }
  } finally {
    await registry.stopAll();
    await fsp.rm(rootA, { recursive: true, force: true });
  }
});

test("rejects external Origin header with 403 while allowing absent, null, or allowlisted Origin", async () => {
  const rootA = await makeTempDir("lens-artifact-origin-");
  const pngFile = path.join(rootA, "ok.png");
  await fsp.writeFile(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const registry = createArtifactServerRegistry({
    allowedOrigins: ["http://localhost:1421"],
  });
  try {
    registry.registerRoot("project", rootA);
    await registry.start("project");
    const url = registry.urlForPath("project", pngFile, rootA);

    const resEvil = await fetch(url, { headers: { Origin: "https://evil.example" } });
    assert.equal(resEvil.status, 403);

    const resNull = await fetch(url, { headers: { Origin: "null" } });
    assert.equal(resNull.status, 200);

    const resAllowed = await fetch(url, { headers: { Origin: "http://localhost:1421" } });
    assert.equal(resAllowed.status, 200);
    assert.equal(resAllowed.headers.get("access-control-allow-origin"), "http://localhost:1421");
  } finally {
    await registry.stopAll();
    await fsp.rm(rootA, { recursive: true, force: true });
  }
});

test("refuses registering $HOME and broad/system roots while allowing subdirectories of tmpdir", async () => {
  const subDir = await makeTempDir("lens-artifact-allowed-sub-");
  const registry = createArtifactServerRegistry();
  try {
    for (const badRoot of [os.homedir(), "/", "/etc", "/var", "/tmp", os.tmpdir()]) {
      if (fs.existsSync(badRoot)) {
        assert.throws(
          () => registry.registerRoot("project", badRoot),
          /Refusing to register/i,
          `registerRoot should refuse ${badRoot}`,
        );
      }
    }
    const ok = registry.registerRoot("project", subDir);
    assert.equal(ok.root, fs.realpathSync(subDir));
  } finally {
    await registry.stopAll();
    await fsp.rm(subDir, { recursive: true, force: true });
  }
});

test("unregisterRoot revokes capability token and stopAll closes all active servers", async () => {
  const rootA = await makeTempDir("lens-artifact-unreg-");
  const pngFile = path.join(rootA, "ok.png");
  await fsp.writeFile(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const registry = createArtifactServerRegistry();
  try {
    registry.registerRoot("project", rootA);
    registry.registerRoot("lens", rootA);
    await registry.start("project");
    await registry.start("lens");

    const urlBefore = registry.urlForPath("project", pngFile, rootA);
    assert.equal((await fetch(urlBefore)).status, 200);

    const removed = registry.unregisterRoot("project", rootA);
    assert.equal(removed, true);
    assert.equal((await fetch(urlBefore)).status, 403);

    await registry.stopAll();
    await assert.rejects(() => fetch(urlBefore));
  } finally {
    await registry.stopAll();
    await fsp.rm(rootA, { recursive: true, force: true });
  }
});

test("tells when a local server is added to the list or leaves it, and not when nothing changed", () => {
  let told = 0;
  const registry = createArtifactServerRegistry({ onLocalhostChange: () => { told += 1; } });
  registry.registerLocalhost({ port: 5173, owner: "Robin", purpose: "preview" });
  assert.equal(told, 1);
  registry.unregisterLocalhost(5173);
  registry.unregisterLocalhost(5173);
  assert.equal(told, 2);
});

test("sends the asked part of a video, and nothing but that one file", async () => {
  const folder = await makeTempDir("lens-artifact-video-");
  const film = path.join(folder, "film.mp4");
  const beside = path.join(folder, "beside.mp4");
  await fsp.writeFile(film, "0123456789");
  await fsp.writeFile(beside, "private");
  const registry = createArtifactServerRegistry();
  try {
    registry.registerRoot("project", film);
    await registry.start("project");
    const url = registry.urlForPath("project", film, film);
    const ask = async (range) => {
      const response = await fetch(url, { headers: { range } });
      return [response.status, response.headers.get("content-range"), await response.text()];
    };
    assert.deepEqual(await ask("bytes=2-4"), [206, "bytes 2-4/10", "234"]);
    assert.deepEqual(await ask("bytes=7-"), [206, "bytes 7-9/10", "789"]);
    assert.deepEqual(await ask("bytes=-2"), [206, "bytes 8-9/10", "89"]);
    assert.deepEqual(await ask("bytes=10-"), [416, "bytes */10", ""]);
    assert.throws(() => registry.urlForPath("project", beside, film));
    assert.equal((await fetch(url.replace("film.mp4", "beside.mp4"))).status, 403);
  } finally {
    await registry.stopAll();
    await fsp.rm(folder, { recursive: true, force: true });
  }
});
