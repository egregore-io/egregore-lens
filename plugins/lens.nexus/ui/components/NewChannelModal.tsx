// New-channel modal — built on the Lens ModalDialog primitive, portaled to
// document.body (escapes the rail DOM) and centered. DS-aligned (beatrice):
// Obsidian Void, monochrome chrome, hairline borders not shadows, white
// primary CTA with black text, member pills as restrained monochrome chips
// with mono harness marks + status dots. No cardy SaaS styling, no brand hue.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ModalDialog } from "@/ui/design/patterns/frames";
import type { NexusUi } from "../runtime";
import { isLivePresence, visibleMembers } from "../model";
import { HarnessMark, Presence } from "../shared";
import type { ChannelMembershipSource } from "../store";

function hasTypedNameTakenReason(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  const direct = [record.code, record.reason, record.errorCode];
  if (direct.some((v) => v === "name_taken")) return true;
  const data = record.data;
  if (data && typeof data === "object") {
    const nested = data as Record<string, unknown>;
    if (nested.code === "name_taken" || nested.reason === "name_taken") return true;
  }
  return false;
}

/**
 * Normalizes channel-creation errors into user-facing copy, never leaking raw
 * Electron/Tauri IPC wrappers ("Error invoking remote method… 502…") and
 * placing ONLY verified channel-name conflicts directly on the name field (T-640).
 * Generic conflicts (e.g. membership changed, duplicate member selection) stay
 * on the form error with their actual explanation intact.
 */
export function formatNewChannelError(
  err: unknown,
  channelName?: string,
): { fieldError: string | null; formError: string | null } {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const stripped = raw
    .replace(/^Error invoking remote method\s+['"][^'"]+['"]:\s*/i, "")
    .replace(/^(?:Error|TypeError):\s*/i, "")
    .trim();
  const cleanName = (channelName ?? "").trim().replace(/^#+\s*/, "");

  const isDuplicateChannelName =
    hasTypedNameTakenReason(err) ||
    /\bname_taken\b/i.test(stripped) ||
    /\b(?:channel|thread)[_\s-]+(?:name[_\s-]+)?(?:already[_\s-]+)?(?:exists|taken)\b/i.test(stripped) ||
    /\b(?:a\s+)?(?:channel|thread)\s+named\s+#?[^\s]+\s+already exists\b/i.test(stripped) ||
    /\b(?:channel|thread)\b[^.\n]{0,40}\balready exists\b/i.test(stripped);

  if (isDuplicateChannelName && cleanName) {
    return {
      fieldError: `A channel named #${cleanName} already exists`,
      formError: null,
    };
  }

  const withoutStatusPrefix = stripped
    .replace(
      /^(?:request failed|gateway error|gateway returned|http)\s*(?:\(\d{3}\)|\d{3})?:?\s*/i,
      "",
    )
    .replace(/\b(?:status(?:\s+code)?|http)\s*\d{3}\b[:\s-]*/gi, "")
    .replace(
      /^\d{3}\s+(?:bad gateway|internal server error|service unavailable|conflict)[:\s-]*/i,
      "",
    )
    .trim();

  if (
    !withoutStatusPrefix ||
    /^\d{3}(?:\s+bad gateway|\s+internal server error|\s+service unavailable)?$/i.test(
      withoutStatusPrefix,
    ) ||
    /error invoking remote method/i.test(withoutStatusPrefix)
  ) {
    return {
      fieldError: null,
      formError: "Could not complete request. Please try again.",
    };
  }

  return {
    fieldError: null,
    formError: withoutStatusPrefix,
  };
}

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
  const [fieldError, setFieldError] = useState<{ forName: string; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Captured form callbacks and pending batch writes belong to this opening.
  const opening = useMemo(() => ({ active: open, submitting: false }), [open]);
  useLayoutEffect(() => {
    opening.active = open;
    return () => { opening.active = false; };
  }, [opening, open]);
  const clean = name.trim().replace(/^#+\s*/, "");
  const cleanRef = useRef(clean);
  cleanRef.current = clean;
  // Bind field errors strictly to the normalized channel name they were produced for.
  const activeFieldError =
    fieldError && fieldError.forName === clean ? fieldError.message : null;

  useEffect(() => {
    if (open) {
      if (initialSelected) setSelected(new Set([initialSelected]));
    } else {
      setName("");
      setQuery("");
      setSearchOpen(false);
      setSelected(new Set());
      setFieldError(null);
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
    setFieldError(null);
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
    const submittedName = clean;
    opening.submitting = true;
    setCreating(true);
    setFieldError(null);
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
        await onCreate(submittedName, selectedMembers);
      } else if (ui) {
        await ui.createThread(submittedName, selectedMembers);
      }
      close();
    } catch (err) {
      if (!opening.active) return;
      opening.submitting = false;
      const formatted = formatNewChannelError(err, threadMemberMode ? undefined : submittedName);
      if (formatted.fieldError && !threadMemberMode) {
        // Ignore stale duplicate-name rejection if the user already edited the draft to another name.
        if (cleanRef.current === submittedName) {
          setFieldError({ forName: submittedName, message: formatted.fieldError });
        }
      } else {
        setFieldError(null);
      }
      setError(formatted.formError);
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
          <div className="nx-input" data-invalid={activeFieldError ? "true" : undefined}>
            <span className="nx-input-prefix">#</span>
            <input
              id="nx-new-channel-name"
              className="nx-input-field"
              autoFocus
              aria-invalid={activeFieldError ? true : undefined}
              aria-describedby={activeFieldError ? "nx-new-channel-name-error" : undefined}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (fieldError) setFieldError(null);
              }}
              placeholder="e.g. backend"
            />
          </div>
          {activeFieldError ? (
            <div
              id="nx-new-channel-name-error"
              className="nx-modal-error nx-field-error"
              role="alert"
            >
              {activeFieldError}
            </div>
          ) : null}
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
            {/* A button that opens search — not an always-on field (Earl). */}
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

      {error ? (
        <div className="nx-modal-error" role="alert">
          {error}
        </div>
      ) : null}
    </ModalDialog>,
    document.body,
  );
}
