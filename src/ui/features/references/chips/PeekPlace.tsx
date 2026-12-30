import type { HTMLAttributes, ReactNode } from "react";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";
import type { Place } from "@/ui/theme-views/themeViews";
import { PeekBase, PeekBody, PeekFrame, PeekHead, PeekShell } from "./PeekShell";

/** `Label` says what it is, `Facts` how it stands, `Tools` are its keys. `Body` and `Foot` are the middle that scrolls and what stays below it. */
const PARTS = namedParts("Mark", "Label", "Title", "Facts", "Tools", "Body", "Foot");
const COMPONENTS = { ...PARTS, PeekHead, PeekBody, PeekFoot: PeekBase };
export type PeekOffer = typeof COMPONENTS;
export type PeekParts = Record<"Mark" | "Label" | "Title" | "Facts" | "Tools", ReactNode>;

type Props = Omit<HTMLAttributes<HTMLDivElement>, "children" | "title"> & {
  place: Extract<Place, "peek.agent" | "peek.channel" | "peek.decision" | "peek.file">;
  title: string;
  parts: PeekParts;
  /** What a drawn peek says in words when it has nothing else to show. */
  nothing?: string | false | null;
  head: ReactNode; foot?: ReactNode; children?: ReactNode;
};

/** A peek that the theme may draw. Without a view it is the shell that every peek has. */
export function PeekPlace({ place, title, parts, nothing, head, foot, children, ...frame }: Props) {
  return <ThemeView place={place} given={{ title }} components={COMPONENTS} parts={{ ...parts, Body: nothing ? <>{children}<div className="lens-peek-note">{nothing}</div></> : children, Foot: foot }}
    frame={(view) => <PeekFrame {...frame}>{view}</PeekFrame>}>
    <PeekShell {...frame} head={head} foot={foot}>{children}</PeekShell>
  </ThemeView>;
}
