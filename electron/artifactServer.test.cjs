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
