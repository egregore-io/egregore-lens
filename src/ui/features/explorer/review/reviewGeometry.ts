import type { CSSProperties } from "react";
import type { ReviewAnchor } from "./reviewTypes";

export type Point = [number, number];
const unit = (n: number) => Math.max(0, Math.min(1, n));

export function pointInPage(x: number, y: number, page: DOMRect): Point {
  return [
    unit((x - page.left) / page.width),
    unit((y - page.top) / page.height),
  ];
}

export function dragAnchor(
  page: number,
  first: Point,
  last: Point,
): ReviewAnchor {
  const [left, right] = [unit(first[0]), unit(last[0])].sort((a, b) => a - b);
  const [top, bottom] = [unit(first[1]), unit(last[1])].sort((a, b) => a - b);
  return { page, x: left, y: top, width: right - left, height: bottom - top };
}

export function closestTarget(
  targets: ReviewAnchor[],
  [x, y]: Point,
  textOnly: boolean,
) {
  let found: ReviewAnchor | undefined;
  for (const t of targets) {
    if (textOnly && !t.quote) continue;
    if (x < t.x || y < t.y || x > t.x + t.width || y > t.y + t.height) continue;
    if (
      !found ||
      t.width * t.height < found.width * found.height ||
      (t.quote && t.width * t.height === found.width * found.height)
    )
      found = t;
  }
  return found;
}

export function anchorStyle(anchor: ReviewAnchor): CSSProperties {
  return {
    left: anchor.x * 100 + "%",
    top: anchor.y * 100 + "%",
    width: anchor.width * 100 + "%",
    height: anchor.height * 100 + "%",
  };
}

type Run = { str: string; transform: number[]; width: number; height: number };
type Font = {
  ascent?: number;
  descent?: number;
  vertical?: boolean;
  fontFamily?: string;
};
type View = { width: number; height: number; transform: number[] };
export function pdfTextTarget(
  page: number,
  index: number,
  run: Run,
  font: Font,
  view: View,
) {
  const [a, b, c, d, e, f] = run.transform;
  const [va, vb, vc, vd, ve, vf] = view.transform;
  const magnitude = Math.hypot(a, b) || 1;
  const advance: Point = font.vertical
    ? [0, -run.height]
    : [(run.width * a) / magnitude, (run.width * b) / magnitude];
  const lower = font.descent ?? -0.2,
    upper = font.ascent ?? 0.8;
  const corners = [0, 1].flatMap((edge) =>
    [lower, upper].map((ascent) => {
      const x = e + advance[0] * edge + c * ascent,
        y = f + advance[1] * edge + d * ascent;
      return [
        (va * x + vc * y + ve) / view.width,
        (vb * x + vd * y + vf) / view.height,
      ];
    }),
  );
  const xs = corners.map((p) => p[0]),
    ys = corners.map((p) => p[1]);
  const box = dragAnchor(
    page,
    [Math.min(...xs), Math.min(...ys)],
    [Math.max(...xs), Math.max(...ys)],
  );
  const dx = va * advance[0] + vc * advance[1],
    dy = vb * advance[0] + vd * advance[1];
  return {
    ...box,
    key: `pdf:${page}:${index}`,
    quote: run.str,
    fontFamily: font.fontFamily,
    angle: (Math.atan2(dy, dx) * 180) / Math.PI,
    fontSize: Math.hypot(va * c + vc * d, vb * c + vd * d),
    lineWidth: Math.hypot(dx, dy),
  };
}

export function noteAnchor(
  target: ReviewAnchor,
  quote = target.quote,
): ReviewAnchor {
  const { page, x, y, width, height, key } = target;
  return { page, x, y, width, height, key, quote: quote?.slice(0, 8000) };
}
