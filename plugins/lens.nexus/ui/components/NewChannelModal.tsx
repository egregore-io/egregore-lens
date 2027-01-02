// New-channel modal — built on the Lens ModalDialog primitive, portaled to
// document.body (escapes the rail DOM) and centered. DS-aligned (reviewer):
// Obsidian Void, monochrome chrome, hairline borders not shadows, white
// primary CTA with black text, member pills as restrained monochrome chips
// with mono harness marks + status dots. No cardy SaaS styling, no brand hue.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { Button } from "@/ui/design/primitives/controls";
import type { NexusUi } from "../runtime";
import {
  isLivePresence,
  isUnreachablePresence,
  memberShortName,
  remoteNodeOf,
  visibleMembers,
} from "../model";
import { HarnessMark, Presence } from "../shared";
import type { ChannelMembershipSource } from "../store";

type ExtractedChannelError = {
  code: string | null;
  message: string | null;
  name: string | null;
};

function nonemptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeChannelName(value: string): string {
  return value.trim().replace(/^#+\s*/, "");
}

function extractChannelNameFromMessage(text: string): string {
  const match = text.match(/\b(?:channel|thread)\s+named\s+#?([^\s"'.:,;!?]+)/i);
  return match?.[1] ? normalizeChannelName(match[1]) : "";
}

function unwrapTransportWrappers(raw: string): string {
  let current = raw.trim();
  while (current) {
    const next = current
      .replace(/^Error invoking remote method\s+['"][^'"]+['"]:\s*/i, "")
      .replace(/^(?:Error|TypeError):\s*/i, "")
      .replace(/^nexus\.[a-z_]+(?:\([^)]*\))?:\s*/i, "")
      .replace(/^nexus gateway \d{3} on \/[^\s:]*:\s*/i, "")
      .trim();
    if (next === current) break;
    current = next;
  }
  return current;
}

function extractObjectErrorDetail(err: unknown): ExtractedChannelError {
  if (!err || typeof err !== "object") {
    return { code: null, message: null, name: null };
  }
  const record = err as Record<string, unknown>;
  const errorObj =
    record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : null;
  const dataObj =
    record.data && typeof record.data === "object" && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : null;

  const code =
    nonemptyString(errorObj?.code) ??
    nonemptyString(dataObj?.code) ??
    nonemptyString(dataObj?.reason) ??
    nonemptyString(record.code) ??
    nonemptyString(record.reason) ??
    nonemptyString(record.errorCode);
  const name =
    nonemptyString(errorObj?.name) ??
    nonemptyString(dataObj?.name) ??
    nonemptyString(record.channelName) ??
    nonemptyString(record.threadName);
  const message =
    nonemptyString(errorObj?.message) ??
    nonemptyString(dataObj?.message) ??
    (err instanceof Error ? nonemptyString(err.message) : nonemptyString(record.message));

  return { code, message, name };
}

function parseEmbeddedGatewayJson(text: string): ExtractedChannelError | null {
  const braceIndex = text.indexOf("{");
  if (braceIndex < 0) return null;
  const candidate = text.slice(braceIndex).trim();
  if (!candidate.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const nested =
      record.error && typeof record.error === "object" && !Array.isArray(record.error)
        ? (record.error as Record<string, unknown>)
        : record;
    const code = nonemptyString(nested.code);
    const message = nonemptyString(nested.message);
    const name = nonemptyString(nested.name);
    if (!code && !message && !name) return null;
    return { code, message, name };
  } catch {
    return null;
  }
}

function cleanStatusMessage(text: string): string {
  const withoutStatusPrefix = text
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
    /^\d{3}(?:\s+bad gateway|\s+internal server error|\s+service unavailable|\s+conflict)?$/i.test(
      withoutStatusPrefix,
    ) ||
    /error invoking remote method/i.test(withoutStatusPrefix) ||
    /^nexus gateway \d{3}\b/i.test(withoutStatusPrefix)
  ) {
    return "Could not complete request. Please try again.";
  }

  return withoutStatusPrefix;
}

/**
 * Normalizes channel-creation and channel-rename errors into user-facing copy,
 * never leaking raw Electron/Tauri IPC wrappers ("Error invoking remote method… 502…")
 * or Gateway JSON envelopes, and placing ONLY verified channel-name conflicts
 * directly on the name field. Generic conflicts (e.g. `code: "conflict"`,
 * expectedThreadId mismatch, duplicate member selection) stay on the form error
 * with their actual explanation intact.
 */
export function formatNewChannelError(
  err: unknown,
  channelName?: string,
): { fieldError: string | null; formError: string | null } {
  const objectDetail = extractObjectErrorDetail(err);
  const raw = err instanceof Error ? err.message : objectDetail.message ?? String(err ?? "");
  const unwrapped = unwrapTransportWrappers(raw);
  const jsonDetail = parseEmbeddedGatewayJson(unwrapped);

  const explicitCode = objectDetail.code ?? jsonDetail?.code ?? null;
  const cleanName = normalizeChannelName(
    objectDetail.name ?? jsonDetail?.name ?? channelName ?? "",
  );
  const effectiveText = unwrapTransportWrappers(
    jsonDetail?.message ?? objectDetail.message ?? unwrapped,
  );

  if (explicitCode === "name_taken") {
    const resolvedName = cleanName || extractChannelNameFromMessage(effectiveText);
    return {
      fieldError: resolvedName
        ? `A channel named #${resolvedName} already exists`
        : effectiveText || "A channel with that name already exists",
      formError: null,
    };
  }

  if (explicitCode !== null) {
    return {
      fieldError: null,
      formError: cleanStatusMessage(effectiveText),
    };
  }

  const isDuplicateChannelName =
    /\bname_taken\b/i.test(effectiveText) ||
    /\b(?:channel|thread)[_\s-]+(?:name[_\s-]+)?(?:already[_\s-]+)?(?:exists|taken)\b/i.test(
      effectiveText,
    ) ||
    /\b(?:a\s+)?(?:channel|thread)\s+named\s+#?[^\s]+\s+already exists\b/i.test(
      effectiveText,
    ) ||
    /\b(?:channel|thread)\b[^.\n]{0,40}\balready exists\b/i.test(effectiveText);

  if (isDuplicateChannelName) {
    const resolvedName = cleanName || extractChannelNameFromMessage(effectiveText);
    if (resolvedName) {
      return {
        fieldError: `A channel named #${resolvedName} already exists`,
        formError: null,
      };
    }
  }

  return {
    fieldError: null,
    formError: cleanStatusMessage(effectiveText),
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
  const searchButtonRef = useRef<HTMLButtonElement>(null);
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

  const selectedRemoteNodes = useMemo(() => {
    if (removeMembersMode || selected.size === 0) return [];
    const nodes = new Set<string>();
    for (const member of members) {
      if (!selected.has(member.name)) continue;
      const node = remoteNodeOf(member);
      if (node) nodes.add(node);
    }
    return [...nodes].sort();
  }, [members, removeMembersMode, selected]);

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
      bodyClassName="nx-dialog-form"
      formProps={{ onSubmit: onFormSubmit }}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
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
          </Button>
        </>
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
              className="lens-dialog-error nx-field-error"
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
            {/* A button that opens search — not an always-on field (Operator). */}
            <button
              ref={searchButtonRef}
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
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (query) {
                    setQuery("");
                  } else {
                    setSearchOpen(false);
                    searchButtonRef.current?.focus();
                  }
                }}
                placeholder="Search people"
                aria-label="Search people"
              />
            </div>
          ) : null}
          {/* A scannable LIST of people, one row each — click a row to toggle.
              Not a pill blob; the toggle just changes color, no text morph. */}
          <div className="nx-people-list" role="listbox" aria-label="People">
            {candidates.length === 0 ? (
              <span className="nx-people-empty">
                {query.trim()
                  ? `No people match “${query.trim()}”.`
                  : addMembersMode
                    ? "Everyone is already in this channel."
                    : "No people available."}
              </span>
            ) : null}
            {candidates.map((member) => {
              const on = selected.has(member.name);
              const remoteNode = remoteNodeOf(member);
              const unreachable = isUnreachablePresence(member.presence);
              const blockedUnreachable = !removeMembersMode && unreachable;
              return (
                <button
                  type="button"
                  key={`${remoteNode ? `remote:${remoteNode}:` : ""}${member.agentId ?? member.sessionId}:${member.name}`}
                  className="nx-person-row"
                  aria-label={member.name}
                  data-on={on}
                  data-unreachable={unreachable ? "true" : undefined}
                  role="option"
                  aria-selected={on}
                  disabled={blockedUnreachable}
                  title={
                    blockedUnreachable
                      ? `Remote node ${remoteNode ?? ""} is unreachable — reconnect the link to add this agent`
                      : member.name
                  }
                  onClick={() => {
                    if (!blockedUnreachable) toggle(member.name);
                  }}
                >
                  <span className="nx-person-check" aria-hidden="true" />
                  <HarnessMark kind={member.agent} />
                  <span className="nx-person-name">
                    {remoteNode ? (
                      <>
                        {memberShortName(member)}
                        <span
                          className="nx-at-machine"
                          data-testid="nexus-node-badge"
                        >
                          @{remoteNode}
                        </span>
                      </>
                    ) : (
                      member.name
                    )}
                  </span>
                  {unreachable ? (
                    <span className="nx-unreachable-pill">Unreachable</span>
                  ) : null}
                  <Presence
                    on={isLivePresence(member.presence)}
                    presence={member.presence}
                  />
                </button>
              );
            })}
          </div>
          {selectedRemoteNodes.length > 0 ? (
            <div
              className="nx-links-note"
              role="status"
              data-testid="nexus-channel-share-notice"
            >
              <span>
                Adding{" "}
                {selectedRemoteNodes.length === 1
                  ? `a remote agent from ${selectedRemoteNodes[0]} shares #${threadName || clean || "this channel"} with ${selectedRemoteNodes[0]}.`
                  : `remote agents shares #${threadName || clean || "this channel"} with ${selectedRemoteNodes.join(", ")}.`}
              </span>
            </div>
          ) : null}
        </>
      ) : null}

      {error ? (
        <div className="lens-dialog-error" role="alert">
          {error}
        </div>
      ) : null}
    </ModalDialog>,
    document.body,
  );
}
