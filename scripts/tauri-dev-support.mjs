import fs from "node:fs";
import path from "node:path";

export function resolvePactreeRustPath(
  root,
  env = process.env,
  exists = fs.existsSync,
) {
  const explicit = env.PACTREE_RUST_PATH || env.LENS_PACTREE_RUST_PATH;
  if (explicit) {
    return validatePactreePath(explicit, exists);
  }

  const candidates = [];
  let current = path.resolve(root);
  while (true) {
    const parent = path.dirname(current);
    candidates.push(path.join(parent, "pactree"));
    if (parent === current) break;
    current = parent;
  }

  for (const candidate of candidates) {
    if (exists(path.join(candidate, "Cargo.toml"))) {
      return path.resolve(candidate);
    }
  }

  throw new Error(
    [
      "Could not find the Rust pactree checkout needed by Tauri.",
      "Set PACTREE_RUST_PATH to the local pactree repository path.",
      `Searched from ${path.resolve(root)} upward for sibling pactree directories.`,
    ].join(" "),
  );
}

export function cargoConfigArgsForPactree(
  root,
  env = process.env,
  exists = fs.existsSync,
) {
  const pactreePath = resolvePactreeRustPath(root, env, exists);
  return [
    "--config",
    `patch.crates-io.pactree.path=${JSON.stringify(pactreePath)}`,
  ];
}

export function lensPythonPathEnv(root, env = process.env) {
  return {
    PYTHONPATH: [
      path.join(path.resolve(root), "src-tauri", "src-python"),
      env.PYTHONPATH || "",
    ]
      .filter(Boolean)
      .join(path.delimiter),
  };
}

function validatePactreePath(candidate, exists) {
  const resolved = path.resolve(candidate);
  if (!exists(path.join(resolved, "Cargo.toml"))) {
    throw new Error(
      `PACTREE_RUST_PATH does not point to a Rust crate: ${resolved}`,
    );
  }
  return resolved;
}
