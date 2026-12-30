const { sin, cos, PI, exp, abs, pow, min, max } = Math;
const TAU = PI * 2;
const soft = (x: number) => { const k = max(0, min(1, x)); return k * k * (3 - 2 * k); };

export type Point = readonly [x: number, y: number, z: number];
/** A sculpture: a surface of `lines` lines with `parts` parts each, and how it turns with the time. */
type Form = Readonly<{
  lines: number; parts: number; size: number; up?: number;
  /** The surface itself never changes, it only turns. */
  stiff?: boolean;
  pose: (t: number) => Point;
  /** One line of the surface, `u` from 0 to 1 across it. */
  line: (u: number, t: number, parts: number) => Point[];
  /** Loose lines that hang on it. */
  loose?: (t: number) => Point[][];
}>;

const steps = (parts: number, at: (v: number) => Point) => Array.from({ length: parts + 1 }, (_, k) => at(k / parts));

export const FORMS = {
  nautilus: {
    lines: 150, parts: 30, size: .86, stiff: true,
    pose: t => [.42 * sin(t * .23) - .35, .16 * sin(t * .17) + .1, -.5 + .07 * sin(t * .2)],
    line(u, _t, parts) {
      const a = .9 + Math.log(1 + u * 7) / Math.log(8) * 2.55 * TAU, r = 1.02 * exp(.176 * (a - .9 - 2.55 * TAU)), k = .52 * r;
      return steps(parts, v => {
        const c = cos(v * TAU) * (1 + .03 * sin(a * 9));
        return [(r + k * c) * cos(a) + .16, (r + k * c) * sin(a) + .1, k * 1.06 * sin(v * TAU)];
      });
    },
  },
  jellyfish: {
    lines: 88, parts: 22, size: .93,
    pose: t => [t * .16, .28 + .08 * sin(t * .3), .16 + .06 * sin(t * .24)],
    line(u, t, parts) {
      const a = u * TAU, breath = .055 * sin(t * 1.1), hem = a * 8 + t * .5;
      return steps(parts, v => {
        const q = v * 1.02, h = q < .8 ? q / .8 * 1.62 : 1.62 + (q - .8) * 2.2;
        const r = .8 * sin(h) * (v > .6 ? 1 + breath * (v - .6) * 4 : 1) * (1 + .075 * pow(v, 5) * sin(hem));
        return [r * cos(a), -.62 * cos(h) - .28 - .05 * pow(v, 6) * cos(hem), r * sin(a)];
      });
    },
    loose: t => Array.from({ length: 40 }, (_, i) => {
      const a = i / 40 * TAU, arm = i % 4 === 0, long = arm ? 1.02 : .72 + .3 * abs(sin(i * 2.4)), from = arm ? .3 : .73;
      return steps(20, s => {
        const r = from * (1 - .42 * s), w = .13 * s * sin(t * .85 - s * 4.4 + a * 2) + (arm ? .05 * sin(s * 17 - t + i) : 0);
        return [r * cos(a) + w, -.2 + long * s * 1.18, r * sin(a) + .1 * s * cos(t * .7 - s * 3.6 + a)];
      });
    }),
  },
  manta: {
    lines: 50, parts: 56, size: .82, up: .05,
    pose: t => [.5 + .24 * sin(t * .19), -.98 + .12 * sin(t * .25), -.2 + .08 * sin(t * .31)],
    line: (u, t, parts) => steps(parts, v => {
      const s = v * 2 - 1, q = abs(s), front = .5 * (1 - pow(q, 1.5)) - .12 * q + .1 * exp(-pow((q - .17) * 13, 2));
      const back = -.55 * pow(1 - q, 1.7) - .18 * q * (1 - q) - .12;
      return [s * 1.36, -(.17 * pow(1 - q, 1.5) * sin(PI * min(1, u * 1.02))) - .42 * pow(q, 1.7) * sin(t * .75 - q * 1.25) - .04, -(front + (back - front) * u)];
    }),
    loose: t => [-.02, 0, .02].map(d => steps(25, s => [d * (1 - s) + .12 * s * sin(t * .6 - s * 3), .05 * s * sin(t * .5), .62 + s * .72])),
  },
  wave: {
    lines: 96, parts: 46, size: .84, up: .05,
    pose: t => [.62 + .12 * sin(t * .2), .3 + .05 * sin(t * .27), 0],
    line(u, t, parts) {
      const curl = soft(1.18 - u * 1.02 + .09 * sin(t * .45)), whole = 1 + 3.7 * curl;
      let x = -1.25, y = .62;
      return steps(parts, s => {
        const h = whole * pow(soft((s - .2) / .8), 1.12) - .16 * sin(s * 6 + t * .7 + u * 3) * (1 - s), d = .072 * (46 / parts) * (1 - .52 * curl * s);
        const point: Point = [x, y + .03 * sin(t * .8 + u * 7), (u - .5) * 2.7];
        x += d * cos(h);
        y -= d * sin(h) * (.72 + .3 * curl);
        return point;
      });
    },
  },
  urchin: {
    lines: 110, parts: 26, size: 1, stiff: true,
    pose: t => [t * .13, .66 + .12 * sin(t * .21), .12 * sin(t * .17)],
    line(u, _t, parts) {
      const a = u * TAU, five = .1 * pow(abs(cos(a * 2.5)), 5) + .022 * cos(a * 30);
      return steps(parts, v => {
        const h = .06 + v * 2.72, r = 1 + five * sin(h);
        return [r * sin(h) * cos(a), -.66 * r * cos(h), r * sin(h) * sin(a)];
      });
    },
  },
  scallop: {
    lines: 120, parts: 24, size: 1.1,
    pose: t => [.52 * sin(t * .2), -.2 + .13 * sin(t * .26), .05 * sin(t * .3)],
    line(u, t, parts) {
      const a = (u - .5) * 2.5, w = cos(u * TAU * 13);
      return steps(parts, v => {
        const r = .1 + 1.5 * pow(v, .86) * (1 - .1 * pow(abs(a) / 1.25, 3));
        return [r * sin(a), .72 - r * cos(a) * (1 + .022 * w * v), .44 * sin(PI * pow(v, .7) * .94) * cos(a * .95) + .05 * w * v + .03 * sin(t * .6 + v * 3)];
      });
    },
  },
} satisfies Record<string, Form>;
export type FormName = keyof typeof FORMS;
export const formOf = (name: FormName): Form => FORMS[name];

/** Lines of one length, ready for the graphics card: x, y, z of each point, line after line. */
export type Sheet = Readonly<{ lines: number; parts: number; points: Float32Array }>;
const sheetOf = (all: readonly (readonly Point[])[]): Sheet => ({ lines: all.length, parts: all[0].length - 1, points: new Float32Array(all.flat(2)) });

/** Small pictures get fewer lines, or they would run into each other. Large ones get smoother ones. */
export function sheetsOf(name: FormName, t: number, height: number): Sheet[] {
  const form = formOf(name), share = height < 70 ? .3 : height < 130 ? .45 : height < 230 ? .72 : 1;
  const lines = Math.round(form.lines * share), parts = form.parts * (height > 400 ? 2 : 1);
  const body = sheetOf(Array.from({ length: lines + 1 }, (_, u) => form.line(u / lines, t, parts)));
  return form.loose ? [body, sheetOf(form.loose(t))] : [body];
}

/** The turn as nine numbers, column by column: first about the height, then the width, then the depth. */
export function turnOf(name: FormName, t: number, more: Point): number[] {
  const [yaw, pitch, roll] = formOf(name).pose(t).map((angle, i) => angle + more[i]);
  const cy = cos(yaw), sy = sin(yaw), cp = cos(pitch), sp = sin(pitch), cr = cos(roll), sr = sin(roll);
  return [cy * cr - sy * sp * sr, cy * sr + sy * sp * cr, -sy * cp, -cp * sr, cp * cr, sp, sy * cr + cy * sp * sr, sy * sr - cy * sp * cr, cy * cp];
}
