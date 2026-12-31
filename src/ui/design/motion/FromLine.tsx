import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Unfolds } from "./Unfolds";

/** A notice in the middle of a page. It opens from a line while the text below makes room, and closes into one.
 * What it says while it goes is what it said last. */
export function FromLine({ children }: { children: ReactNode }) {
  const said = useRef(children);
  useLayoutEffect(() => { if (children) said.current = children; });
  return <Unfolds line open={Boolean(children)}>{children || said.current}</Unfolds>;
}
