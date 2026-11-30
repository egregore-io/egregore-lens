// New-channel modal — built on the Lens ModalDialog primitive, portaled to
// document.body (escapes the rail DOM) and centered. DS-aligned (beatrice):
// Obsidian Void, monochrome chrome, hairline borders not shadows, white
// primary CTA with black text, member pills as restrained monochrome chips
// with mono harness marks + status dots. No cardy SaaS styling, no brand hue.
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ModalDialog } from "@/ui/design/patterns/frames";
import type { NexusUi } from "../runtime";
import { isLivePresence, visibleMembers } from "../model";
import { HarnessMark, Presence } from "../shared";
import type { ChannelMembershipSource } from "../store";

export function NewChannelModal({
  ui,
  open,
  onClose,
  members,
  mode = "create",
  threadName,
  membershipSource,
  rosterPending = false,
  existingMembers = [],
  initialSelected = null,
  returnFocusTo,
  onCreate,
}: {
  ui?: Pick<NexusUi, "createThread" | "addThreadMember" | "removeThreadMember">;
  open: boolean;
  onClose: () => void;
  members: ReturnType<typeof visibleMembers>;
  mode?: "create" | "add-members" | "remove-members";
  threadName?: string;
  membershipSource?: ChannelMembershipSource;
  rosterPending?: boolean;
  existingMembers?: readonly string[];
  /** Opened from one member's Remove: that member starts selected. */
  initialSelected?: string | null;
  returnFocusTo?: HTMLElement | null;
  /** Optional custom create handler (e.g. create + link to a project). */
  onCreate?: (name: string, members: string[]) => Promise<void>;
}) {
  const addMembersMode = mode === "add-members";
  const removeMembersMode = mode === "remove-members";
  const threadMemberMode = addMembersMode || removeMembersMode;
  const [name, setName] = useState("");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Captured form callbacks and pending batch writes belong to this opening.
  const opening = useMemo(() => ({ active: open, submitting: false }), [open]);
  useLayoutEffect(() => {
    opening.active = open;
    return () => { opening.active = false; };
  }, [opening, open]);
  const clean = name.trim().replace(/^#+\s*/, "");

  useEffect(() => {
    if (open) {
      if (initialSelected) setSelected(new Set([initialSelected]));
    } else {
      setName("");
      setQuery("");
      setSearchOpen(false);
      setSelected(new Set());
      setError(null);
      setCreating(false);
    }
  }, [open, initialSelected]);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    const existing = new Set(existingMembers);
    return [...members]
      .filter((m) => removeMembersMode || !existing.has(m.name))
      .filter((m) => !searchOpen || !q || m.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [members, query, searchOpen, existingMembers, removeMembersMode]);

  const reset = () => {
    setName("");
    setQuery("");
    setSearchOpen(false);
    setSelected(new Set());
    setError(null);
    setCreating(false);
  };
  const close = () => {
    if (!opening.active) return;
    opening.active = false;
    reset();
    onClose();
  };

  const toggle = (agentName: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(agentName)) next.delete(agentName);
      else next.add(agentName);
      return next;
    });

  const doSubmit = async () => {
    if (!opening.active || opening.submitting || rosterPending) return;
    const selectedMembers = [...selected];
    if (threadMemberMode && (!threadName || selectedMembers.length === 0)) {
      return;
    }
    if (!threadMemberMode && !clean) return;
    opening.submitting = true;
    setCreating(true);
    setError(null);
    try {
      if (threadMemberMode) {
        if (!ui) return;
        for (const member of selectedMembers) {
          if (!opening.active) return;
          if (addMembersMode) await ui.addThreadMember(threadName!, member, membershipSource);
          else await ui.removeThreadMember(threadName!, member, membershipSource);
        }
      } else if (onCreate) {
        await onCreate(clean, selectedMembers);
      } else if (ui) {
        await ui.createThread(clean, selectedMembers);
      }
      close();
    } catch (err) {
      if (!opening.active) return;
      opening.submitting = false;
      setError(err instanceof Error ? err.message : String(err));
      setCreating(false);
    }
  };
  const onFormSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void doSubmit();
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <ModalDialog
      title={
        addMembersMode
          ? "Add members"
          : removeMembersMode
            ? "Remove members"
            : "New channel"
      }
      onClose={close}
      returnFocusTo={returnFocusTo}
      closeOnOverlayMouseDown
      overlayClassName="nx-modal-overlay"
      panelClassName="nx-modal-panel"
      titlebarClassName="nx-modal-titlebar"
      formProps={{ onSubmit: onFormSubmit, onKeyDown: (event) => {
        if (threadMemberMode && event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          close();
        }
      } }}
      footer={
        <div className="nx-modal-actions">
          <button type="button" className="nx-btn nx-btn-ghost" onClick={close}>
            Cancel
          </button>
          {/* type="button" (not submit) so projects.css's layered-!important
              `.lens-modal-panel button[type=submit]` rule never matches it —
              our DS white primary wins cleanly. Enter still submits via the
              form's onSubmit. */}
          <button
            type="button"
            className="nx-btn nx-btn-primary"
            disabled={
              threadMemberMode
                ? rosterPending || selected.size === 0 || creating
                : !clean || creating
            }
            onClick={() => void doSubmit()}
          >
            {creating
              ? addMembersMode
                ? "Adding…"
                : removeMembersMode
                  ? "Removing…"
                  : "Creating…"
              : addMembersMode
                ? "Add members"
                : removeMembersMode
                  ? "Remove members"
                  : "Create channel"}
          </button>
        </div>
      }
    >
      {!threadMemberMode ? (
        <>
          <label className="nx-field-label" htmlFor="nx-new-channel-name">
            Channel name
          </label>
          <div className="nx-input">
            <span className="nx-input-prefix">#</span>
            <input
              id="nx-new-channel-name"
              className="nx-input-field"
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. backend"
            />
          </div>
        </>
      ) : null}

      {rosterPending ? <div role="status">Loading members…</div> : null}
      {members.length > 0 ? (
        <>
          <div className="nx-members-head">
            <span className="nx-field-label nx-members-label">
              {removeMembersMode ? "Remove members" : "Add members"}{" "}
              {!threadMemberMode ? (
                <span className="nx-field-optional">optional</span>
              ) : null}
              {selected.size > 0 ? (
                <span className="nx-field-count">{selected.size} selected</span>
              ) : null}
            </span>
            {/* A button that opens search — not an always-on field (Owner). */}
            <button
              type="button"
              className="nx-search-btn"
              data-on={searchOpen}
              aria-label={searchOpen ? "Close search" : "Search people"}
              aria-pressed={searchOpen}
              onClick={() => {
                setSearchOpen((v) => !v);
                if (searchOpen) setQuery("");
              }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 13 13"
                fill="none"
                aria-hidden="true"
              >
                <circle
                  cx="5.5"
                  cy="5.5"
                  r="3.6"
                  stroke="currentColor"
                  strokeWidth="1.3"
                />
                <path
                  d="M8.3 8.3L11 11"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
          {searchOpen ? (
            <div className="nx-input nx-search-input">
              <input
                className="nx-input-field"
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search people"
                aria-label="Search people"
              />
            </div>
          ) : null}
          {/* A scannable LIST of people, one row each — click a row to toggle.
              Not a pill blob; the toggle just changes color, no text morph. */}
          <div className="nx-people-list" role="listbox" aria-label="People">
            {candidates.length === 0 ? (
              <span className="nx-modal-empty">No people match “{query}”.</span>
            ) : null}
            {candidates.map((member) => {
              const on = selected.has(member.name);
              return (
                <button
                  type="button"
                  key={member.agentId ?? member.sessionId}
                  className="nx-person-row"
                  data-on={on}
                  role="option"
                  aria-selected={on}
                  onClick={() => toggle(member.name)}
                >
                  <span className="nx-person-check" aria-hidden="true" />
                  <HarnessMark kind={member.agent} />
                  <span className="nx-person-name">{member.name}</span>
                  <Presence on={isLivePresence(member.presence)} />
                </button>
              );
            })}
          </div>
        </>
      ) : null}

      {error ? <div className="nx-modal-error">{error}</div> : null}
    </ModalDialog>,
    document.body,
  );
}
