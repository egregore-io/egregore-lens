// Create a page (iteration 6, C-040 and C-041): pick a template, name the page,
// pick the section it goes in, and Lens writes it from the template and opens
// it. New from a section starts on that section's template; the quick New
// brief starts on Brief in Briefs. The Brief template also takes a Ticket and
// a Bottom line (C-041), which fill its header's starter fields.
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { Button, Input } from "@/ui/design/primitives";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import {
  useNerveHomeApi,
  type NervePageCreateResult,
  type NerveSectionRecord,
  type NerveTemplate,
} from "./nerveHomeApi";
import { errorMessage } from "./planCommentStore";
import { nerveSectionIcon } from "./nerveSectionIcons";

/** The template whose starter fields (ticket, bottom line) the dialog asks for. */
const BRIEF_TEMPLATE_ID = "brief";

export function ProjectPageCreateDialog({
  projectId,
  projectName,
  sections,
  templates,
  initialTemplate = null,
  initialSection = null,
  returnFocusTo = null,
  onCreated,
  onClose,
}: {
  projectId: string;
  projectName?: string;
  sections: readonly NerveSectionRecord[];
  templates: readonly NerveTemplate[];
  initialTemplate?: string | null;
  initialSection?: string | null;
  returnFocusTo?: HTMLElement | null;
  onCreated(page: NervePageCreateResult): void;
  onClose(): void;
}) {
  const api = useNerveHomeApi();
  const firstTemplate = templates.find((template) => template.id === initialTemplate) ?? templates[0] ?? null;
  const [templateId, setTemplateId] = useState<string>(firstTemplate?.id ?? "");
  const [section, setSection] = useState<string>(
    initialSection ?? firstTemplate?.section ?? sections[0]?.id ?? "",
  );
  // Once Operator picks the section himself, a template choice no longer moves it.
  const [sectionChosen, setSectionChosen] = useState(Boolean(initialSection));
  const [title, setTitle] = useState(() => initialTemplate === "report-24h"
    ? "24-hour report · " + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC"
    : "");
  const [ticket, setTicket] = useState("");
  const [bottomLine, setBottomLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ids = { title: useId(), section: useId(), ticket: useId(), bottomLine: useId(), reason: useId(), desc: useId() };
  const isBrief = templateId === BRIEF_TEMPLATE_ID;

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

  const unavailable = api.createUnavailableReason;
  const canCreate = !unavailable && !busy && Boolean(templateId) && Boolean(section) && Boolean(title.trim());
  const sectionOptions = sections.some((entry) => entry.id === section)
    ? sections
    : [...sections, { id: section, label: section, template: templateId, madeBy: null, storage: { kind: "nerve-center" } as const, icon: null }];

  const pickTemplate = (template: NerveTemplate) => {
    setTemplateId(template.id);
    if (!sectionChosen && template.section) setSection(template.section);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canCreate) return;
    setBusy(true);
    setError("");
    try {
      const page = await api.createPage({
        projectId,
        section,
        template: templateId,
        title: title.trim(),
        ...(isBrief ? { fields: { ticket: ticket.trim().replace(/^#/, ""), bottom_line: bottomLine.trim() } } : {}),
      });
      setBusy(false);
      onCreated(page);
    } catch (err) {
      setBusy(false);
      setError(errorMessage(err, "Could not create the page."));
    }
  };

  return (
    <DialogFrame
      placement="center"
      panelClassName="lens-nerve-dialog lens-nerve-create"
      title={
        <>
          <span>Create a page</span>
          <span className="lens-nerve-dialog-sub">from a template</span>
        </>
      }
      titleClassName="lens-nerve-dialog-title"
      onClose={onClose}
      closeLabel="Cancel creating a page"
      closeDisabled={busy}
      closeOnOverlayMouseDown={!busy}
      returnFocusTo={returnFocusTo}
      formProps={{ onSubmit: submit, noValidate: true }}
    >
      <div className="lens-nerve-dialog-body">
        <div className="lens-nerve-template-grid" role="radiogroup" aria-label="Template">
          {templates.map((template) => {
            const Icon = nerveSectionIcon(template.section ?? "", sections.find(s => s.id === template.section)?.icon);
            const on = template.id === templateId;
            return (
              <button
                key={template.id}
                type="button"
                role="radio"
                aria-checked={on}
                aria-label={template.label}
                aria-describedby={`${ids.desc}-${template.id}`}
                className="lens-nerve-template-tile"
                data-on={on ? "true" : undefined}
                onClick={() => pickTemplate(template)}
              >
                <Icon aria-hidden="true" className="lens-nerve-row-icon" />
                <b>{template.label}</b>
                <span id={`${ids.desc}-${template.id}`}>{template.description}</span>
              </button>
            );
          })}
        </div>

        <div className="lens-nerve-create-fields">
          <label className="lens-nerve-field" htmlFor={ids.title}>
            <span>Title</span>
            <Input
              id={ids.title}
              value={title}
              autoFocus
              placeholder={projectName ? `A title for this ${projectName} page` : "A title for this page"}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label className="lens-nerve-field" htmlFor={ids.section}>
            <span>Goes in</span>
            <select
              id={ids.section}
              className="lens-nerve-select"
              value={section}
              onChange={(event) => {
                setSection(event.target.value);
                setSectionChosen(true);
              }}
            >
              {sectionOptions.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
            </select>
          </label>
          {isBrief ? (
            <>
              <label className="lens-nerve-field" htmlFor={ids.ticket}>
                <span>
                  Ticket <i>optional</i>
                </span>
                <Input
                  id={ids.ticket}
                  className="lens-nerve-input-mono"
                  value={ticket}
                  placeholder="T-526"
                  onChange={(event) => setTicket(event.target.value)}
                />
              </label>
              <label className="lens-nerve-field lens-nerve-field-wide" htmlFor={ids.bottomLine}>
                <span>
                  Bottom line <i>optional</i>
                </span>
                <Input
                  id={ids.bottomLine}
                  value={bottomLine}
                  placeholder="One sentence the operator reads first"
                  onChange={(event) => setBottomLine(event.target.value)}
                />
              </label>
            </>
          ) : null}
        </div>
        {error ? (
          <div className="lens-nerve-error" role="alert">
            {error}
          </div>
        ) : null}
      </div>
      <div className="lens-nerve-dialog-foot">
        {unavailable ? (
          <span className="lens-nerve-dialog-reason" id={ids.reason}>
            {unavailable}
          </span>
        ) : (
          <span />
        )}
        <div className="lens-nerve-dialog-acts">
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={!canCreate}
            aria-describedby={unavailable ? ids.reason : undefined}
            title={unavailable ?? undefined}
          >
            <Plus aria-hidden="true" className="lens-nerve-button-icon" />
            {busy ? "Creating…" : "Create"}
          </Button>
        </div>
      </div>
    </DialogFrame>
  );
}
