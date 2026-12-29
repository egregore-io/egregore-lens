/** A bar on a sheet: where it lies, how large it is, and whether it is bright or only an outline. */
export type Bar = readonly [x: number, y: number, width: number, height: number, look?: "bright" | "outline"];
export type Sheet = Readonly<{ chapter: string; x: number; y: number; width: number; depth: number; height: number; bars: readonly Bar[]; rings?: boolean }>;
/** What stands behind the chapters of a guide. Every chapter has at least one sheet; the thread to its name begins at the first. */
export type Figure = Readonly<{ sheets: readonly Sheet[] }>;

const row = <T,>(values: readonly T[], bar: (value: T, at: number) => Bar | readonly Bar[]): Bar[] =>
  values.flatMap((value, at) => { const made = bar(value, at); return (Array.isArray(made[0]) ? made : [made]) as Bar[]; });

const CODE_INDENT = [0, 18, 36, 36, 18, 0, 0, 18, 36, 54, 36, 18, 0, 0, 18, 18, 0];
const CODE_WIDTH = [220, 330, 260, 410, 190, 60, 280, 350, 240, 300, 170, 120, 40, 310, 270, 200, 90];

/** The window of Lens, taken apart. Every chapter has the sheet it is about; the order is the one they lie in. */
const WINDOW: Figure = { sheets: [
  { chapter: "computers", x: -420, y: -290, width: 840, depth: 580, height: -210, bars: [], rings: true },
  { chapter: "themes", x: -400, y: -270, width: 800, depth: 540, height: -80, bars: [[0, 0, 800, 1, "outline"], [14, 8, 9, 9], [30, 8, 9, 9], [330, 9, 140, 7]] },
  { chapter: "start", x: -385, y: -255, width: 150, depth: 510, height: 30, bars: [[14, 16, 60, 9, "bright"],
    ...row([70, 52, 80, 60, 74, 48, 66, 58, 72], (width, at) => [[14, 54 + at * 36, 18, 18], [42, 59 + at * 36, width, 7, at === 1 ? "bright" : undefined]]), [14, 470, 122, 6]] },
  { chapter: "chats", x: -220, y: -255, width: 370, depth: 510, height: 80, bars: [[196, 26, 150, 34], ...row([250, 292, 230, 120], (width, at) => [24, 84 + at * 15, width, 6]),
    [156, 168, 190, 34], ...row([280, 250, 300, 262, 210, 140], (width, at) => [24, 226 + at * 15, width, 6]), [24, 336, 322, 74, "outline"],
    ...row([120, 180, 90], (width, at) => [38, 350 + at * 16, width, 6]), [24, 446, 322, 42, "outline"], [306, 454, 28, 26, "bright"]] },
  { chapter: "projects", x: 165, y: -255, width: 220, depth: 510, height: 50, bars: [[16, 18, 90, 10, "bright"],
    ...row([120, 90, 140, 100, 70], (width, at) => [[16, 52 + at * 88, 188, 74, "outline"], [28, 66 + at * 88, width, 7, at === 0 ? "bright" : undefined],
      [28, 86 + at * 88, [80, 110, 60, 90, 100][at], 6], [28, 102 + at * 88, 40, 6]])] },
  { chapter: "trouble", x: 60, y: 60, width: 230, depth: 130, height: 210, bars: [[18, 20, 130, 9, "bright"], [18, 44, 180, 6], [18, 60, 150, 6], [18, 92, 76, 22, "bright"], [104, 92, 64, 22, "outline"]] },
  { chapter: "developers", x: -420, y: -290, width: 840, depth: 580, height: -330, bars: row(CODE_WIDTH, (width, at) => [
    [26 + CODE_INDENT[at], 24 + at * 32, width, 7, at === 3 || at === 8 ? "bright" : undefined], [470 + [0, 18, 36, 18, 0][at % 5], 24 + at * 32, [190, 120, 250, 160, 80][at % 5], 7]]) },
] };

export const FIGURES: Readonly<Record<string, Figure>> = { lens: WINDOW };
