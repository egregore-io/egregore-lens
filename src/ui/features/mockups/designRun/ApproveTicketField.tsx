// T-1774: the Approve sheet's ticket. The preselected ticket shows as a chip with Change; the
// picker (search by ref or title words, likely first, open by newest, closed behind a toggle) is
// the fallback and stays one click away.
import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { filterTicketOptions } from "../ticketAutoPick";

export type ApproveTicketOption = {
  id: string;
  label: string;
  /** Defaults from label (`T-9 · Title`). */
  ref?: string;
  title?: string;
  group?: "likely" | "open" | "closed";
  reason?: string;
};

export type ApproveTicketPicker = {
  options: readonly ApproveTicketOption[];
  value: string | null;
  onChoose: (id: string) => void;
  /** Why the shown ticket was preselected (absent: chosen by hand or named by the link). */
  reason?: string | null;
};

function withParts(o: ApproveTicketOption) {
  const [head, ...tail] = o.label.split(" · ");
  return { ...o, ref: o.ref ?? head ?? o.id, title: o.title ?? tail.join(" · ") };
}

export function ApproveTicketField({ picker }: { picker: ApproveTicketPicker | undefined }) {
  const options = useMemo(() => (picker?.options ?? []).map(withParts), [picker?.options]);
  const chosen = picker?.value ? options.find((o) => o.id === picker.value) ?? null : null;
  // Open while changing, or while nothing is chosen (the fallback); a late preselect still shows as the chip.
  const [changing, setChanging] = useState(false);
  const open = changing || !chosen;
  const [query, setQuery] = useState("");
  const [showClosed, setShowClosed] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();

  const matches = filterTicketOptions(options, query);
  const closedCount = matches.filter((o) => o.group === "closed").length;
  const rows = showClosed ? matches : matches.filter((o) => o.group !== "closed");
  const current = Math.min(active, Math.max(0, rows.length - 1));

  const choose = (id: string) => {
    picker?.onChoose(id);
    setChanging(false);
    setQuery("");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!rows.length) return;
      setActive((current + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[current];
      if (row) choose(row.id);
    } else if (event.key === "Escape" && chosen) {
      // Esc closes the picker back to the chip; the sheet stays open.
      event.preventDefault();
      event.stopPropagation();
      setChanging(false);
      setQuery("");
    }
  };

  if (!options.length && !chosen) {
    return (
      <div className="dr-field dr-ticket">
        <span>Ticket</span>
        <input type="text" role="combobox" aria-label="Ticket" aria-expanded="false" disabled placeholder="No project tickets to link" />
      </div>
    );
  }
  if (chosen && !open) {
    return (
      <div className="dr-field dr-ticket">
        <span>Ticket</span>
        <div className="dr-ticket-chip" data-testid="approve-ticket-chip">
          <span className="dr-ticket-text">
            <b>{chosen.ref}</b> <span className="dr-clip">{chosen.title}</span>
            {picker?.reason ? <small>{picker.reason}</small> : null}
          </span>
          <button className="dr-b dr-btn" type="button" onClick={() => { setActive(0); setChanging(true); }}
            aria-label={`Change ticket (${chosen.ref})`}>Change</button>
        </div>
      </div>
    );
  }
  let lastGroup: string | undefined;
  const groupLabel = { likely: "Likely matches", open: "Open", closed: "Closed" } as const;
  return (
    <div className="dr-field dr-ticket">
      <span>Ticket</span>
      <input
        type="text" role="combobox" aria-label="Ticket" aria-expanded="true" aria-controls={listId}
        aria-autocomplete="list" autoComplete="off"
        aria-activedescendant={rows[current] ? `${listId}-${current}` : undefined}
        placeholder="Search by ref (1765) or title" value={query} autoFocus={Boolean(chosen)}
        onChange={(event) => { setQuery(event.target.value); setActive(0); }} onKeyDown={onKeyDown}
      />
      <div className="dr-ticket-list" role="listbox" id={listId} aria-label="Tickets">
        {rows.map((o, i) => {
          const heading = o.group && o.group !== lastGroup ? groupLabel[o.group] : null;
          lastGroup = o.group;
          return [
            heading ? <div key={`h-${o.group}`} className="dr-ticket-group" role="presentation">{heading}</div> : null,
            <div key={o.id} id={`${listId}-${i}`} role="option" aria-selected={i === current}
              className={`dr-ticket-row${i === current ? " is-active" : ""}${o.id === picker?.value ? " is-chosen" : ""}`}
              onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(i)} onClick={() => choose(o.id)}>
              <b>{o.ref}</b><span className="dr-clip">{o.title}</span>
              {o.reason ? <small>{o.reason}</small> : null}
            </div>,
          ];
        })}
        {!rows.length ? <div className="dr-ticket-empty">{query ? "No tickets match" : "No open tickets"}</div> : null}
      </div>
      {closedCount > 0 ? (
        <button className="dr-b dr-ticket-toggle" type="button" onClick={() => setShowClosed((v) => !v)}>
          {showClosed ? "Hide closed" : `Show closed (${closedCount})`}
        </button>
      ) : null}
    </div>
  );
}
