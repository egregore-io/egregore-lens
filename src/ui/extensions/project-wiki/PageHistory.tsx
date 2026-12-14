import { useEffect, useMemo, useRef, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { Button } from "@/ui/design/primitives";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import {
  enrollProjectPages, readProjectPageDiff, readProjectPageHistory, readProjectPageInventory,
  referenceFor, ReferenceAnchor, usePageRulingsReader,
  type ProjectHistoryEntry, type ProjectPageDiff, type ProjectPageHistory,
  type ProjectPageInventory, type ProjectPageKey,
} from "@/ui/extensions/host";
import { diffLines, historyByline, historyEntryLabel } from "./nerveHistoryModel";
import { parsePage } from "./pageFormat/parse";
import type { PageNode } from "./pageFormat/types";
import type { PageHistoryDoorProps } from "./pageSlots";
import { DiffLines } from "./components/Evidence";
import { errorMessage } from "./planCommentStore";

// A page can receive Git commits from outside Lens. Present the last confirmed
// list immediately, then let the backend check the live tip and pending ledger.
// Never cache inventory, enrollment decisions or a page body in this projection.
const recentHistory = new Map<string, ProjectPageHistory>();

export function resetPageHistoryForTests() {
  recentHistory.clear();
}

export function PageHistoryDoor(props: PageHistoryDoorProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button type="button" className="lens-page-updated lens-page-history-trigger" ref={trigger}
      title="Page history" aria-haspopup="dialog" onClick={() => setOpen(true)}>{props.label}</button>
    {open && <History key={JSON.stringify([props.projectId, props.kind, props.slug, props.pagePath, props.updatedAt])}
      project_id={props.projectId} kind={props.kind} slug={props.slug}
      path={props.pagePath} returnTo={trigger.current} close={() => setOpen(false)} />}
  </>;
}

function History({project_id, kind, slug, path, close, returnTo}: ProjectPageKey & {path: string; close(): void; returnTo: HTMLElement | null}) {
  const page = useMemo(() => ({project_id, kind, slug}), [project_id, kind, slug]);
  const key = JSON.stringify([project_id, kind, slug, path]);
  const [history, setHistory] = useState(() => recentHistory.get(key));
  const generation = useRef(0);
  const [selected, select] = useState<ProjectHistoryEntry>();
  const [inventory, setInventory] = useState<ProjectPageInventory>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [deferred, setDeferred] = useState<string[]>([]);
  const [tick, reload] = useState(0);
  useEffect(() => bindModalEscapeDismissal(() => { if (!busy) close(); }), [close, busy]);

  useEffect(() => {
    function changed(event: Event) {
      const detail = (event as CustomEvent).detail;
      if ((detail?.id ?? detail?.project_id) !== project_id) return;
      if (detail.commit || (detail.doc_kind === kind && (!detail.slug || detail.slug === slug))) {
        reload(n => n + 1);
      }
    }
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, changed);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, changed);
  }, [project_id, kind, slug]);

  useEffect(() => {
    let live = true;
    ++generation.current;
    void readProjectPageHistory(page).then(async result => {
      if (!live) return;
      recentHistory.delete(key);
      if (result.state === "ok") {
        recentHistory.set(key, result);
        if (recentHistory.size > 64) recentHistory.delete(recentHistory.keys().next().value!);
      }
      setError("");
      setHistory(result);
      if (result.state === "not_enrolled") {
        const preview = await readProjectPageInventory(project_id);
        if (live) setInventory(preview);
      } else select(previous => result.entries.find(item => item.commit === previous?.commit) ?? result.entries[0]);
    }).catch(err => {
      if (live) setError(errorMessage(err, "Page history unavailable."));
    });
    return () => { live = false; };
  }, [page, project_id, key, tick]);

  async function enroll() {
    if (!inventory?.digest || inventory.state !== "not_enrolled" || busy) return;
    setBusy(true);
    setError("");
    try {
      const receipt = await enrollProjectPages(project_id, inventory.digest);
      if (receipt.status !== "enrolled") setError(receipt.reason || "History could not start. Review the inventory again.");
      else setDeferred([...receipt.deferred]);
      setInventory(undefined);
      reload(n => n + 1);
    } catch (err) { setError(errorMessage(err, "Could not start history.")); }
    finally { setBusy(false); }
  }

  async function older() {
    if (!history?.next_before || busy) return;
    const request = generation.current;
    setBusy(true);
    setError("");
    try {
      const next = await readProjectPageHistory({...page, before: history.next_before});
      if (generation.current !== request) return;
      if (next.state !== "ok") throw new Error(next.reason || "Cannot read older versions.");
      setHistory({...next, entries: [...history.entries, ...next.entries]});
    } catch (err) { setError(errorMessage(err, "Could not list older versions.")); }
    finally { setBusy(false); }
  }

  return <DialogFrame placement="center" title="Page history" panelClassName="lens-nerve-dialog lens-page-history"
    closeLabel="Close history" onClose={close} returnFocusTo={returnTo} closeDisabled={busy} closeOnOverlayMouseDown={!busy}>
    <div className="lens-nerve-dialog-body">
      {error && <p role="alert">{error}</p>}
      {deferred.length > 0 && <p role="status">Git ignored {deferred.length} pages. Their history is unavailable.</p>}
      {!history && !error && <p role="status">Loading versions…</p>}
      {history?.state === "unavailable" && <p>{history.reason || "History is unavailable."}</p>}
      {history?.state === "not_enrolled" && <section>
        <h3>Start tracking page history?</h3>
        <p>Save a first version of this project’s pages in Git. This records existing files and future changes.</p>
        {inventory?.state === "not_enrolled" ? <>
          <p>{inventory.tracked_count} included · {inventory.excluded_count} excluded</p>
          <Button variant="primary" size="sm" disabled={busy || !inventory.digest} onClick={enroll}>Start history for this project</Button>
        </> : <p>{inventory?.reason || (inventory ? "Close and reopen to refresh the inventory." : "Checking pages…")}</p>}
      </section>}
      {history?.pending.map(p => <p key={p.action_id} role="status">
        {new Date(p.saved_at).toLocaleString()} · {historyByline({state:p.state, savedAt:p.saved_at, reason:p.reason}).text}
      </p>)}
      {history?.state === "ok" && <div className="lens-page-versions">
        <div>
          {!history.entries.length && <p>No recorded versions.</p>}
          {history.entries.map(entry => <button key={entry.commit} type="button"
            aria-pressed={entry.commit === selected?.commit} onClick={() => select(entry)}>
            <strong>{new Date(entry.saved_at ?? entry.recorded_at).toLocaleString()}</strong>
            <span>{historyEntryLabel({writerLabel:entry.writer_label, recordedByLens:entry.recorded_by_lens, source:entry.source})}</span>
            <small>{entry.commit.slice(0,8)} · {entry.summary}</small>
          </button>)}
          {history.has_more && <Button size="sm" disabled={busy} onClick={older}>Older versions</Button>}
        </div>
        {selected && <Version key={selected.commit} page={page} entry={selected} />}
      </div>}
    </div>
  </DialogFrame>;
}

function Version({page,entry}: {page: ProjectPageKey; entry: ProjectHistoryEntry}) {
  const [diff, setDiff] = useState<ProjectPageDiff>();
  const [error, setError] = useState("");
  const [snapshot, showSnapshot] = useState(false);
  useEffect(() => {
    let live = true;
    void readProjectPageDiff({...page, commit:entry.commit}).then(result => {
      if (result.commit !== entry.commit || result.path !== page.kind + "/" + page.slug + ".md") {
        throw new Error("History returned a different page or version. Reopen history.");
      }
      if (live) setDiff(result);
    }).catch(err => { if (live) setError(errorMessage(err, "Cannot read this version.")); });
    return () => { live = false; };
  }, [page, entry]);
  if (error) return <p role="alert">{error}</p>;
  if (!diff) return <p role="status">Loading changes…</p>;
  return <section>
    <strong className="lens-nerve-changes"><b>+{diff.added}</b> −{diff.removed}</strong>
    <Button variant="ghost" size="sm" disabled={diff.content == null} onClick={() => showSnapshot(old => !old)}>
      {snapshot ? "Show changes" : "Read this version"}
    </Button>
    {diff.truncated && <p>Only part of this change is shown.</p>}
    {diff.content == null && <p>Page text unavailable for this version.</p>}
    {diff.content != null && <Rulings projectId={page.project_id} source={diff.content} at={entry.saved_at ?? entry.recorded_at} />}
    {snapshot ? <pre>{diff.content}</pre> : <DiffLines lines={diffLines(diff).map(line =>
      (line.kind === "added" ? "+" : line.kind === "removed" ? "-" : line.kind === "context" ? " " : "") + line.text)} />}
  </section>;
}

// Never mount a live Decision card inside a historical revision.
function Rulings({projectId, source, at}: {projectId:string;source:string;at:number}) {
  const read = usePageRulingsReader();
  const [answers,setAnswers] = useState<Map<string,string>>();
  const refs = useMemo(() => {
    const set = new Set<string>();
    const collect = (nodes:readonly PageNode[]) => {
      for (const node of nodes) if (node.type === "component") {
        if (node.tag === "Decision" && /^D-\d+$/.test(node.props.id)) set.add(node.props.id);
        collect(node.children);
      }
    };
    collect(parsePage(source).page.nodes);
    return set;
  }, [source]);
  useEffect(() => {
    if (!refs.size || !read) return;
    let live = true;
    void read(projectId,refs,at).then(rows => { if (live) setAnswers(rows); })
      .catch(() => { if (live) setAnswers(new Map()); });
    return () => { live = false; };
  }, [read, projectId, refs, at]);
  return <>{Array.from(refs, alias => {
    const ref = referenceFor(alias);
    return <p key={alias}>{alias} then · {answers?.get(alias) || (!answers && read ? "Reading history…" : "History unavailable")}{" "}
      {ref && <ReferenceAnchor reference={ref}>Today’s ruling</ReferenceAnchor>}</p>;
  })}</>;
}
