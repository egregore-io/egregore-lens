import { useState, type ComponentProps, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Input } from "@/ui/design/primitives/controls";
import { Picture } from "./Picture";
import "./viewParts.css";

/** So many can be looked through without a search. */
const MANY = 8;

/**
 * The first entries, and a key for the rest. All of them stand in a list that scrolls by itself, so the page around it
 * keeps its place; with `find`, the words of an entry, one can look for something in it.
 */
function Few<Entry>({ of, shown = 3, find, className, children }: {
  of: readonly Entry[]; shown?: number; find?(entry: Entry): string; /** Of the element that holds the entries. */ className?: string; children(entry: Entry): ReactNode;
}) {
  const [all, setAll] = useState(false), [looked, setLooked] = useState("");
  const more = of.length > shown, whole = all && more, word = looked.trim().toLocaleLowerCase();
  const entries = !whole ? of.slice(0, shown) : word && find ? of.filter((entry) => find(entry).toLocaleLowerCase().includes(word)) : of;
  return <div className="lens-view-few" data-all={whole ? "" : undefined}>
    {whole && find && (of.length > MANY || looked.length > 0) && <Input bare type="search" className="lens-view-find" aria-label={`Find among ${of.length}`} placeholder={`Find among ${of.length}`}
      value={looked} onChange={(event) => setLooked(event.target.value)} />}
    <div className={cn("lens-view-few-entries", className)}>{entries.map(children)}</div>
    {whole && !entries.length && <p className="lens-view-none" role="status">Nothing fits “{looked.trim()}”.</p>}
    {more && <button type="button" className="lens-view-more" aria-expanded={all} onClick={() => { setAll(!all); setLooked(""); }}>{all ? "Show fewer" : `Show all ${of.length}`}</button>}
  </div>;
}

/** What every view can use, as `import { Row } from "lens"`. */
export const VIEW_PARTS = {
  Title: ({ children }: { children?: ReactNode }) => <h2 className="lens-view-title">{children}</h2>,
  Text: ({ children }: { children?: ReactNode }) => <p className="lens-view-text">{children}</p>,
  /** A line one can press, with the mouse or the keyboard. */
  Row: ({ onPress, children, className, ...rest }: ComponentPropsWithoutRef<"button"> & { onPress?: () => void }) =>
    <button type="button" {...rest} className={cn("lens-view-row", className)} onClick={onPress}>{children}</button>,
  Button: ({ onPress, children, className, ...rest }: ComponentPropsWithoutRef<"button"> & { onPress?: () => void }) =>
    <button type="button" {...rest} className={cn("lens-view-button", className)} onClick={onPress}>{children}</button>,
  /** Where a ticket stands. */
  Stage: ({ of }: { of: { stage: { name: string; kind: string } } }) => <span className="lens-view-stage" data-kind={of.stage.kind}>{of.stage.name}</span>,
  /** Side by side: `columns` as in CSS, or as many as fit. */
  Grid: ({ columns = "repeat(auto-fit, minmax(16rem, 1fr))", gap = "1rem", children }: { columns?: string; gap?: string; children?: ReactNode }) =>
    <div className="lens-view-grid" style={{ gridTemplateColumns: columns, gap }}>{children}</div>,
  /** Below each other. */
  Stack: ({ gap = "0.5rem", children }: { gap?: string; children?: ReactNode }) => <div className="lens-view-stack" style={{ gap }}>{children}</div>,
  Few,
  /** A picture of the theme, or nothing when it has none. */
  Picture: (props: ComponentProps<typeof Picture>) => <Picture {...props} />,
};
