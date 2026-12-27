import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, MouseEvent, ReactNode, Ref } from "react";
import "./PaneList.css";

/**
 * One row of a pane's list: an icon, a name, quiet notes, marks, and at the end
 * one control seen under the pointer. The row is as wide as the list; only what
 * is in it moves in with the depth.
 */
export function ListRow({ icon, name, notes, marks, end, depth = 0, current = false, shown = current, group = false, rowRef, button, ...shell }: {
  icon: ReactNode;
  name: string;
  notes?: ReactNode;
  marks?: ReactNode;
  end?: ReactNode;
  depth?: number;
  /** The one that is open now. */
  current?: boolean;
  /** Also raised. A second row of the same thing is only brighter. */
  shown?: boolean;
  /** Opens and shuts rows below it. */
  group?: boolean;
  rowRef?: Ref<HTMLButtonElement>;
  button: ButtonHTMLAttributes<HTMLButtonElement> & { [data: `data-${string}`]: string | undefined };
} & HTMLAttributes<HTMLDivElement> & { ref?: never }) {
  return (
    <div
      {...shell}
      className={group ? "list-row list-row--group" : "list-row"}
      data-current={current ? shown ? "raised" : "bright" : undefined}
      style={{ "--depth": depth } as CSSProperties}
    >
      <button ref={rowRef} type="button" aria-current={current ? "true" : undefined} {...button} className="list-row-main" data-list-row="">
        {icon}
        <span className="list-row-name">{name}</span>
        {notes}
        {marks}
      </button>
      {end}
    </div>
  );
}

export function RowEnd({ label, title = label, always, children, ...button }: {
  label: string;
  title?: string;
  /** Also in sight on the current row at rest. */
  always?: boolean;
  children: ReactNode;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className="list-row-end" data-always={always ? "" : undefined} aria-label={label} title={title} {...button}>
      {children}
    </button>
  );
}

/** Opens the context menu of the row this button stands in, below the button. */
export function openRowMenu(event: MouseEvent<HTMLButtonElement>) {
  const box = event.currentTarget.getBoundingClientRect();
  event.currentTarget.dispatchEvent(new window.MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, clientX: box.left, clientY: box.bottom,
  }));
}
