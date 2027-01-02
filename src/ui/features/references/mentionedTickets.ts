import { useEffect, useRef } from "react";
import type { ChatStreamRow } from "@/lib/types";
import { useLensRuntimeOptional } from "@/runtime";
import { useSurfaceVisible } from "@/ui/workbench/layout/surfaceVisibility";
import { ticketReader } from "@/ui/workbench/protocol/ticketReader";

const MESSAGES = 300;
const TICKETS = 50;
const TICKET = /\bT-[1-9]\d*\b/g;

/** The tickets named in the last messages of a chat, the one named last first, each once. */
export function mentionedTickets(rows: readonly ChatStreamRow[]): string[] {
  const refs = new Set<string>();
  for (let at = rows.length - 1, left = MESSAGES; at >= 0 && left > 0 && refs.size < TICKETS; at -= 1) {
    const row = rows[at]!;
    if (row.kind !== "message") continue;
    left -= 1;
    for (const ref of (row.content.match(TICKET) ?? []).reverse()) {
      if (refs.size < TICKETS) refs.add(ref);
    }
  }
  return [...refs];
}

/** A chat in front of somebody has its tickets read ahead, once nothing else is to be done. One behind another tab has not. */
export function useTicketsReadAhead(rows: readonly ChatStreamRow[]): void {
  const runtime = useLensRuntimeOptional();
  const visible = useSurfaceVisible();
  const latest = useRef(rows);
  latest.current = rows;
  const end = rows.at(-1);
  // An answer that is being written names its tickets one by one.
  const named = end?.kind === "message" ? end.content.match(TICKET) : null;
  const last = end && `${end.id} ${named?.length ?? 0} ${named?.at(-1) ?? ""}`;
  useEffect(() => {
    if (!visible || !last || !runtime || typeof requestIdleCallback !== "function") return;
    let stop: (() => void) | undefined;
    const idle = requestIdleCallback(() => {
      const refs = mentionedTickets(latest.current);
      if (refs.length) stop = ticketReader()?.(refs, runtime);
    });
    return () => {
      cancelIdleCallback(idle);
      stop?.();
    };
  }, [last, runtime, visible]);
}
