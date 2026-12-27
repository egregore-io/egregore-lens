import { useEffect, useMemo, useState } from "react";
import { lensRuntimeVisit, type LensRuntimeContract } from "@/runtime";
import { actionDisplayTitle, statusLabel, type ActionItem } from "./actionBoardModel";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "./ticketOwnerNames";
import { wordOf } from "@/lib/boardWord";
import "./board-search-results.css";

type Search = NonNullable<LensRuntimeContract["actionItems"]["searchBoardItems"]>;
type Match = Awaited<ReturnType<Search>>["matches"][number];
const LIMIT = 100;

function passageText(match: Match, query: string) {
  // Both strings are untrusted document text, never markup or regex syntax.
  const text = match.passage;
  const needle = match.highlight || query;
  const start = text.toLowerCase().indexOf(needle.toLowerCase());
  if (start < 0) return text;
  const end = start + needle.length;
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

export function BoardSearchResults({ query, scope, projectName, visible, items, search, onOpen }: {
  query: string;
  scope: string | null;
  projectName: string;
  visible: ActionItem[];
  items: ActionItem[];
  search: Search;
  onOpen(id: string): void;
}) {
  const ownerDisplay = useTicketOwnerDisplay();
  const word = wordOf(scope);
  const [everything, setEverything] = useState(false);
  const [retry, setRetry] = useState(0);
  const visit = lensRuntimeVisit();
  const request = useMemo(() => ({ query, scope, search, visit, retry }), [query, scope, search, visit, retry]);
  const [result, setResult] = useState<{ request: typeof request; matches: Match[] | null }>();
  useEffect(() => {
    let stopped = false;
    const timer = window.setTimeout(async () => {
      if (request.visit !== lensRuntimeVisit()) return;
      try {
        const { matches } = await request.search({
          query: request.query, ...(request.scope ? { projectId: request.scope } : {}), limit: LIMIT,
        });
        if (!stopped && request.visit === lensRuntimeVisit()) setResult({ request, matches: matches.slice(0, LIMIT) });
      } catch {
        if (!stopped && request.visit === lensRuntimeVisit()) setResult({ request, matches: null });
      }
    }, 180);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [request]);

  // Always join against current Lens data. Even "everything" only lifts filters
  // inside this board; neither an unseen ID nor its snippet may leak into the UI.
  const matches = result?.request === request ? result.matches : undefined;
  const allowed = new Map((everything ? items : visible)
    .filter(item => scope !== null ? (item.egregoreProjectId || "") === scope : !projectName || item.project === projectName)
    .map(item => [item.id, item]));
  const rows = matches?.flatMap(match => {
    const item = allowed.get(match.itemId);
    if (!item) return [];
    allowed.delete(item.id);
    return [{ item, match }];
  }) ?? [];
  return (
    <section aria-label={`${word === "ticket" ? "Ticket" : "Task"} search results`} className="lens-board-search-results">
      <TicketOwnerNamesSource projectIds={rows.map(({ item }) => item.egregoreProjectId)} />
      <label><input type="checkbox" checked={everything} onChange={event => setEverything(event.currentTarget.checked)} />
        Search everything</label>
      {matches === undefined ? <p role="status">Searching…</p> : matches === null ? (
        <p role="alert">Could not search {word}s. <button type="button" onClick={() => setRetry(n => n + 1)}>Retry</button></p>
      ) : !rows.length ? <p role="status">No matching {word}s</p> : rows.map(({ item, match }) => {
        const owner = ownerDisplay(item.egregoreProjectId, item.assignee.id);
        return (
          <button key={item.id} type="button" className="lens-board-search-result" onClick={() => onOpen(item.id)}>
            <span>{item.ref} · {statusLabel(item.status, item)} · <span title={owner.title}>{item.assignee.id ? owner.name : "Unassigned"}</span></span>
            <strong>{actionDisplayTitle(item)}</strong>
            <span>{passageText(match, query)}</span>
          </button>
        );
      })}
    </section>
  );
}
