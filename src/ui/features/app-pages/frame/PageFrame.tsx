import { createContext, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PhoneMainSeat, UnderPhoneHead } from "@/ui/workbench/frame/PhonePage";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { PhoneSections } from "@/ui/design/patterns/phone";
import { PageBar, PageList, type PageListProps } from "./PageList";

/** On the phone: the pages of a short list, in one line under the title of each. */
export const PhonePageParts = createContext<ReactNode>(null);
const PHONE_EDGE = { phoneEdge: true } as const;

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
  const phone = usePhoneLayout();
  const [seat, setSeat] = useState<HTMLElement | null>(null);
  useSurfaceHeader(phone ? PHONE_EDGE : null);
  const frame = useRef<HTMLDivElement>(null);
  // The plate around it has rounder corners. It is told, because a :has() on it is asked again for every
  // element that is added anywhere in the window.
  useLayoutEffect(() => {
    const own = frame.current;
    const plate = own?.closest(".lens-tiled-main");
    plate?.setAttribute("data-page-frame", "");
    return () => {
      if (![...(plate?.querySelectorAll(".lens-page-frame") ?? [])].some((one) => one !== own)) plate?.removeAttribute("data-page-frame");
    };
  }, [phone]);
  // The phone has the list as a page of its own, or as the parts under the title.
  const items = list.groups.flatMap((group) => group.items);
  if (phone) return (
    <UnderPhoneHead.Provider value><PhonePageParts.Provider value={!list.search && items.length > 1 && (
      <PhoneSections label={list.title} choices={items} value={items.find((item) => item.current)?.id} onChange={(id) => items.find((item) => item.id === id)?.onOpen?.()} />
    )}>
      <PhoneMainSeat.Provider value={seat}><div className="lens-phone-view">
      <div className="lens-set-page lens-page-main" data-fills={fills || undefined} data-phone-scroll={fills ? undefined : ""} ref={page}>{children}</div>
      <span ref={setSeat} />
      </div></PhoneMainSeat.Provider>
    </PhonePageParts.Provider></UnderPhoneHead.Provider>
  );
  return (
    <div className="lens-page-frame" ref={frame}>
      {elsewhere ? null : <aside className="lens-page-side"><PageList {...list} /></aside>}
      <div className="lens-set-page lens-page-main" data-fills={fills || undefined} ref={page}>
        {elsewhere === "shown" ? null : <PageBar {...list} here={here} shown={elsewhere === "hidden"} />}
        {children}
      </div>
    </div>
  );
}
