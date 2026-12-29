// Everything that waits for the person, across projects, as the button shows
// it: agents that have stopped first, then the longest waiting on top.
import { useMemo } from "react";
import type { ProjectDecisionsScope } from "@/ports";
import type { WaitingAgentRequest } from "@/ports/attention";
import { projectActionables } from "@/ui/extensions/host";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import { decidedOnBoard, systemRequester, toMs } from "../needsYouRequest";
import { buildProjectsHomeNeeds, buildRequestNeeds, useNeedReceipts, type ProjectsHomeNeed } from "../ProjectsHomeNeedsModel";
import { useNeedsYouQueue, type NeedsYouNotice } from "../useNeedsYouQueue";
import { useProjectOpenDecisions, type ProjectOpenDecisions } from "../useProjectOpenDecisions";

/** One line of the list. `row` is still missing while the decision itself is being read. */
export type Waiting = Readonly<{
  key: string;
  who: string | null;
  seed: string;
  title: string;
  why: string;
  since: number;
  /** The entry of the list it stands for, as a notice names it. */
  item?: string;
  row?: ProjectsHomeNeed;
  request?: WaitingAgentRequest;
}>;

const EVERYWHERE: ProjectDecisionsScope = Object.freeze({ kind: "all" as const });

function openDecisions({ view }: ProjectOpenDecisions) {
  return view.state === "current" || view.state === "stale" ? view.decisions : [];
}

function lineOf(row: ProjectsHomeNeed, name?: string): Waiting {
  const item = row.body.kind === "request" ? row.body.item : undefined;
  const system = item && systemRequester(item);
  const said = system ? "System" : name || row.askedBy;
  // An id is never shown.
  const who = said && !isOpaqueAgentId(said) ? said : null;
  return {
    // lens-id-allow: non-display identicon seed
    key: row.key, who, seed: who ?? row.project.id, title: row.title,
    why: row.body.kind === "decision" ? row.body.decision.context : row.why, since: row.since, row, item: item?.id,
  };
}

export function useWaitingForPerson(requests: readonly WaitingAgentRequest[], onNotify?: (notice: NeedsYouNotice) => void) {
  const queue = useNeedsYouQueue(onNotify);
  const asked = useMemo(() => queue.items.filter(decidedOnBoard), [queue.items]);
  // The board is read only while a decision waits.
  const decisions = useProjectOpenDecisions(asked.length ? EVERYWHERE : null, true, false);
  const receipts = useNeedReceipts();
  const waiting = useMemo(() => {
    const known = new Map(openDecisions(decisions).map((decision) => [decision.ref, decision]));
    const now = Date.now();
    const lines = asked.map((item): Waiting => {
      const decision = known.get(item.decision!.ref);
      const id = decision?.projectId ?? item.project_id ?? "";
      const [row] = decision ? buildProjectsHomeNeeds({
        project: { id, name: item.project_name ?? "" }, tickets: [], decisions,
        items: projectActionables({ projectId: id, now, tickets: [], decisions: [decision], discussions: [] }),
      }) : [];
      if (row) return { ...lineOf(row, item.agent_name), item: item.id };
      return {
        // lens-id-allow: non-display identicon seed
        key: `${id}/decision:${item.decision!.id}`, who: isOpaqueAgentId(item.agent_name) ? null : item.agent_name || null, seed: item.agent_name || id,
        title: item.reason, why: item.decision!.context, since: toMs(item.created_at), item: item.id,
      };
    });
    for (const row of buildRequestNeeds(queue, [])) lines.push(lineOf(row));
    lines.sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
    const stopped = [...requests].sort((a, b) => a.openedAtMs - b.openedAtMs).map((request): Waiting => ({
      key: request.key, who: request.agent.name, seed: request.agent.seed ?? request.agent.name,
      title: request.control.presentation?.details?.command ?? request.title, why: "", since: request.openedAtMs, request,
    }));
    return [...stopped, ...lines];
  }, [asked, decisions, queue, requests]);
  /** What stands open now, by every name a chat may have been opened with. */
  const openKeys = useMemo(() => new Set(queue.items.flatMap((item) => [item.id, ...(item.decision ? [item.decision.id] : [])])), [queue.items]);
  const answered = useMemo(() => new Set(receipts.map(({ row }) => row.key)), [receipts]);
  return {
    /** What was answered a moment ago is no longer counted. */
    waiting: useMemo(() => waiting.filter(({ key }) => !answered.has(key)), [answered, waiting]),
    receipts, decisions, openKeys, ready: queue.state === "ready",
  };
}

/** The line a card is shown for, also after it was answered. */
export function lineFor(key: string, { waiting, receipts }: Pick<ReturnType<typeof useWaitingForPerson>, "waiting" | "receipts">): Waiting | null {
  const receipt = receipts.find(({ row }) => row.key === key);
  return waiting.find((line) => line.key === key) ?? (receipt ? lineOf(receipt.row) : null);
}
