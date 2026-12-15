import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BoardUnattributedItem } from "@/runtime/types/projects";
import type { LensRuntimeContract } from "@/runtime";
import { Button } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { humanAuditKindLabel, humanAuditReasonLabel } from "@/lib/humanLabels";
import { formatActorDisplay } from "@/lib/ticketOwnerDisplay";
import {
  boardIntentCurrent, captureBoardIntent, currentActionItemsDoor, currentActionItemsVisit,
  dispatchBoardGesture, type ProjectIntegrationContribution,
} from "@/ui/extensions/host";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "../ticketOwnerNames";

export type TicketWitnessSource = NonNullable<NonNullable<ProjectIntegrationContribution["ticketReview"]>["authoritativeItems"]>;
type Props = { source: TicketWitnessSource; board: LensRuntimeContract["actionItems"]; refreshKey: number };

export function UnattributedNeeds(props: Props) {
  const witness = useSyncExternalStore(props.source.subscribe, props.source.getSnapshot);
  if (!witness || witness.visit !== currentActionItemsVisit() || !props.board.listBoardUnattributed) return null;
  return <Queue key={witness.visit} {...props} witness={witness} />;
}

function Queue({ board, source, refreshKey, witness }: Props & { witness: NonNullable<ReturnType<TicketWitnessSource["getSnapshot"]>> }) {
  const [snapshot, setSnapshot] = useState<{ source: TicketWitnessSource; rows: BoardUnattributedItem[] }>();
  const [error, setError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [revision, setRevision] = useState(0);
  const [audit, setAudit] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  useEffect(() => {
    const list = board.listBoardUnattributed;
    if (!list || saving) return;
    let live = true;
    list({ includeWithinGrace: false, limit: audit ? 100 : 5 }).then(({ items }) => {
      if (!live || currentActionItemsVisit() !== witness.visit) return;
      setSnapshot({ source, rows: items });
      setError("");
    }, () => {
      if (live) {
        setSnapshot(undefined);
        setError("Could not read unattributed work.");
      }
    });
    return () => { live = false; };
  }, [board, source, witness.visit, refreshKey, revision, saving, audit]);

  const rows = snapshot?.source === source ? snapshot.rows : [];
  const tickets = witness.items.filter(item => !item.idea);
  const ownerDisplay = useTicketOwnerDisplay();
  const projectIds = tickets.map(ticket => ticket.egregoreProjectId);
  const resolve = board.resolveBoardUnattributed;
  const intent = captureBoardIntent("", "");
  async function submit(id: string, itemId?: string) {
    if (writing.current || !resolve || !boardIntentCurrent(intent)) return;
    writing.current = true;
    setSaving(true);
    setWriteError("");
    try {
      const result = await dispatchBoardGesture(intent, () => resolve(itemId ? { id, action: "link", itemId } : { id, action: "dismiss" }), {
        writable: () => currentActionItemsDoor() !== board || source.getSnapshot() !== witness ||
          (itemId && !tickets.some(ticket => ticket.id === itemId)) ? "Ticket list changed." : null,
      });
      if (!result.ok) throw new Error(result.code);
      if (boardIntentCurrent(intent)) setSnapshot(undefined);
    } catch {
      if (boardIntentCurrent(intent)) setWriteError("Could not update unattributed work. Check the ticket and retry.");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  const content = <section className="ph-unattributed" aria-label="Unattributed work">
    <TicketOwnerNamesSource projectIds={projectIds} />
    <h2>Unattributed</h2>
    {!rows.length && !error && <p role="status">{snapshot ? "No unattributed work." : "Checking…"}</p>}
    {writeError && <div role="alert">{writeError}</div>}
    {error && <div role="alert">{error} <Button size="xs" variant="ghost" onClick={() => setRevision(n => n + 1)}>Retry</Button></div>}
    {rows.map(row => {
      const actor = formatActorDisplay(row.agentId, (id) => ownerDisplay(null, id)).name;
      return <form key={row.id} onSubmit={event => {
      event.preventDefault();
      const itemId = new FormData(event.currentTarget).get("ticket");
      if (typeof itemId === "string" && itemId) void submit(row.id, itemId);
    }}>
      <div>{row.label || row.pathOrRef}
        {audit && row.label && row.pathOrRef !== row.label && <small>{row.pathOrRef}</small>}
        <small>{[humanAuditKindLabel(row.kind), actor, formatRelativeTime(row.seenAtMs), humanAuditReasonLabel(row.reason)].filter(Boolean).join(" · ")}</small>
      </div>
      {resolve && <>
        <select name="ticket" aria-label={`Ticket for ${row.label || row.pathOrRef}`} required defaultValue="" disabled={saving}>
          <option value="">Choose ticket…</option>
          {tickets.map(ticket => <option key={ticket.id} value={ticket.id}>
            {[ticket.project, ticket.ref, ticket.title].filter(Boolean).join(" · ")}
          </option>)}
        </select>
        <Button type="submit" size="xs" variant="outline" disabled={saving || !tickets.length}>Link</Button>
        <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={() => void submit(row.id)}>Dismiss</Button>
      </>}
    </form>;
    })}
  </section>;
  return <>
    <button ref={trigger} type="button" aria-haspopup="dialog" className="ph-audit-trigger"
      onClick={() => setAudit(true)}>Audit</button>
    {audit ? <DialogFrame title="Attribution audit" placement="sheet" panelClassName="ph-audit-drawer"
        returnFocusTo={trigger.current} onClose={() => setAudit(false)}>
      <p>Work still unlinked after 30 minutes. The audit checks every 15 minutes.
        Dismiss prevents automatic linking.</p>
      {content}
      {rows.length === 100 && <small>Showing the first 100. Resolve entries to see more.</small>}
    </DialogFrame> : rows.length || error ? content : null}
  </>;
}
import { DialogFrame } from "../../design/patterns/frames/DialogFrame";
