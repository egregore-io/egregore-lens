import type { ButtonHTMLAttributes, ReactNode } from "react";
import "./listEntry.css";

/** One line of a list to choose from: what it is, a quiet second line, and what waits there. */
export function ListEntry({ mark, title, note, badge, current, ...button }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> & {
  mark: ReactNode; title: string; note?: ReactNode; badge?: ReactNode; current: boolean;
}) {
  return <button type="button" className="lens-list-entry" aria-current={current ? "page" : undefined} {...button}>
    <span className="lens-list-entry-mark">{mark}</span>
    <span className="lens-list-entry-words"><b>{title}</b>{note && <small>{note}</small>}</span>
    {badge}
  </button>;
}
