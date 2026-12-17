// T-1773: the "Unsaved: N changes" bar and its list, Discard (asks first), the Saved bar, and the
// bodies of the Save and Send sheets (edit-element-v1 sections 3 to 6, phone section 7).
import { useState } from "react";
import { Check, ChevronDown, ChevronUp, Columns2, Redo2, Send, Undo2, X } from "lucide-react";
import type { EditDraft, EditOp } from "./elementEditModel";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function Rows(props: {
  draft: EditDraft;
  failed: ReadonlySet<string>;
  hot: string | null;
  onHover: (op: EditOp | null) => void;
  onRevert: (op: EditOp) => void;
  onRedo: () => void;
  big?: boolean;
}) {
  const { draft } = props;
  return (
    <ol className={`ee-dlist-rows${props.big ? " is-big" : ""}`}>
      {draft.ops.map((op, i) => (
        <li key={op.id} className={props.hot === op.id ? "is-hot" : undefined} data-op={op.id}
          onMouseEnter={() => props.onHover(op)} onMouseLeave={() => props.onHover(null)}>
          <span className="ee-n">{i + 1}</span>
          <div><b>{op.what}</b><span className="ee-w">{op.how}{props.failed.has(op.id) ? " · did not apply" : ""}</span></div>
          <button type="button" className="ee-b ee-ic" aria-label={`Revert change ${i + 1}`} title="Revert this change" onClick={() => props.onRevert(op)}><Undo2 aria-hidden /></button>
        </li>
      ))}
      {[...draft.undone].reverse().map((op, i) => (
        <li key={op.id} className="is-undone" data-op={op.id}>
          <span className="ee-n"><Undo2 aria-hidden /></span>
          <div><b>{op.what}</b><span className="ee-w">{op.how} · undone, Redo brings it back</span></div>
          {i === 0 ? <button type="button" className="ee-b ee-ic" aria-label="Redo" title="Redo" onClick={props.onRedo}><Redo2 aria-hidden /></button> : <span className="ee-ic" />}
        </li>
      ))}
    </ol>
  );
}

/** The bar at the top of the stage while there are unsaved changes, with their list. */
export function UnsavedBar(props: {
  draft: EditDraft;
  failed: ReadonlySet<string>;
  sourceName: string;
  hot: string | null;
  onHover: (op: EditOp | null) => void;
  onRevert: (op: EditOp) => void;
  onRedo: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const n = props.draft.ops.length;
  return (
    <div className="ee-dirtywrap">
      <div className="ee-dirty" role="status">
        <i className="ee-dot" aria-hidden />
        <b>Unsaved: {plural(n, "change")}</b>
        <button type="button" className="ee-b ee-lk" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide" : "Show"}{open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}</button>
        <span className="ee-vline" />
        <button type="button" className="ee-b ee-btn" data-act="discard-edits" disabled={!n && !props.draft.undone.length} onClick={() => setAsking(true)}>Discard</button>
        <button type="button" className="ee-b ee-btn is-primary" data-act="save-edits" disabled={!n} onClick={props.onSave}>Save as new version</button>
      </div>
      {open && !asking ? (
        <div className="ee-dlist">
          <Rows {...props} />
          <div className="ee-dfoot"><span>Not saved yet. {props.sourceName} is unchanged.</span><span><kbd>Ctrl</kbd>+<kbd>Z</kbd></span></div>
        </div>
      ) : null}
      {asking ? (
        <div className="ee-pop" role="alertdialog" aria-label={`Discard ${plural(n, "unsaved change")}?`}>
          <b>Discard {plural(n, "unsaved change")}?</b>
          <p>The board goes back to {props.sourceName} as it is. Nothing was saved, so nothing else changes.</p>
          <div className="ee-acts">
            <button type="button" className="ee-b ee-btn" autoFocus onClick={() => setAsking(false)}>Keep editing</button>
            <button type="button" className="ee-b ee-btn is-danger" data-act="confirm-discard" onClick={() => {
              setAsking(false);
              props.onDiscard();
            }}>Discard</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** After saving: the new file, Compare with the version it came from, Send to the owner. */
export function SavedBar(props: { name: string; from: string; owner: string | null; sent: string | null; onCompare: () => void; onSend: () => void; onClose: () => void }) {
  return (
    <div className="ee-dirtywrap">
      <div className="ee-dirty" role="status">
        <i className="ee-dot is-ok" aria-hidden />
        <b className="ee-clip">{props.sent ? `Sent to @${props.sent}` : `Saved as ${props.name}`}</b>
        <span className="ee-vline" />
        <button type="button" className="ee-b ee-btn" onClick={props.onCompare}><Columns2 aria-hidden />Compare with {props.from}</button>
        {props.sent ? null : (
          <button type="button" className="ee-b ee-btn is-primary" data-act="send-edits" onClick={props.onSend}><Send aria-hidden />Send to {props.owner ? `@${props.owner}` : "owner"}</button>
        )}
        <button type="button" className="ee-b ee-ic" aria-label="Close" onClick={props.onClose}><X aria-hidden /></button>
      </div>
    </div>
  );
}

/** Away from Edit with unsaved changes on this board: a badge to come back to them (option 6). */
export function DraftBadge(props: { count: number; onResume: () => void }) {
  return (
    <div className="ee-dirtywrap">
      <button type="button" className="ee-dirty ee-draft" data-act="resume-draft" onClick={props.onResume}>
        <i className="ee-dot" aria-hidden /><b>Draft: {plural(props.count, "change")}</b><span className="ee-lk">Resume editing</span>
      </button>
    </div>
  );
}

/** The Save sheet's body (the host draws the sheet frame). */
export function SaveSheetBody(props: { count: number; editName: string; folder: string; sourceName: string; notes: number; owner: string | null;
  sendAfter: boolean; onSendAfter: (on: boolean) => void }) {
  return (
    <>
      <p>{plural(props.count, "change")} go{props.count === 1 ? "es" : ""} into a new file beside the reviewed one. The reviewed file is not changed.</p>
      <div className="ee-file"><small>New version</small><b>{props.editName}</b><small>{props.folder}/</small></div>
      <div className="ee-file is-dim"><small>Change set, for the owner</small><b>{props.editName}.edits.json</b></div>
      <div className="ee-file is-dim"><small>Stays as reviewed</small><b>{props.sourceName}</b>
        {props.notes ? <small>{props.notes === 1 ? "Its note stays on it." : `Its ${props.notes} notes stay on it.`}</small> : null}</div>
      <label className="ee-chk">
        <input type="checkbox" checked={props.sendAfter} disabled={!props.owner} onChange={(event) => props.onSendAfter(event.target.checked)} />
        <span>Send to {props.owner ? <span className="ee-at">@{props.owner}</span> : "the owner"} after saving</span>
      </label>
    </>
  );
}

/** The Send sheet's body: the changes in plain words, the selectors on request, a line of your own. */
export function SendSheetBody(props: { owner: string; ops: readonly EditOp[]; note: { number: number } | null;
  extra: string; onExtra: (value: string) => void; markNote: boolean; onMarkNote: (on: boolean) => void }) {
  const [selectors, setSelectors] = useState(false);
  return (
    <>
      <p><span className="ee-at">@{props.owner}</span> owns this mock-up folder. One message goes with the change set and both files.</p>
      <div className="ee-file ee-changes">
        <small>The changes, in plain words</small>
        {props.ops.map((op, i) => (
          <span key={op.id}>{i + 1}. {op.what}: {op.how.charAt(0).toLowerCase() + op.how.slice(1)}
            {op.note ? <small> (note #{op.note.number})</small> : null}
            {selectors ? <code>{op.selector}{op.key ? ` · ${op.key}` : ""}</code> : null}</span>
        ))}
        <button type="button" className="ee-b ee-lk" aria-expanded={selectors} onClick={() => setSelectors(!selectors)}>
          {selectors ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}{selectors ? "Hide selectors" : "Show selectors"}</button>
      </div>
      <textarea name="extra" aria-label="Add a line" placeholder="Add a line (optional)" value={props.extra} onChange={(event) => props.onExtra(event.target.value)} />
      {props.note ? (
        <label className="ee-chk">
          <input type="checkbox" checked={props.markNote} onChange={(event) => props.onMarkNote(event.target.checked)} />
          <span>Mark note #{props.note.number} as answered by this version</span>
        </label>
      ) : null}
    </>
  );
}

/** Phone: the list of unsaved changes, with Undo, Redo, Discard and Save. */
export function PhoneChangeList(props: {
  draft: EditDraft;
  failed: ReadonlySet<string>;
  sourceName: string;
  editName: string;
  onRevert: (op: EditOp) => void;
  onUndo: () => void;
  onRedo: () => void;
  onDiscard: () => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const n = props.draft.ops.length;
  return (
    <div className="ee-psheet" role="dialog" aria-label="Unsaved changes">
      <div className="ee-grab" aria-hidden />
      <div className="ee-between ee-phead"><b>Unsaved: {plural(n, "change")}</b>
        <button type="button" className="ee-b ee-ic44" aria-label="Close changes" onClick={props.onClose}><X aria-hidden /></button></div>
      <div className="ee-pbody">
        <Rows draft={props.draft} failed={props.failed} hot={null} onHover={() => undefined} onRevert={props.onRevert} onRedo={props.onRedo} big />
        <p className="ee-isub">Saves as {props.editName}. {props.sourceName} stays as reviewed.</p>
        {asking ? (
          <div className="ee-pop is-inline" role="alertdialog" aria-label={`Discard ${plural(n, "unsaved change")}?`}>
            <b>Discard {plural(n, "unsaved change")}?</b>
            <p>The board goes back to {props.sourceName} as it is.</p>
            <div className="ee-acts">
              <button type="button" className="ee-b ee-btn" onClick={() => setAsking(false)}>Keep editing</button>
              <button type="button" className="ee-b ee-btn is-danger" data-act="confirm-discard" onClick={() => { setAsking(false); props.onDiscard(); }}>Discard</button>
            </div>
          </div>
        ) : null}
      </div>
      <div className="ee-pfoot">
        <button type="button" className="ee-b ee-ic44" aria-label="Undo" disabled={!n} onClick={props.onUndo}><Undo2 aria-hidden /></button>
        <button type="button" className="ee-b ee-ic44" aria-label="Redo" disabled={!props.draft.undone.length} onClick={props.onRedo}><Redo2 aria-hidden /></button>
        <button type="button" className="ee-b ee-btn is-danger" disabled={!n && !props.draft.undone.length} onClick={() => setAsking(true)}>Discard</button>
        <button type="button" className="ee-b ee-btn is-primary ee-grow" disabled={!n} onClick={props.onSave}><Check aria-hidden />Save as new version</button>
      </div>
    </div>
  );
}
