import { useRef, type ReactNode } from "react";
import { StackMotion } from "@/ui/design/motion/StackMotion";

/** Cards of what waits for the person. When one opens the other closes, and both are one movement. */
export function NeedCards({ keys, open, children }: { keys: readonly string[]; open: string | null; children: ReactNode }) {
  const list = useRef<HTMLUListElement>(null);
  return <>
    <ul ref={list} className="needs-you-cards">{children}</ul>
    <StackMotion within={list} stamp={[...keys, "", open ?? ""].join("\n")} grows />
  </>;
}
