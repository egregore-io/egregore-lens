import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft } from "lucide-react";
import type { BoardUnattributedItem, ProjectResource } from "@/runtime/types/projects";
import { DialogFrame } from "@/ui/design/patterns/frames/DialogFrame";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  PersonChip, boardIntentCurrent, captureBoardIntent, currentActionItemsDoor, currentActionItemsVisit,
  dispatchBoardGesture, getProject,
} from "@/ui/extensions/host";
import { humanAuditKindLabel, humanAuditReasonLabel, type ActionItem } from "./actionBoardModel";
import { readActionBoardItemReadWitness, subscribeActionBoardItemReadWitness } from "./actionBoardStore";
import "./ticketProjectAudit.css";

type Props = { item: ActionItem; project: string; manager?: string; onBack(): void };

// The queue is global. A label, ticket owner or common path prefix alone
// cannot place work in a project. Only show work in linked workspace roots.
function pathKey(path: string) {
  const key = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return /^(?:[A-Za-z]:)?\/[^/]/.test(key) && !key.split("/").some(s => s === "." || s === "..") ? key : "";
}

function rootsOf(projectId: string, resources: ProjectResource[]) {
  return resources.filter(r => r.project_id === projectId && (r.kind === "folder" || r.kind === "repo") &&
    r.role !== "internal" && r.role !== "session_internal" && !r.metadata?.lens_internal)
    .map(r => pathKey(r.path ?? "")).filter(Boolean);
}

export function TicketProjectAudit({ item, project, manager, onBack }: Props) {
  const scope = item.egregoreProjectId;
  const visit = currentActionItemsVisit();
  return <div className="ticket-project-audit">
    <button type="button" onClick={onBack}><ArrowLeft size={16} /> Back to ticket</button>
    <h1>{project}</h1>
    <div className="audit-line"><small>Projects / Needs you</small>
      {manager && <><PersonChip name={manager} projectId={scope} /><small>PM</small></>}
    </div>
    <section aria-label="Unattributed">
      <div><h2>Unattributed</h2><small>Work without a confirmed ticket</small></div>
      {scope ? <AuditRows key={JSON.stringify([visit, scope, item.id])} item={item} /> : <p>No linked project.</p>}
    </section>
  </div>;
}

function AuditRows({ item }: { item: ActionItem }) {
  const witness = useSyncExternalStore(subscribeActionBoardItemReadWitness, readActionBoardItemReadWitness);
  const scope = item.egregoreProjectId;
  const intent = captureBoardIntent(scope, item.id);
  const board = currentActionItemsDoor();
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ rows: BoardUnattributedItem[]; limited: boolean }>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [choosing, setChoosing] = useState<string>();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const current = witness?.visit === intent.visit &&
    witness.items.some(t => t.id === item.id && t.egregoreProjectId === scope);
  const tickets = current && witness ? witness.items.filter(t => t.egregoreProjectId === scope && !t.idea) : [];
  const list = board.listBoardUnattributed;
  const resolve = board.resolveBoardUnattributed;

  useEffect(() => {
    if (!current || !list) return;
    let live = true;
    const visit = currentActionItemsVisit();
    setSnapshot(undefined);
    setError("");
    const valid = () => live && currentActionItemsVisit() === visit && board === currentActionItemsDoor();
    void getProject(scope).then(async detail => {
      if (!valid()) return;
      if (detail.project.id !== scope) throw new Error("Project changed");
      const roots = rootsOf(scope, detail.resources);
      if (!roots.length) {
        setSnapshot({ rows: [], limited: false });
        return;
      }
      const { items } = await list({ includeWithinGrace: false, limit: 500 });
      if (!valid()) return;
      const rows = items.filter(row => {
        const path = pathKey(row.pathOrRef);
        return roots.some(root => path === root || path.startsWith(root + "/"));
      });
      setSnapshot({ rows, limited: items.length === 500 });
    }).catch(() => {
      if (valid()) setError("Could not read unattributed work.");
    });
    return () => { live = false; };
  }, [board, current, list, revision, scope]);

  async function submit(id: string, itemId?: string) {
    if (writing.current || !resolve || !boardIntentCurrent(intent, scope)) return;
    writing.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await dispatchBoardGesture(intent, () => resolve(itemId ?
        { id, action: "link", itemId } : { id, action: "dismiss" }), {
        shownScope: scope,
        writable: () => currentActionItemsDoor() !== board || readActionBoardItemReadWitness() !== witness ||
          !snapshot?.rows.some(row => row.id === id) || (itemId && !tickets.some(t => t.id === itemId))
          ? "Ticket list changed." : null,
      });
      if (!result.ok) throw new Error(result.code);
      if (!boardIntentCurrent(intent, scope)) return;
      const linked = tickets.find(t => t.id === itemId);
      setNotice(linked ? "Linked to " + (linked.ref || linked.title) : "Dismissed");
      setRevision(n => n + 1);
    } catch {
      if (boardIntentCurrent(intent, scope)) setError("Could not update unattributed work. Check the ticket and retry.");
    } finally {
      setChoosing(undefined);
      writing.current = false;
      setSaving(false);
    }
  }

  if (!current || !list) return <p role="status">The project audit is unavailable.</p>;
  return <>
    {error && <div role="alert">{error} <button type="button" onClick={() => setRevision(n => n + 1)}>Retry</button></div>}
    {notice && <p role="status">{notice}</p>}
    {!error && !snapshot && <p role="status">Checking…</p>}
    {snapshot && !snapshot.rows.length && <p>No unattributed work in linked folders.</p>}
    {snapshot?.rows.map(row => <article key={row.id}>
      <div className="audit-line">
        <strong>{humanAuditKindLabel(row.kind)}</strong>
        {row.agentId && <PersonChip name={row.agentId} projectId={scope} />}
        <time>{new Date(row.seenAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
      </div>
      <code title={row.pathOrRef}>{row.label || row.pathOrRef}</code>
      <div className="audit-line">
        <small>{[humanAuditReasonLabel(row.reason), formatRelativeTime(row.seenAtMs)].filter(Boolean).join(" · ")}</small>
        {resolve && <>
          <button type="button" disabled={saving || !tickets.length} aria-haspopup="dialog"
            onClick={e => { trigger.current = e.currentTarget; setChoosing(row.id); }}>Link to ticket</button>
          <button type="button" disabled={saving} onClick={() => void submit(row.id)}>Dismiss</button>
        </>}
      </div>
    </article>)}
    {snapshot?.limited && <small>Checked the 500 most recent entries across all projects.</small>}
    {choosing && <DialogFrame title="Link to a ticket" returnFocusTo={trigger.current} onClose={() => setChoosing(undefined)}>
      <div className="lens-dialog-rows">{tickets.map(ticket =>
        <button type="button" className="lens-dialog-row" key={ticket.id} disabled={saving} onClick={() => void submit(choosing, ticket.id)}>
          {ticket.ref} {ticket.title}
        </button>)}</div>
    </DialogFrame>}
  </>;
}
