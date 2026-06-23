// Type declarations for tauri-dev-support.mjs so tsc (bundler resolution,
// strict mode) can check src/testing/tauriDevSupport.test.ts. The runtime is
// plain ESM JS; this file only mirrors the exported signatures.

type EnvRecord = Record<string, string | undefined>;
type ExistsFn = (candidate: string) => boolean;

/** Resolve the sibling Rust `pactree` checkout Tauri builds against. */
export function resolvePactreeRustPath(
  root: string,
  env?: EnvRecord,
  exists?: ExistsFn,
): string;

/** Build the `--config patch.crates-io.pactree.path=...` Cargo args. */
export function cargoConfigArgsForPactree(
  root: string,
  env?: EnvRecord,
  exists?: ExistsFn,
): string[];

/** Prefix PYTHONPATH with the current worktree's lens python source. */
export function lensPythonPathEnv(
  root: string,
  env?: EnvRecord,
): { PYTHONPATH: string };
