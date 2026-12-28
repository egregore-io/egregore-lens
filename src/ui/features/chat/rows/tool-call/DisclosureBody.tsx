import type { ReactNode } from "react";
import { Unfolds } from "@/ui/design/motion/Unfolds";

/** What a row of the chat opens to. */
export function DisclosureBody({ children, open }: { children: ReactNode; open: boolean }) {
  return <Unfolds className="lens-tool-disclosure" open={open}>{children}</Unfolds>;
}
