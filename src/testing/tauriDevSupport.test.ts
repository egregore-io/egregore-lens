import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cargoConfigArgsForPactree,
  lensPythonPathEnv,
  resolvePactreeRustPath,
} from "../../scripts/tauri-dev-support.mjs";

describe("tauri dev pactree resolution", () => {
  it("finds pactree by walking ancestor sibling directories from nested worktrees", () => {
    const root = path.resolve(
      "/workspace/egregore-lens/.claude/worktrees/lens-copilot",
    );
    const pactree = path.resolve("/workspace/pactree");
    const exists = (candidate: string) =>
      path.normalize(candidate) === path.join(pactree, "Cargo.toml");

    expect(resolvePactreeRustPath(root, {}, exists)).toBe(pactree);
  });

  it("prefers an explicit PACTREE_RUST_PATH", () => {
    const pactree = path.resolve("/custom/pactree");
    const exists = (candidate: string) =>
      path.normalize(candidate) === path.join(pactree, "Cargo.toml");

    expect(
      resolvePactreeRustPath(
        "/workspace/egregore-lens",
        {
          PACTREE_RUST_PATH: pactree,
        },
        exists,
      ),
    ).toBe(pactree);
  });

  it("builds Cargo config args for the resolved pactree checkout", () => {
    const root = path.resolve("/workspace/egregore-lens");
    const pactree = path.resolve("/workspace/pactree");
    const exists = (candidate: string) =>
      path.normalize(candidate) === path.join(pactree, "Cargo.toml");

    expect(cargoConfigArgsForPactree(root, {}, exists)).toEqual([
      "--config",
      `patch.crates-io.pactree.path=${JSON.stringify(pactree)}`,
    ]);
  });

  it("prefixes PYTHONPATH with the current worktree lens source", () => {
    const root = path.resolve("/workspace/egregore-lens");

    expect(
      lensPythonPathEnv(root, {
        PYTHONPATH: "/existing/path",
      }),
    ).toEqual({
      PYTHONPATH: `${path.join(root, "src-tauri", "src-python")}${path.delimiter}/existing/path`,
    });
  });
});
