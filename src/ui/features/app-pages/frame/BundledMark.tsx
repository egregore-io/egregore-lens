const MARKS: Readonly<Record<string, string>> = {
  "lens.projects": "M32 2 58 17 32 32 6 17Z M32 11 21 17 32 23 43 17Z M6 23 32 38 58 23V32L32 47 6 32Z M6 38 32 53 58 38V47L32 62 6 47Z",
  "lens.action-board": "M6 17 32 2 53 14 45 19 32 11.5 14 22V42L32 52.5 50 42V32L58 24V47L32 62 6 47Z M18 31 25 27 32 34 52 14 59 18 32 45Z",
};

export const hasBundledMark = (id: string) => id in MARKS;

/** The marks of Projects and of the Action Board, which come with Lens without a manifest of their own. */
export function BundledMark({ id }: { id: string }) {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 64 64" fill="currentColor">
      <path fillRule="evenodd" d={MARKS[id]} />
    </svg>
  );
}
