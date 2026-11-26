import type { MouseEvent } from "react";

export function alternateLinkTarget(event: Pick<MouseEvent, "ctrlKey" | "metaKey" | "button">): boolean {
  return event.ctrlKey || event.metaKey || event.button === 1;
}

/** Activate the link inside a containing row without also activating that row. */
export function linkActivation(open: (alternate: boolean, from: HTMLElement) => void) {
  function activate(event: MouseEvent<HTMLElement>) {
    event.preventDefault();
    event.stopPropagation();
    open(alternateLinkTarget(event), event.currentTarget);
  }
  return {
    onClick: activate,
    onAuxClick(event: MouseEvent<HTMLElement>) {
      if (event.button === 1) activate(event);
    },
    onMouseDown(event: MouseEvent<HTMLElement>) {
      if (event.button === 1) event.preventDefault();
    },
  };
}
