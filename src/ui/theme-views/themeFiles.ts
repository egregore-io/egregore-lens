/** A name in the folder of a theme, seen from another file there: `./boat.mdx` in `views/board.mdx` is `views/boat.mdx`. */
export function fileOf(from: string, wanted: string): string {
  const at = from.split("/").slice(0, -1);
  if (/^[/\\]|^[a-z]:|\\/i.test(wanted)) throw new Error(`${wanted} lies outside of the theme.`);
  for (const step of wanted.split("/")) {
    if (step === "..") { if (!at.length) throw new Error(`${wanted} lies outside of the theme.`); at.pop(); }
    else if (step && step !== ".") at.push(step);
  }
  const file = at.join("/");
  if (!file.endsWith(".mdx")) throw new Error(`${wanted} is not an MDX file.`);
  return file;
}

/** Thrown inside a load that nobody waits for any more. */
export class Outdated extends Error {}
