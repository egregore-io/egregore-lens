import * as react from "react";
import * as runtime from "react/jsx-runtime";
import { lens, type View } from "./lens";
import { fileOf } from "./themeFiles";

/** Reads another file of the same theme; null when there is none of that name. */
export type ReadPart = (path: string) => Promise<string | null>;
type Exports = Record<string, unknown>;

const GIVEN: readonly (readonly [string, unknown])[] = [["lens", lens], ["react", react], ["react/jsx-runtime", runtime]];

/** The names a file can have when it is imported as `./boat`. */
const names = (file: string) => /\.[jt]sx?$/.test(file) ? [file] : [".tsx", ".ts", ".jsx", ".js"].map((end) => file + end);

/**
 * The file that a theme names for a place, with everything it imports, as a component. The compiler is loaded when the
 * first theme needs it. `stillWanted` throws when the theme was changed meanwhile, so that nothing of the old one runs.
 */
export async function compileView(file: string, read: ReadPart, stillWanted: () => void): Promise<View> {
  const { transform } = await import("sucrase");
  const done = new Map<string, Promise<Exports>>();

  async function load(wanted: string, on: readonly string[]): Promise<Exports> {
    for (const name of names(wanted)) {
      if (on.includes(name)) throw new Error(`${[...on, name].join(" → ")} goes round in a circle.`);
      const known = done.get(name);
      if (known) return known;
      const source = await read(name);
      if (source === null) continue;
      const made = done.get(name) ?? make(name, source, [...on, name]);
      done.set(name, made);
      return made;
    }
    throw new Error(`${wanted} is not there.`);
  }

  async function make(name: string, source: string, on: readonly string[]): Promise<Exports> {
    const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true, filePath: name });
    const given = new Map<string, unknown>(GIVEN);
    for (const [, from] of code.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!from || given.has(from)) continue;
      if (!from.startsWith(".")) throw new Error(`A theme can import lens, react and its own files, like "./boat". Not: ${from}`);
      given.set(from, await load(fileOf(name, from), on));
    }
    stillWanted();
    const exports: Exports = {}, module = { exports };
    new Function("require", "exports", "module", code)((from: string) => {
      if (given.has(from)) return given.get(from);
      throw new Error(`${from} cannot be loaded.`);
    }, exports, module);
    return module.exports;
  }

  const { default: Drawn } = await load(file, []);
  if (typeof Drawn !== "function") throw new Error("The file has to export one component: export default function …");
  return Drawn as View;
}
