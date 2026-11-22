// Guard (C37, Projects view): the Action Board gets projects only through the
// bundled-extension host door (`useProjectsListReader` for the Projects view,
// bound to its runtime's `projects.list`; the legacy `listProjects` for the
// surface's existing one-shot read) and follows them only through the
// bridged `projects_changed` event (`LENS_PROJECTS_REFRESH_EVENT`, C35). It
// imports no Projects feature or extension code, and Projects imports no
// Action Board code: between the two, the project integration port is the
// only bridge, and it runs from the Action Board to Projects.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const BOARD = "src/ui/extensions/action-board";
const PROJECTS_ROOTS = [
  "src/ui/extensions/projects-dashboard",
  "src/ui/extensions/project-wiki",
  "src/ui/features/projects",
];

function* walk(path: string): Generator<string> {
  for (const entry of readdirSync(path)) {
    const full = join(path, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx)$/.test(entry)) yield full;
  }
}

function isTest(file: string) {
  return /[._](test|spec)\.tsx?$/.test(file) || /\/(tests|__tests__)\//.test(file);
}

function sourceFiles(root: string): string[] {
  return [...walk(join(ROOT, root))]
    .map((file) => relative(ROOT, file).split("\\").join("/"))
    .filter((file) => !isTest(file))
    .sort();
}

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

function importSpecifiers(source: string): string[] {
  const pattern = /\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s*["']([^"']+)["']/gm;
  return [...source.matchAll(pattern)].map((match) => match[1] ?? match[2] ?? match[3]);
}

describe("Action Board projects seam", () => {
  it("imports no Projects feature or extension code, store, transport or runtime implementation", () => {
    const forbidden = [
      /^@\/ui\/features\//,
      /projects-dashboard/,
      /project-wiki/,
      /^@\/stores\//,
      /^@\/runtime\/(implementations|transports)\//,
      /^@\/lib\/ipc/,
      /^@\/plugin\//,
    ];
    const offenders = sourceFiles(BOARD).flatMap((file) =>
      importSpecifiers(read(file))
        .filter((specifier) => forbidden.some((pattern) => pattern.test(specifier)))
        .map((specifier) => `${file} -> ${specifier}`),
    );
    expect(offenders).toEqual([]);
  });

  it("lists projects only through the host door, which is the runtime projects binding", () => {
    // The Projects view reads through the instance-bound reader; the surface's
    // existing one-shot read (list colours, assistant) keeps the legacy door.
    const readers = sourceFiles(BOARD).filter((file) => /\buseProjectsListReader\b/.test(read(file)));
    expect(readers).toEqual([`${BOARD}/actionBoardProjectsSource.ts`]);
    const callers = sourceFiles(BOARD).filter((file) => /\blistProjects\b/.test(read(file)));
    expect(callers).toEqual([`${BOARD}/ActionBoardSurface.tsx`]);
    for (const [file, name] of [
      [readers[0], "useProjectsListReader"],
      [callers[0], "listProjects"],
    ] as const) {
      expect(read(file), file).toMatch(
        new RegExp(String.raw`import\s*\{[^}]*\b${name}\b[^}]*\}\s*from\s*["']@\/ui\/extensions\/host["']`),
      );
    }
    const direct = sourceFiles(BOARD).filter((file) =>
      /\bprojects\s*\.\s*list\s*\(|projects\.list_projects|getLensRuntime\s*\(|useLensRuntime(Optional)?\s*\(\s*\)\s*\??\.\s*projects/.test(
        read(file),
      ),
    );
    expect(direct).toEqual([]);

    // The door re-exports the runtime bindings, not Projects UI code.
    const host = read("src/ui/extensions/host.ts");
    for (const name of ["listProjects", "useProjectsListReader"]) {
      const block = [...host.matchAll(/export\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)].find((match) =>
        new RegExp(String.raw`\b${name}\b`).test(match[1]),
      );
      // (A regex, not a string: this file sits under the extension import scan.)
      expect(block?.[2], name).toMatch(/^@\/stores\/extensions\/extensionRuntime$/);
    }
    const runtime = read("src/stores/extensions/extensionRuntime.ts");
    // The legacy door is unchanged: it resolves the installed runtime per call.
    expect(runtime).toMatch(
      /export const listProjects[^=]*=\s*\(\.\.\.args\)\s*=>\s*getLensRuntime\(\)\.projects\.list\(/,
    );
    // The reader is bound to the runtime the hook resolved; it never re-resolves.
    const reader = runtime.slice(runtime.indexOf("export function useProjectsListReader"));
    expect(reader).toMatch(/useLensRuntimeOptional\(\)/);
    expect(reader.slice(0, reader.indexOf("\n}\n"))).not.toMatch(/getLensRuntime/);
  });

  it("follows project changes only through the bridged projects_changed event", () => {
    const listeners = sourceFiles(BOARD).filter((file) => /\bLENS_PROJECTS_REFRESH_EVENT\b/.test(read(file)));
    expect(listeners).toEqual([`${BOARD}/actionBoardProjectsSource.ts`]);
    expect(read(listeners[0])).toMatch(
      /import\s*\{\s*LENS_PROJECTS_REFRESH_EVENT\s*\}\s*from\s*["']@\/lib\/protocol["']/,
    );
    expect(read("src/stores/session/sessions/runtime/useGlobalAguiBridge.ts")).toMatch(
      /"projects\.changed":\s*LENS_PROJECTS_REFRESH_EVENT/,
    );
  });

  it("is not reached the other way: Projects code imports no Action Board code", () => {
    const offenders = PROJECTS_ROOTS.flatMap((root) =>
      sourceFiles(root).flatMap((file) =>
        importSpecifiers(read(file))
          .filter((specifier) => /action-board/.test(specifier))
          .map((specifier) => `${file} -> ${specifier}`),
      ),
    );
    expect(offenders).toEqual([]);
  });
});
