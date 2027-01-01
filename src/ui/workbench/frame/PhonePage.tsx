import { createContext, useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PhoneArt } from "@/ui/design/DecoDrawing";
import { PhoneMain } from "@/ui/design/patterns/phone";
import { PhoneTitle } from "./phonePlaces";
import { useSurfaceHeader } from "./surfaceHeader";

const EDGE = { phoneEdge: true } as const;
/** What stands in here is scrolled by a page that runs under the head. */
export const UnderPhoneHead = createContext(false);
/** Over the end of such a page, where its round key stands. */
export const PhoneMainSeat = createContext<HTMLElement | null>(null);

/** The round key of a part that does not scroll its page itself. */
export function PhonePageMain({ children }: { children: ReactNode }) {
  const seat = useContext(PhoneMainSeat);
  return seat && createPortal(<PhoneMain>{children}</PhoneMain>, seat);
}

/** The name a part of a page gives to the pill while it shows, as a document inside a project does. */
export function usePhonePageName(title: string | null) {
  const phoneEdge = useContext(UnderPhoneHead);
  useSurfaceHeader(useMemo(() => title === null ? null : { phoneEdge, identity: { title } }, [title, phoneEdge]));
}

/** A page of the phone: a large title that scrolls away under the head, what it shows, and one round key over its end. */
export function PhonePage({ art, main, bare = false, children, ...title }: Omit<ComponentProps<typeof PhoneTitle>, "art"> & {
  /** The name of a drawing in Deco's set. */
  art?: string;
  main?: ReactNode;
  /** What it shows reaches both edges and keeps its own distance. */
  bare?: boolean;
  children: ReactNode;
}) {
  useSurfaceHeader(EDGE);
  return (
    <div className="lens-phone-view">
      <div className="lens-phone-view-scroll" data-phone-scroll="" data-main={main ? "" : undefined}>
        <PhoneTitle {...title} art={art && <PhoneArt name={art} />} />
        <div className={bare ? undefined : "lens-phone-page"}>{children}</div>
      </div>
      {main && <PhoneMain>{main}</PhoneMain>}
    </div>
  );
}
