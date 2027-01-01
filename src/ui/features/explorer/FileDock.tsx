import type { ReactNode } from "react";
import { Hand, MessageSquare, Monitor, Smartphone, Type } from "lucide-react";
import { DockBreak, DockButton, DockZoom, PaneDock } from "@/ui/workbench/listPane/PaneDock";
import type { ReviewTools } from "./review/reviewTypes";

const REVIEW_LEAST = 0.6;
const REVIEW_MOST = 1.6;
const NAMES = { image: "Tools for the picture", html: "Tools for the page", pdf: "Tools for the PDF" } as const;

/** A picture that is looked at. `onNote` is absent where nothing can be noted. */
export function PictureDock({ percent, onSmaller, onLarger, onFit, onNote, children }: Parameters<typeof DockZoom>[0] & { onNote?: () => void; children?: ReactNode }) {
  return (
    <PaneDock label={NAMES.image}>
      {onNote ? (
        <>
          <DockButton icon={Hand} label="Look" aria-pressed />
          <DockButton icon={MessageSquare} label="Note" aria-pressed={false} onClick={onNote} />
          <DockBreak />
        </>
      ) : null}
      <DockZoom percent={percent} onSmaller={onSmaller} onLarger={onLarger} onFit={onFit} />
      {children}
    </PaneDock>
  );
}

/** A web page that is looked at. */
export function PageDock({ phone, onPhone, onNote }: { phone: boolean; onPhone: (phone: boolean) => void; onNote?: () => void }) {
  return (
    <PaneDock label={NAMES.html}>
      {onNote ? (
        <>
          <DockButton icon={Hand} label="Look" aria-pressed />
          <DockButton icon={MessageSquare} label="Note on an element" aria-pressed={false} onClick={onNote} />
          <DockBreak />
        </>
      ) : null}
      <DockButton icon={Monitor} label="Desktop" aria-pressed={!phone} onClick={() => onPhone(false)} />
      <DockButton icon={Smartphone} label="Phone" aria-pressed={phone} onClick={() => onPhone(true)} />
    </PaneDock>
  );
}

/** The same place while notes are made: the review's tools, and Look leaves them. */
export function ReviewDock({ tools, onLook }: { tools: ReviewTools; onLook: () => void }) {
  const { kind, tool, choose, zoom, zoomTo, versions, version, show, busy } = tools;
  const step = (by: number) => {
    const next = Math.round((zoom + by) * 10) / 10;
    return busy || next < REVIEW_LEAST || next > REVIEW_MOST ? null : () => zoomTo(next);
  };
  return (
    <PaneDock label={NAMES[kind]}>
      <DockButton icon={Hand} label="Look" aria-pressed={false} onClick={onLook} />
      <DockButton icon={MessageSquare} label={kind === "html" ? "Note on an element" : "Note"} aria-pressed={tool === "note"}
        title={kind === "image" ? "Drag a region (N)" : "Point at text or drag a region (N)"} onClick={() => choose("note")} />
      {kind === "image" ? null : (
        <DockButton icon={Type} label="Edit text" title="Edit text on the page (E)" aria-pressed={tool === "edit"} onClick={() => choose("edit")} />
      )}
      <DockBreak />
      <DockZoom percent={Math.round(zoom * 100)} onSmaller={step(-0.2)} onLarger={step(0.2)} onFit={() => { if (!busy) zoomTo(1); }} />
      {versions.length > 1 ? (
        <>
          <DockBreak />
          {versions.map(({ number, author }) => (
            <button key={number} type="button" className="pane-dock-size" aria-label={`Version ${number}`} aria-pressed={number === version}
              disabled={busy} title={number === 1 ? "The original" : `By ${author}`} onClick={() => show(number)}>v{number}</button>
          ))}
        </>
      ) : null}
    </PaneDock>
  );
}
