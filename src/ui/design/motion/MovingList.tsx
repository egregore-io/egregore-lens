import { useRef, type HTMLAttributes, type ReactNode } from "react";
import { StackMotion } from "./StackMotion";

type Props = HTMLAttributes<HTMLElement> & {
  as: "ol" | "ul";
  /** What is in it, in its order. Without anything there is no list. */
  keys: readonly string[];
  /** At which end something new comes (StackMotion). */
  news?: "first" | "last" | "any";
  /** Where one goes that leaves: into the word that counts it from now on. */
  into?: (piece: HTMLElement) => Element | null | undefined;
  children: ReactNode;
};

/** A list whose entries make room for a new one and close the gap of one that goes. */
export function MovingList({ as: List, keys, news, into, children, ...rest }: Props) {
  const within = useRef<HTMLElement>(null);
  return <>
    {keys.length ? <List {...rest} ref={within as never}>{children}</List> : null}
    <StackMotion within={within} stamp={keys.join("\n")} news={news} into={into} pushes />
  </>;
}
