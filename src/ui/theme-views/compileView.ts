import * as react from "react";
import { createContext, createElement, useContext, type ComponentType, type ReactNode } from "react";
import * as runtime from "react/jsx-runtime";
import { fileOf } from "./themeFiles";

type Import = { name: string; from: string };
type Spot = { type: string; value?: string; data?: { estree?: { body: Statement[] } }; children?: Spot[] };
type Statement = { type: string; source?: { value?: unknown } | null; specifiers?: { type: string; local: { name: string }; imported?: { name?: string } }[]; [part: string]: unknown };

/** A component that a view can use by name. What it takes is its own matter. */
export type ViewPart = (props: never) => ReactNode;
export type View = ComponentType<Record<string, unknown> & { components?: Readonly<Record<string, ViewPart>> }>;
/** The components of Lens that a view can use by name, also inside its own parts. */
export const ViewComponents = createContext<Readonly<Record<string, ViewPart>>>({});

/** Reads another MDX file of the same theme. */
export type ReadPart = (path: string) => Promise<string>;

const named = (name: string) => ({ type: "Identifier", name });
/** `import { useState } from "react"` becomes `const { useState } = arguments[0].react`: the React that Lens itself runs on. */
function fromReact({ specifiers = [] }: Statement): Statement[] {
  const source = { type: "MemberExpression", computed: false, optional: false, object: { type: "MemberExpression", computed: true, optional: false, object: named("arguments"), property: { type: "Literal", value: 0, raw: "0" } }, property: named("react") };
  const whole = specifiers.filter((one) => one.type !== "ImportSpecifier");
  const single = specifiers.filter((one) => one.type === "ImportSpecifier");
  const properties = single.map(({ local, imported }) => ({ type: "Property", kind: "init", method: false, computed: false, shorthand: imported?.name === local.name, key: named(imported?.name ?? local.name), value: named(local.name) }));
  const declarations = [...whole.map(({ local }) => named(local.name)), ...(single.length ? [{ type: "ObjectPattern", properties }] : [])]
    .map((id) => ({ type: "VariableDeclarator", id, init: source }));
  return declarations.length ? [{ type: "VariableDeclaration", kind: "const", declarations }] : [];
}

/** Takes the imports out of the file. What they name is handed over as a component. */
function takeImports(found: Import[]) {
  return () => (tree: Spot) => {
    for (const node of tree.children ?? []) {
      const program = node.type === "mdxjsEsm" ? node.data?.estree : undefined;
      if (!program) continue;
      program.body = program.body.flatMap((statement) => {
        const from = statement.source?.value;
        if (from === undefined) return [statement];
        if (from === "react" && statement.type === "ImportDeclaration") return fromReact(statement);
        const [only, more] = statement.specifiers ?? [];
        if (statement.type !== "ImportDeclaration" || typeof from !== "string" || !/^\.\.?\/.*\.mdx$/.test(from) || more || only?.type !== "ImportDefaultSpecifier")
          throw new Error(`A theme can import React and parts of its own, like: import Boat from "./boat.mdx". Not: ${String(from)}`);
        found.push({ name: only.local.name, from });
        return [];
      });
    }
  };
}

/**
 * One MDX file and the parts it imports, as a component. The compiler is loaded when the first theme needs it.
 * `stillWanted` throws when the theme was changed meanwhile, so that nothing of the old one runs.
 */
export async function compileView(file: string, read: ReadPart, stillWanted: () => void, on: readonly string[] = []): Promise<View> {
  if (on.includes(file)) throw new Error(`${[...on, file].join(" → ")} goes round in a circle.`);
  const { compile, run } = await import("@mdx-js/mdx");
  const imports: Import[] = [];
  const code = await compile({ value: await read(file), path: file }, { outputFormat: "function-body", providerImportSource: "lens", remarkPlugins: [takeImports(imports)] });
  // The views find the React of Lens beside what the compiler asks for (see fromReact).
  const given = { ...runtime, react, baseUrl: "theme:/", useMDXComponents: () => useContext(ViewComponents) as never };
  stillWanted();
  const { default: Drawn } = await run(code, given);
  const parts = Object.fromEntries(await Promise.all(imports.map(async ({ name, from }) =>
    [name, await compileView(fileOf(file, from), read, stillWanted, [...on, file])] as const)));
  if (!imports.length) return Drawn as View;
  return (props) => createElement(Drawn as View, { ...props, components: { ...props.components, ...parts as unknown as Record<string, ViewPart> } });
}
