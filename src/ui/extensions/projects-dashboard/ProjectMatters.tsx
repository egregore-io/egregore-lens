import { useState } from "react";
import type { AgentHealthAlert, WaitingAgentRequest } from "@/ports/attention";
import { Button } from "@/ui/design/primitives";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { TaskDiscussionSummaries, useHeldControlPressGuard } from "@/ui/extensions/host";
import { AgentRequestCard, AgentsWithoutInputCard, NeedsYouCard, type NeedReceipt } from "./NeedsYouCard";
import { healthMatters } from "./projectsHomeCounts";
import type { ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";

const PAGE = 12;

type Matters = {
  rows: readonly ProjectsHomeNeed[];
  requests: readonly WaitingAgentRequest[];
  alerts?: readonly AgentHealthAlert[];
};
/** Agents that take no messages are one matter, however many they are. */
export const countMatters = ({ rows, requests, alerts = [] }: Matters) => rows.length + requests.length + healthMatters(alerts, "deco");

/**
 * What needs the person, a card for each, longest waiting first; agents that
 * cannot go on come before the rest. A receipt keeps its card where it was.
 * The first one is open, the others are lines, so that all of them are seen.
 * Opening one closes no other: somebody may be writing in it.
 */
export function ProjectMatters({ rows, receipts = [], requests, alerts = [], inProject = false, nameOf, side, now, few = false }: Matters & {
  receipts?: readonly NeedReceipt[];
  /** On a project's own page its name is not said again. */
  inProject?: boolean;
  nameOf(id: string): string;
  /** Opens one of them at the side. */
  side(key: string): void;
  now: number;
  /** Three at first, then all of them. */
  few?: boolean;
}) {
  const [shown, setShown] = useState(few ? 3 : PAGE);
  const phone = usePhoneLayout();
  const [turned, setTurned] = useState<Readonly<Record<string, boolean>>>({});
  const receiptOf = new Map(receipts.map(receipt => [receipt.row.key, receipt]));
  const here = new Map(rows.map(row => [row.key, row]));
  for (const { row } of receipts) if (!here.has(row.key)) here.set(row.key, row);
  const needs = [...here.values()].sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
  const pressGuard = useHeldControlPressGuard();
  const asked = [...requests].sort((a, b) => a.openedAtMs - b.openedAtMs);
  const [first] = [...asked.map(({ key }) => key), ...needs.map(({ key }) => key), "health"];
  const fold = (key: string) => {
    const open = turned[key] ?? key === first;
    // The one that was open as the first stays open when another comes before it.
    // On the phone the line for own words stands at the foot of the page, so one of them is open at a time.
    return { open, toggle: () => setTurned(now => phone ? { [first]: false, [key]: !open } : ({ [first]: true, ...now, [key]: !open })) };
  };
  const all = [
    ...asked.map(request => <AgentRequestCard key={request.key} {...{ request, inProject, now, pressGuard }} {...fold(request.key)} />),
    ...needs.map(row => <NeedsYouCard key={row.key} {...{ row, inProject, nameOf, now }} {...fold(row.key)} receipt={receiptOf.get(row.key)} side={() => side(row.key)} />),
    ...(alerts.length ? [<AgentsWithoutInputCard key="health" {...{ alerts, now }} {...fold("health")} />] : []),
  ];
  return <NeedDiscussions rows={needs}><div className="needs-you-cards">
    {all.slice(0, shown)}
    {all.length > shown && <Button variant="ghost" size="sm" className="project-matters-more" onClick={() => setShown(few ? Infinity : shown + PAGE)}>
      {few ? `Show all ${all.length}` : `Show ${Math.min(PAGE, all.length - shown)} more`}
    </Button>}
  </div></NeedDiscussions>;
}

/** The discussions of what stands in the list, read once for all of it. */
export function NeedDiscussions({ rows, children }: { rows: readonly ProjectsHomeNeed[]; children: React.ReactNode }) {
  const tasks = rows.flatMap(({ body }) => "ticket" in body ? [body.ticket] : []);
  const decisions = rows.flatMap(({ body }) => body.kind === "decision" ? [body.decision] : []);
  return <TaskDiscussionSummaries tasks={tasks} decisions={decisions}>{children}</TaskDiscussionSummaries>;
}
