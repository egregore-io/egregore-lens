import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  STAMP_FILENAME,
  checkLensVideo,
  parseArgs,
  readSyncStamp,
  shouldSyncRelativePath,
  syncLensVideo,
} from "./sync-lens-video.mjs";

const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "sync-lens-video.mjs");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  }
}

function createValidUpstream(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  writeFiles(dir, {
    "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
    "README.md": "# Video\n",
    "package.json": '{"name":"standalone-only"}\n',
    "assets/logo.svg": "<svg/>\n",
    "lens_video/backend.py": "VALUE = 1\n",
    "skills/lens-video/SKILL.md": "# Skill\n",
    "tests/test_video_storage.py": "def test_ok(): pass\n",
    "ui/VideoEditor.tsx": "export const editor = 1;\n",
    "ui/activation.test.tsx": "// standalone harness only\n",
    "ui/vite-env.d.ts": "// standalone ambient types only\n",
  });
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

test("syncs plugin payload from a git ref, stamps commit, removes stale managed files, and detects drift", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-video-sync-test-"));
  const upstream = path.join(tmp, "lens-video");
  const dest = path.join(tmp, "plugins", "lens.video");

  try {
    const firstCommit = createValidUpstream(upstream);

    // Dirty working tree in upstream must never leak into the synced copy.
    fs.writeFileSync(path.join(upstream, "ui", "VideoEditor.tsx"), "export const editor = 999;\n");

    // Pre-populate dest as an existing lens.video copy with a stale managed file.
    writeFiles(dest, {
      "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
      "ui/LegacyRemoved.tsx": "old\n",
    });

    const synced = syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: dest });
    assert.equal(synced.commit, firstCommit);
    assert.equal(synced.removed, 1);

    assert.equal(
      fs.readFileSync(path.join(dest, "ui", "VideoEditor.tsx"), "utf8"),
      "export const editor = 1;\n",
    );
    assert.equal(fs.existsSync(path.join(dest, "ui", "LegacyRemoved.tsx")), false);
    assert.equal(fs.existsSync(path.join(dest, "package.json")), false);
    assert.equal(fs.existsSync(path.join(dest, "ui", "activation.test.tsx")), false);
    assert.equal(fs.existsSync(path.join(dest, "ui", "vite-env.d.ts")), false);

    const stamp = readSyncStamp(dest);
    assert.deepEqual(stamp, {
      repo: "lens-video",
      commit: firstCommit,
      tree: git(upstream, ["rev-parse", `${firstCommit}^{tree}`]),
    });

    assert.equal(checkLensVideo({ sourceRepo: upstream, destDir: dest }).ok, true);

    fs.writeFileSync(path.join(dest, "lens_video", "backend.py"), "VALUE = 2\n");
    const drifted = checkLensVideo({ sourceRepo: upstream, destDir: dest });
    assert.equal(drifted.ok, false);
    assert.ok(drifted.issues.some((line) => line.includes("lens_video/backend.py")));

    assert.equal(shouldSyncRelativePath("ui/VideoEditor.tsx"), true);
    assert.equal(shouldSyncRelativePath("ui/activation.test.tsx"), false);
    assert.equal(shouldSyncRelativePath("sdk/lens-plugin-sdk/index.ts"), false);
    assert.equal(STAMP_FILENAME, "UPSTREAM_SYNC.json");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rejects malformed CLI flags without touching sentinel files in cwd or destination", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-video-sync-args-"));
  const upstream = path.join(tmp, "lens-video");
  const cwdSentinel = path.join(tmp, "sentinel.txt");
  const dest = path.join(tmp, "dest");
  const destSentinel = path.join(dest, "keep.txt");

  try {
    createValidUpstream(upstream);
    fs.writeFileSync(cwdSentinel, "do-not-delete\n", "utf8");
    writeFiles(dest, { "keep.txt": "still-here\n" });

    assert.throws(() => parseArgs(["--dest"], tmp), /Missing value for --dest/);
    assert.throws(() => parseArgs(["--from"], tmp), /Missing value for --from/);
    assert.throws(() => parseArgs(["--ref"], tmp), /Missing value for --ref/);
    assert.throws(() => parseArgs(["--dest", "--check"], tmp), /Missing value for --dest/);

    for (const argv of [
      ["--from", upstream, "--dest"],
      ["--from", "--dest", dest],
      ["--from", upstream, "--dest", dest, "--ref"],
    ]) {
      const res = spawnSync(process.execPath, [SCRIPT_PATH, ...argv], {
        cwd: tmp,
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0);
    }

    assert.equal(fs.readFileSync(cwdSentinel, "utf8"), "do-not-delete\n");
    assert.equal(fs.readFileSync(destSentinel, "utf8"), "still-here\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rejects wrong source repository and leaves existing destination sentinel untouched", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-video-sync-wrong-src-"));
  const wrongRepo = path.join(tmp, "not-video");
  const dest = path.join(tmp, "plugins", "lens.video");
  fs.mkdirSync(wrongRepo, { recursive: true });

  try {
    git(wrongRepo, ["init", "-b", "main"]);
    writeFiles(wrongRepo, {
      "lens-plugin.json": '{"id":"lens.other","version":"0.1.0"}\n',
      "README.md": "# Other\n",
    });
    git(wrongRepo, ["add", "."]);
    git(wrongRepo, ["commit", "-m", "other plugin"]);

    writeFiles(dest, {
      "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
      "ui/sentinel.ts": "export const intact = true;\n",
    });

    assert.throws(
      () => syncLensVideo({ sourceRepo: wrongRepo, ref: "main", destDir: dest }),
      /expected "lens\.video"/,
    );
    assert.equal(
      fs.readFileSync(path.join(dest, "ui", "sentinel.ts"), "utf8"),
      "export const intact = true;\n",
    );
    assert.equal(fs.existsSync(path.join(dest, STAMP_FILENAME)), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("refuses non-plugin or git-root destination and leaves unrelated sentinel files untouched", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-video-sync-bad-dest-"));
  const upstream = path.join(tmp, "lens-video");
  const unrelatedDest = path.join(tmp, "unrelated");
  const otherPluginDest = path.join(tmp, "other-plugin");
  const gitRootDest = path.join(tmp, "repo-root");

  try {
    createValidUpstream(upstream);

    writeFiles(unrelatedDest, { "important.txt": "keep-me\n" });
    assert.throws(
      () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: unrelatedDest }),
      /without lens\.video lens-plugin\.json/,
    );
    assert.equal(fs.readFileSync(path.join(unrelatedDest, "important.txt"), "utf8"), "keep-me\n");

    writeFiles(otherPluginDest, {
      "lens-plugin.json": '{"id":"lens.slides","version":"0.1.0"}\n',
      "keep.ts": "export const slides = 1;\n",
    });
    assert.throws(
      () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: otherPluginDest }),
      /expected "lens\.video"/,
    );
    assert.equal(fs.readFileSync(path.join(otherPluginDest, "keep.ts"), "utf8"), "export const slides = 1;\n");

    fs.mkdirSync(gitRootDest, { recursive: true });
    git(gitRootDest, ["init", "-b", "main"]);
    writeFiles(gitRootDest, {
      "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
      "root-sentinel.txt": "safe\n",
    });
    assert.throws(
      () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: gitRootDest }),
      /Git repository root/,
    );
    assert.equal(fs.readFileSync(path.join(gitRootDest, "root-sentinel.txt"), "utf8"), "safe\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("refuses unmanaged files, directories, and nested git worktrees inside a valid lens.video destination with zero partial writes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-video-sync-unmanaged-"));
  const upstream = path.join(tmp, "lens-video");

  try {
    createValidUpstream(upstream);

    const cases = [
      {
        name: "unmanaged-dir",
        extra: { "notes/plan.md": "keep-notes\n" },
        sentinel: "notes/plan.md",
        sentinelBody: "keep-notes\n",
        pattern: /unmanaged directory/,
      },
      {
        name: "unmanaged-file",
        extra: { "package.json": '{"private":true}\n' },
        sentinel: "package.json",
        sentinelBody: '{"private":true}\n',
        pattern: /unmanaged file/,
      },
      {
        name: "nested-git",
        extra: { "ui/sub/.git/HEAD": "ref: refs/heads/main\n" },
        sentinel: "ui/sub/.git/HEAD",
        sentinelBody: "ref: refs/heads/main\n",
        pattern: /nested Git metadata/,
      },
    ];

    for (const c of cases) {
      const dest = path.join(tmp, c.name);
      writeFiles(dest, {
        "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
        "ui/VideoEditor.tsx": "export const editor = 0;\n",
        ...c.extra,
      });

      assert.throws(
        () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: dest }),
        c.pattern,
      );
      // Zero partial writes and sentinel untouched.
      assert.equal(
        fs.readFileSync(path.join(dest, "ui", "VideoEditor.tsx"), "utf8"),
        "export const editor = 0;\n",
      );
      assert.equal(
        fs.readFileSync(path.join(dest, ...c.sentinel.split("/")), "utf8"),
        c.sentinelBody,
      );
      assert.equal(fs.existsSync(path.join(dest, "lens_video", "backend.py")), false);
      assert.equal(fs.existsSync(path.join(dest, STAMP_FILENAME)), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("refuses symlinks including linked ui/, output file, manifest, stamp, and dangling links with zero partial writes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lens-video-sync-symlinks-"));
  const upstream = path.join(tmp, "lens-video");
  const outsideDir = path.join(tmp, "outside");
  const outsideFile = path.join(outsideDir, "secret.txt");
  const outsideManifest = path.join(outsideDir, "manifest.json");

  try {
    createValidUpstream(upstream);
    writeFiles(outsideDir, {
      "secret.txt": "outside-sentinel\n",
      "manifest.json": '{"id":"lens.video","version":"0.1.0"}\n',
      "VideoEditor.tsx": "export const outside = true;\n",
    });

    // 1. Linked ui/ directory pointing outside.
    const linkedUiDest = path.join(tmp, "linked-ui");
    writeFiles(linkedUiDest, {
      "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
      "README.md": "old-readme\n",
    });
    fs.symlinkSync(outsideDir, path.join(linkedUiDest, "ui"));
    assert.throws(
      () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: linkedUiDest }),
      /Refusing symlink/,
    );
    assert.equal(fs.readFileSync(path.join(linkedUiDest, "README.md"), "utf8"), "old-readme\n");
    assert.equal(fs.readFileSync(path.join(outsideDir, "VideoEditor.tsx"), "utf8"), "export const outside = true;\n");
    assert.equal(fs.existsSync(path.join(linkedUiDest, STAMP_FILENAME)), false);

    // 2. Linked individual output file.
    const linkedFileDest = path.join(tmp, "linked-file");
    writeFiles(linkedFileDest, {
      "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
      "README.md": "old-readme\n",
    });
    fs.mkdirSync(path.join(linkedFileDest, "ui"), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(linkedFileDest, "ui", "VideoEditor.tsx"));
    assert.throws(
      () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: linkedFileDest }),
      /Refusing symlink/,
    );
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside-sentinel\n");
    assert.equal(fs.readFileSync(path.join(linkedFileDest, "README.md"), "utf8"), "old-readme\n");

    // 3. Linked manifest.
    const linkedManifestDest = path.join(tmp, "linked-manifest");
    fs.mkdirSync(linkedManifestDest, { recursive: true });
    fs.symlinkSync(outsideManifest, path.join(linkedManifestDest, "lens-plugin.json"));
    assert.throws(
      () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: linkedManifestDest }),
      /Refusing symlink/,
    );
    assert.equal(fs.existsSync(path.join(linkedManifestDest, "README.md")), false);

    // 4. Linked UPSTREAM_SYNC.json stamp.
    const linkedStampDest = path.join(tmp, "linked-stamp");
    writeFiles(linkedStampDest, {
      "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
      "README.md": "old-readme\n",
    });
    fs.symlinkSync(outsideFile, path.join(linkedStampDest, STAMP_FILENAME));
    assert.throws(
      () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: linkedStampDest }),
      /Refusing symlink/,
    );
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside-sentinel\n");
    assert.equal(fs.readFileSync(path.join(linkedStampDest, "README.md"), "utf8"), "old-readme\n");

    // 5. Dangling symlink at a target path.
    const danglingDest = path.join(tmp, "dangling-link");
    writeFiles(danglingDest, {
      "lens-plugin.json": '{"id":"lens.video","version":"0.1.0"}\n',
      "README.md": "old-readme\n",
    });
    fs.mkdirSync(path.join(danglingDest, "ui"), { recursive: true });
    const danglingTarget = path.join(outsideDir, "would-be-created.tsx");
    fs.symlinkSync(danglingTarget, path.join(danglingDest, "ui", "VideoEditor.tsx"));
    assert.throws(
      () => syncLensVideo({ sourceRepo: upstream, ref: "main", destDir: danglingDest }),
      /Refusing symlink/,
    );
    assert.equal(fs.existsSync(danglingTarget), false);
    assert.equal(fs.readFileSync(path.join(danglingDest, "README.md"), "utf8"), "old-readme\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
