import { useEffect, useState, useSyncExternalStore } from "react";
import {
  actionColumnOf,
  itemKind as actionItemKind,
  isOpen as isActionItemOpen,
  useActionColumnScopes,
} from "@/stores/actionColumns";
import { useBundledBoardIntegration } from "./bundledBoard";

const empty = () => undefined;
const idle = () => empty;
const priority = {
  active: 0,
  waiting: 1,
  review: 2,
  not_started: 3,
  done: 4,
  dropped: 4,
};

/** Project the shared Board cache only while the session section is visible. */
export function useAgentTickets(agentId: string | undefined) {
  const board = useBundledBoardIntegration();
  const source = agentId ? board?.actionItems : undefined;
  const rows = useSyncExternalStore(
    source?.subscribe ?? idle,
    source?.getSnapshot ?? empty,
  );
  const status = useSyncExternalStore(
    source?.subscribe ?? idle,
    () => source?.readStatus?.()?.state,
  );
  const [read, setRead] = useState<{
    source: typeof source;
    failed: boolean;
  }>();
  useEffect(() => {
    if (!source) return;
    let live = true;
    const finish = (failed: boolean) => {
      if (live) setRead({ source, failed });
    };
    void source.refresh().then(
      () => finish(false),
      () => finish(true),
    );
    return () => {
      live = false;
    };
  }, [source]);

  const assigned =
    rows?.filter(
      (item) =>
        item.assignee?.id === agentId &&
        !item.idea &&
        item.archivedAt == null &&
        item.ref,
    ) ?? [];
  useActionColumnScopes(
    assigned.map((item) => item.egregoreProjectId),
    !!source,
  );
  const tickets = assigned
    .filter(isActionItemOpen)
    .sort(
      (a, b) =>
        priority[actionItemKind(a)] - priority[actionItemKind(b)] ||
        b.updatedAt - a.updatedAt,
    )
    .map((item) => ({
      id: item.id,
      ref: item.ref!,
      title: item.title,
      stage: actionColumnOf(item)?.name,
      active: actionItemKind(item) === "active",
    }));
  const unavailable =
    !source || status === "stale" || (read?.source === source && read?.failed);
  const loading = !!source && read?.source !== source && !tickets.length;
  return { tickets, unavailable, loading };
}
