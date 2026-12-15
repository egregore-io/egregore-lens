import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DialogFrame } from "@/ui/design/patterns/frames";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import { docRefOf, nerveSectionIcon, type NerveDocRef } from "./ProjectSectionPage";
import { nerveByline } from "./projectWikiModel";
import "./nerve-section-dialog.css";

export type SectionVisit = { id: string; trigger: HTMLElement | null; top: number; path?: string };

function field(doc: ProjectDocSummary, key: string) {
  const value = doc.header?.[key] ?? doc.metadata?.[key];
  return typeof value === "string" ? value.trim() : undefined;
}

export function NerveSectionDialog({ visit, label, icon, pages, onClose, onRead, onTemplate }: {
  visit: SectionVisit;
  icon?: string | null;
  label: string;
  pages: ProjectDocSummary[];
  onClose(): void;
  onRead(ref: NerveDocRef, visit: SectionVisit): void;
  onTemplate(): void;
}) {
  const panel = useRef<HTMLElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const { id } = visit;
  const [trigger, setTrigger] = useState(visit.trigger);
  const Icon = nerveSectionIcon(id, icon);
  const title = label + " · " + pages.length;
  const note = id === "rcas" ? "Root cause analyses" : id === "decisions" ? "Decided records only"
    : id === "reports" && pages.length && pages.every(p => p.metadata?.source === "impeccable")
      ? "Audit indexes · No project reports yet" : null;
  useEffect(() => bindModalEscapeDismissal(onClose), [onClose]);
  useLayoutEffect(() => {
    // Returning from the reader remounts home. Resolve the replacement tile
    // in this pane so closing the focus scope can return to a connected node.
    if (!visit.trigger?.isConnected || visit.trigger === document.body) {
      const home = panel.current?.closest(".lens-nerve-tab");
      const tiles = home?.querySelectorAll<HTMLButtonElement>(".lens-nerve-tile-open, .lens-nerve-gallery-label");
      const tile = Array.from(tiles ?? []).find(button => button.closest<HTMLElement>("[data-section]")?.dataset.section === visit.id);
      if (tile) {
        setTrigger(tile);
        tile.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
    }
    if (panel.current) panel.current.scrollTop = visit.top;
    selected.current?.focus({ preventScroll: true });
  }, [visit]);
  return (
    <DialogFrame panelClassName="nerve-section-dialog" ariaLabel={title}
      panelProps={{ ref: panel, "data-section": id }} returnFocusTo={trigger}
      closeOnOverlayMouseDown onClose={onClose}
      header={<header><h2>{title}</h2><button type="button" onClick={onClose}>Close</button></header>}>
      {note && <p>{note}{id === "rcas" && <button type="button" onClick={onTemplate}>Use RCA template →</button>}</p>}
      {!pages.length && <p>No pages found</p>}
      {pages.map(doc => {
        const cause = id === "rcas" && (field(doc, "cause") || field(doc, "root_cause"));
        const date = doc.date || field(doc, "date");
        const when = date ? new Date(date) : new Date(doc.updated_at);
        const meta = [field(doc, "ticket"), nerveByline(doc) || "Author unlisted",
          Number.isFinite(when.valueOf()) ? when.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: date ? "UTC" : undefined }) : date];
        return <button type="button" className="nerve-section-entry" key={doc.path}
          ref={visit.path === doc.path ? selected : undefined}
          onClick={() => onRead(docRefOf(doc), { ...visit, path: doc.path, top: panel.current?.scrollTop ?? 0 })}>
          <Icon aria-hidden="true" size={18} />
          <span><b>{doc.title}</b><small>{meta.filter(Boolean).join(" · ")}</small>{cause && <span>{cause}</span>}</span>
          <small>Read →</small>
        </button>;
      })}
    </DialogFrame>
  );
}
