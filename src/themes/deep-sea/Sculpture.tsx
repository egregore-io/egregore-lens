import { useEffect, useRef } from "react";
import type { FormName, Point } from "./forms";
import { hang, type Moves } from "./hang";

/** A sculpture alone in the water, without a ground: the water is that of the window. `at` is the moment one sees it in. */
export function Sculpture({ form, at = 15, zoom = 1, x = .5, y = 0, turn = STRAIGHT, moves = "always", className }: {
  form: FormName; at?: number; zoom?: number; x?: number; y?: number; turn?: Point; moves?: Moves; className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [a, b, c] = turn;
  useEffect(() => hang(canvas.current!, { form, at, zoom, x, y, turn: [a, b, c] }, moves), [form, at, zoom, x, y, a, b, c, moves]);
  return <canvas ref={canvas} className={className} aria-hidden="true" />;
}
const STRAIGHT: Point = [0, 0, 0];
