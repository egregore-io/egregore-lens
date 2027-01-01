import plain from "./look.json";

/** How a documentation looks. It is worn inside the Knowledge Base only and never follows the theme Lens wears, because the same pages also stand alone.
 * `light` holds what differs from `dark`. */
export type DocumentationLook = Readonly<{ dark: Readonly<Record<string, string>>; light: Readonly<Record<string, string>> }>;

/** A documentation that wants a look of its own is named here; the others share the plain one. */
const LOOKS: Readonly<Record<string, DocumentationLook>> = { plain };
export const lookOf = (documentation?: string): string => documentation && documentation in LOOKS ? documentation : "plain";

const said = (values: Readonly<Record<string, string>>) => Object.entries(values).map(([name, value]) => `--lens-${name}:${value};`).join("");
/** The style sheet of one look, for whatever carries `data-documentation-look` with its name. */
export function lookSheet(name: string): string {
  const { dark, light } = LOOKS[name], worn = `[data-documentation-look="${name}"]`;
  return `${worn}{${said(dark)}color-scheme:dark}:root[data-theme="light"] ${worn}{${said(light)}color-scheme:light}`;
}
