import type { ReactNode, Ref } from "react";
import { PageBar, PageList, type PageListProps } from "./PageList";

/**
 * A page and its list. The list stands beside it on the same plate, or `elsewhere`: then the page gets
 * all the room, and a bar that opens the list only while that place does not show it.
 */
export function PageFrame({ list, here, elsewhere, fills, page, children }: {
  list: PageListProps;
  /** Which page it is, for that bar. */
  here: string;
  elsewhere?: "shown" | "hidden";
  /** The page takes all the room and scrolls by itself. */
  fills?: boolean;
  page?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  return (
    <div className="lens-page-frame">
      {elsewhere ? null : <aside className="lens-page-side"><PageList {...list} /></aside>}
      <div className="lens-set-page lens-page-main" data-fills={fills || undefined} ref={page}>
        {elsewhere === "shown" ? null : <PageBar {...list} here={here} shown={elsewhere === "hidden"} />}
        {children}
      </div>
    </div>
  );
}
