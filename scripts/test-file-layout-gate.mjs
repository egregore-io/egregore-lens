import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const roots = ["src", "src-tauri/src", "src-tauri/src-python", "plugins"];
const sourceExtensions = new Set([
  ".cjs",
  ".js",
  ".jsx",
  ".mjs",
  ".py",
  ".rs",
  ".ts",
  ".tsx",
]);

function isDedicatedTestFile(file) {
  const normalized = file.split(path.sep);
  const name = path.basename(file);
  return (
    normalized.includes("tests") ||
    normalized.includes("__tests__") ||
    /(^test_.*\.py$)|([._](test|spec)\.[^.]+$)/.test(name)
  );
}

async function* filesUnder(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "target" ||
      entry.name.startsWith(".")
    ) {
      continue;
    }
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) yield* filesUnder(file);
    else if (sourceExtensions.has(path.extname(entry.name))) yield file;
  }
}

const violations = [];
for (const root of roots) {
  for await (const file of filesUnder(root)) {
    if (isDedicatedTestFile(file)) continue;
    const source = await readFile(file, "utf8");
    const extension = path.extname(file);
    if (
      extension === ".py" &&
      /^\s*(?:async\s+)?def\s+test_/m.test(source)
    ) {
      violations.push(`${file}: Python test function in a production module`);
    }
    if (extension === ".rs" && /#\s*\[cfg\s*\(test\)\s*\]/.test(source)) {
      violations.push(`${file}: inline Rust test module in a production module`);
    }
    if (
      [".cjs", ".js", ".jsx", ".mjs", ".ts", ".tsx"].includes(extension) &&
      (/from\s+["'](?:vitest|jest|@testing-library\/)/.test(source) ||
        /@vitest-environment/.test(source) ||
        /^\s*(?:describe|it|test)\s*\(/m.test(source))
    ) {
      violations.push(`${file}: JavaScript test body in a production module`);
    }
  }
}

if (violations.length > 0) {
  process.stderr.write(`${violations.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write("PASS test file layout gate\n");
