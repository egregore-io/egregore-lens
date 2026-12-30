/** A name in the folder of a theme, seen from another file there: `./boat` in `views/board.tsx` is `views/boat`. */
export function fileOf(from: string, wanted: string): string {
  const at = from.split("/").slice(0, -1);
  if (/^[/\\]|^[a-z]:|\\/i.test(wanted)) throw new Error(`${wanted} lies outside of the theme.`);
  for (const step of wanted.split("/")) {
    if (step === "..") { if (!at.length) throw new Error(`${wanted} lies outside of the theme.`); at.pop(); }
    else if (step && step !== ".") at.push(step);
  }
  return at.join("/");
}

/** Thrown inside a load that nobody waits for any more. */
export class Outdated extends Error {}
