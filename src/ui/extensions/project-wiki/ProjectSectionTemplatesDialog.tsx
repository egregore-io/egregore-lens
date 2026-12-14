// Sections and templates (iteration 6, C-039): each section with the template
// that makes it, who made it and where its pages are kept; the template
// catalogue; how to write a template; New section (a name and a template).
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Layers3, Plus } from "lucide-react";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { Button, Input } from "@/ui/design/primitives";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import {
  nerveOriginLabel,
  nerveStorageLabel,
  nerveTemplateLabel,
  sectionLabelFrom,
  templateOriginLabel,
  type NerveSectionRecord,
  type NerveTemplate,
} from "./nerveHomeApi";
import { errorMessage } from "./planCommentStore";
import { nerveSectionIcon } from "./ProjectSectionPage";

export function ProjectSectionTemplatesDialog({
  sections,
  templates,
  counts,
  addSectionUnavailableReason,
  returnFocusTo = null,
  onAddSection,
  onReview,
  onOpenSection,
  onClose,
}: {
  sections: readonly NerveSectionRecord[];
  templates: readonly NerveTemplate[];
  /** Pages per section id, when read. */
  counts?: ReadonlyMap<string, number> | null;
  /** Null when New section works; otherwise why it is off. */
  addSectionUnavailableReason: string | null;
  returnFocusTo?: HTMLElement | null;
  /** Adds a section; rejects with a plain message when refused. */
  onReview?(id: string, sha: string): Promise<void>;
  onAddSection(input: { label: string; template: string | null }): Promise<void>;
  onOpenSection(id: string): void;
  onClose(): void;
}) {
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [template, setTemplate] = useState<string>(templates.find((entry) => entry.approved !== false)?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ids = { reason: useId(), label: useId(), template: useId() };
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(
    () =>
      bindModalEscapeDismissal(() => {
        if (!busyRef.current) onCloseRef.current();
      }),
    [],
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !label.trim()) return;
    setBusy(true);
    setError("");
    try {
      await onAddSection({ label: label.trim(), template: template || null });
      setBusy(false);
      setAdding(false);
      setLabel("");
    } catch (err) {
      setBusy(false);
      setError(errorMessage(err, "Could not add the section."));
    }
  };

  return (
    <DialogFrame
      placement="center"
      panelClassName="lens-nerve-dialog"
      title={
        <>
          <Layers3 aria-hidden="true" className="lens-nerve-button-icon" />
          <span>Sections and templates</span>
          <span className="lens-nerve-dialog-sub">a template makes a section</span>
        </>
      }
      titleClassName="lens-nerve-dialog-title"
      onClose={onClose}
      closeLabel="Close sections and templates"
      closeDisabled={busy}
      closeOnOverlayMouseDown={!busy}
      returnFocusTo={returnFocusTo}
    >
      <div className="lens-nerve-dialog-body">
        <ul className="lens-nerve-catalogue" aria-label="Sections">
          {sections.map((section) => {
            const Icon = nerveSectionIcon(section.id, section.icon);
            const count = counts?.get(section.id);
            return (
              <li key={section.id}>
                <button type="button" className="lens-nerve-catalogue-row" onClick={() => onOpenSection(section.id)}>
                  <Icon aria-hidden="true" className="lens-nerve-row-icon" />
                  <span className="lens-nerve-catalogue-name">
                    {section.label}
                    {count !== undefined ? <span className="lens-nerve-count">{count}</span> : null}
                  </span>
                  <span className="lens-nerve-catalogue-fact">
                    {section.template ? `${nerveTemplateLabel(templates, section.template)} template` : "Blank pages"}
                  </span>
                  <span className="lens-nerve-catalogue-fact">{nerveOriginLabel(section.madeBy)}</span>
                  <span className="lens-nerve-catalogue-fact">{nerveStorageLabel(section.storage)}</span>
                </button>
              </li>
            );
          })}
        </ul>

        {adding ? (
          <form className="lens-nerve-add-section" aria-label="New section" onSubmit={submit}>
            <label className="lens-nerve-field" htmlFor={ids.label}>
              <span>Name</span>
              <Input id={ids.label} value={label} autoFocus placeholder="Research notes" onChange={(event) => setLabel(event.target.value)} />
            </label>
            <label className="lens-nerve-field" htmlFor={ids.template}>
              <span>New pages start from</span>
              <select id={ids.template} className="lens-nerve-select" value={template} onChange={(event) => setTemplate(event.target.value)}>
                {templates.filter((entry) => entry.approved !== false).map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
                <option value="">Blank page</option>
              </select>
            </label>
            {error ? (
              <div className="lens-nerve-error lens-nerve-field-wide" role="alert">
                {error}
              </div>
            ) : null}
            <div className="lens-nerve-dialog-acts lens-nerve-field-wide">
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setAdding(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" variant="primary" disabled={busy || !label.trim()}>
                {busy ? "Adding…" : "Add section"}
              </Button>
            </div>
          </form>
        ) : null}

        <p className="lens-nerve-dialog-note">
          A template fixes a section's header fields and starter structure. You or an agent can write one;
          an agent-made template waits for a safety review before pages may run its components.
        </p>

        <h3 className="lens-nerve-subhead">Templates</h3>
        {error && !adding && <p role="alert">{error}</p>}
        <ul className="lens-nerve-catalogue" aria-label="Templates">
          {templates.map((entry) => (
            <li key={entry.id} className="lens-nerve-catalogue-row" data-static="true">
              <span className="lens-nerve-catalogue-name">{entry.label}</span>
              <span className="lens-nerve-catalogue-desc">{entry.description}</span>
              <span className="lens-nerve-catalogue-fact">
                {entry.section ? `for ${sectionLabelFrom(sections, entry.section)}` : "for any section"}
              </span>
              <span className="lens-nerve-catalogue-fact">{templateOriginLabel(entry.origin)}{entry.created_by && " · " + entry.created_by}</span>
              {entry.approved === false && (
                <details className="lens-nerve-approval">
                  <summary>Review template</summary>
                  <pre>{entry.pending_content || "Preview unavailable"}</pre>
                  <Button size="sm" variant="primary" disabled={busy || !onReview || !entry.sha256 || !entry.pending_content} onClick={async () => {
                    if (!entry.sha256 || !onReview || busy) return;
                    setBusy(true);
                    setError("");
                    try { await onReview(entry.id, entry.sha256); }
                    catch (err) { setError(errorMessage(err, "Could not approve this version.")); }
                    finally { setBusy(false); }
                  }}>Approve this version</Button>
                </details>
              )}
            </li>
          ))}
        </ul>

        <details className="lens-nerve-howto">
          <summary>How to write a template</summary>
          <ol>
            <li>Start the file with a header: <code>template</code>, the <code>section</code> its pages go to, and the <code>plugins</code> its components come from.</li>
            <li>Below the header, write the starter page: headings, prompts in plain words, and component tags such as <code>{"<BottomLine />"}</code>. <code>{"{{title}}"}</code> and <code>{"{{date}}"}</code> are filled in.</li>
            <li>Save it in the Nerve Center's templates folder. It appears here; review its content before enabling it for this project.</li>
          </ol>
        </details>
      </div>
      <div className="lens-nerve-dialog-foot">
        {addSectionUnavailableReason ? (
          <span className="lens-nerve-dialog-reason" id={ids.reason}>
            {addSectionUnavailableReason}
          </span>
        ) : (
          <span />
        )}
        <Button
          size="sm"
          variant="primary"
          disabled={Boolean(addSectionUnavailableReason) || adding}
          aria-describedby={addSectionUnavailableReason ? ids.reason : undefined}
          title={addSectionUnavailableReason ?? undefined}
          onClick={() => {
            setError("");
            setAdding(true);
          }}
        >
          <Plus aria-hidden="true" className="lens-nerve-button-icon" />
          New section
        </Button>
      </div>
    </DialogFrame>
  );
}
