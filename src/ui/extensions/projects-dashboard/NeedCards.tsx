import { useRef, type ReactNode } from "react";
import { StackMotion } from "@/ui/design/motion/StackMotion";

/** Cards of what waits for the person. When one opens the other closes, one that comes rises
 * into its place, and the page below goes along: each time one movement. */
export function NeedCards({ keys, open, answered = [], children }: { keys: readonly string[]; open: string | null; /** Those say what became of them, and take less room. */ answered?: readonly string[]; children: ReactNode }) {
  const list = useRef<HTMLUListElement>(null);
  return <>
    <ul ref={list} className="needs-you-cards">{children}</ul>
    <StackMotion within={list} stamp={[...keys, "", open ?? "", "", ...answered].join("\n")} grows fades comes="rises" pushes="page" />
  </>;
}
