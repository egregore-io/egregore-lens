import { useState, type RefCallback } from "react";
import { sheetComes, sheetLeaves } from "./movement";

/** For a sheet that lies over a page at its right edge: it slides in, and out again when it is closed. */
export function useSideSheet(): RefCallback<HTMLElement> {
  const [sheet] = useState(() => {
    let shown: HTMLElement | null = null;
    return (element: HTMLElement | null) => {
      if (element) sheetComes(element);
      else if (shown) sheetLeaves(shown);
      shown = element;
    };
  });
  return sheet;
}
