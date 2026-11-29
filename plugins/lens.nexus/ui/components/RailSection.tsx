// The Nexus rail section — flat sections (Channels · Agents) filling the ⬡
// domain panel of the collapsible-spine rail (Earl 2026-07-05). The spine icon
// IS the "Nexus" grouping, so the old chevron folds are gone: both sections
// are always open and scroll INDEPENDENTLY (threads and agents get their own
// scrollbar), splitting the full panel height. Until canonical project runtime
// links are passed into this rail contribution, channels stay in the truthful
// global group. Each Agent row opens the agent's SESSION (the operator's direct
// line; there are no DMs).
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEventHandler,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Funnel, Mail, Repeat2 } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays";
import { ConfirmDialog } from "@/ui/design/patterns/frames";
import { NewAgentModal } from "./NewAgentModal";
import { NewChannelModal } from "./NewChannelModal";
import { useNexusSnapshot } from "../hooks";
import { PeekFor } from "@/ui/features/references/chips/kindChips";
import type { ReferenceScope as ReferenceScopeValue } from "@/ui/features/references/references";
import type { NexusUi } from "../runtime";
import {
  DEFAULT_AGENT_RAIL_FILTER,
  agentActivityLine,
  filterAndSortMembers,
  groupUnlinkedThreads,
  isLivePresence,
  resolveAgentLiveSubagents,
  runtimeForMember,
  shortSession,
  visibleMembers,
  type AgentRailFilter,
  type NexusMember,
  type NexusSubagent,
} from "../model";
import { SubagentListPopover } from "@/ui/features/subagents";
import { Identicon } from "../identicon";
import { AgentWaitingMark, Presence } from "../shared";
import { agentAttentionEndpoint, laneWaitingCount, subscribeLaneAttention, useLaneWaitingCount } from "../laneAttention";
import {
  countWaitingMessagesDuringCompaction,
  type NexusCompactionEpisode,
} from "../sessionStreamStore";
import {
  compactingTooltip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
  waitingMessagesTooltip,
} from "./CompactingStrip";

const NOOP_SUBSCRIBE = () => () => {};

const FILTER_KEY = "rail.agentFilter";
type ChannelMenu = { name: string; x: number; y: number } | null;
type FilterMenu = { x: number; y: number } | null;
type RenameState = {
  name: string;
  value: string;
  busy: boolean;
  error: string | null;
} | null;
type AgentRenameState = {
  source: string;
  name: string;
  value: string;
  busy: boolean;
  error: string | null;
} | null;
type AgentLifecycleState = {
  action: "kill" | "delete";
  source: string;
  name: string;
  busy: boolean;
  error: string | null;
} | null;
type DeleteState = {
  name: string;
  busy: boolean;
  error: string | null;
} | null;

export function makeRailSection(ui: NexusUi) {
  return function NexusRailSection() {
    const snapshot = useNexusSnapshot(ui.store);
    const offline = Boolean(snapshot.gatewayOffline);
    const streamSubscribe = ui.sessionStream?.subscribe ?? NOOP_SUBSCRIBE;
    const streamVersionRef = useRef(0);
    useSyncExternalStore(
      useCallback(
        (onStoreChange: () => void) =>
          streamSubscribe(() => {
            streamVersionRef.current += 1;
            onStoreChange();
          }),
        [streamSubscribe],
      ),
      () => streamVersionRef.current,
      () => 0,
    );
    // Rows peek at their agent or channel on the connected Gateway (Earl: every chip peeks).
    const peekGateway = snapshot.status?.connected === true ? snapshot.status.gatewayUrl ?? null : null;
    const peekScope = useMemo<ReferenceScopeValue | null>(() => (peekGateway ? { gateway: peekGateway } : null), [peekGateway]);
    const [modalOpen, setModalOpen] = useState(false);
    const [launchOpen, setLaunchOpen] = useState(false);
    const [filterMenu, setFilterMenu] = useState<FilterMenu>(null);
    const [channelMenu, setChannelMenu] = useState<ChannelMenu>(null);
    const [, setArchiveRevision] = useState(0);
    const [editingChannel, setEditingChannel] = useState<string | null>(null);
    const [renaming, setRenaming] = useState<RenameState>(null);
    const [agentRenaming, setAgentRenaming] = useState<AgentRenameState>(null);
    const [agentLifecycle, setAgentLifecycle] =
      useState<AgentLifecycleState>(null);
    const [deleting, setDeleting] = useState<DeleteState>(null);
    const renameDone = useRef(false);
    const agentRenameDone = useRef(false);
    const agentLifecycleBusy = useRef(false);
    const [filter, setFilter] = useState<AgentRailFilter>(() => ({
      ...DEFAULT_AGENT_RAIL_FILTER,
      ...ui.ctx.storage.get<Partial<AgentRailFilter>>(FILTER_KEY, {}),
    }));
    useEffect(() => {
      if (!snapshot.status) void ui.store.refresh();
    }, []);

    useEffect(() => {
      if (!offline) return;
      setModalOpen(false);
      setLaunchOpen(false);
      setChannelMenu(null);
      setEditingChannel(null);
      setRenaming(null);
      setAgentRenaming(null);
      setAgentLifecycle(null);
      setDeleting(null);
    }, [offline]);

    useEffect(
      () => ui.onArchiveChange(() => setArchiveRevision((value) => value + 1)),
      [ui],
    );

    useEffect(() => {
      const closeMenus = (event: MouseEvent) => {
        const target = event.target;
        if (
          target instanceof Element &&
          target.closest(".nx-menu, .nx-agentfilter-btn, .nx-chan-row")
        ) {
          return;
        }
        setChannelMenu(null);
        setFilterMenu(null);
      };
      const closeOnEscape = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          setChannelMenu(null);
          setFilterMenu(null);
        }
      };
      document.addEventListener("mousedown", closeMenus);
      document.addEventListener("keydown", closeOnEscape);
      return () => {
        document.removeEventListener("mousedown", closeMenus);
        document.removeEventListener("keydown", closeOnEscape);
      };
    }, []);

    const updateFilter = (patch: Partial<AgentRailFilter>) => {
      setFilter((prev) => {
        const next = { ...prev, ...patch };
        void ui.ctx.storage.set(FILTER_KEY, next);
        return next;
      });
    };
    const commitRename = async () => {
      if (offline || !renaming || renaming.busy || renameDone.current) return;
      renameDone.current = true;
      const next = renaming.value.trim().replace(/^#+\s*/, "") || renaming.name;
      if (next === renaming.name) {
        setRenaming(null);
        return;
      }
      setRenaming({ ...renaming, value: next, busy: true, error: null });
      try {
        const renamed = await ui.renameThread(renaming.name, next);
        if (renamed) setRenaming(null);
      } catch (error) {
        renameDone.current = false;
        setRenaming({
          ...renaming,
          value: next,
          busy: false,
          error: errorMessage(error),
        });
      }
    };
    const commitAgentRename = async () => {
      if (offline || !agentRenaming || agentRenaming.busy || agentRenameDone.current) {
        return;
      }
      agentRenameDone.current = true;
      const next = agentRenaming.value.trim() || agentRenaming.name;
      if (next === agentRenaming.name) {
        setAgentRenaming(null);
        return;
      }
      setAgentRenaming({
        ...agentRenaming,
        value: next,
        busy: true,
        error: null,
      });
      try {
        const renamed = await ui.renameAgent(
          agentRenaming.source,
          agentRenaming.name,
          next,
        );
        if (renamed) setAgentRenaming(null);
      } catch (error) {
        agentRenameDone.current = false;
        setAgentRenaming({
          ...agentRenaming,
          value: next,
          busy: false,
          error: errorMessage(error),
        });
      }
    };
    const commitAgentLifecycle = async () => {
      if (
        !agentLifecycle ||
        agentLifecycle.busy ||
        agentLifecycleBusy.current
      ) {
        return;
      }
      agentLifecycleBusy.current = true;
      const pending = { ...agentLifecycle, busy: true, error: null };
      setAgentLifecycle(pending);
      try {
        if (pending.action === "kill") {
          await ui.killAgent(pending.source);
        } else {
          await ui.deleteAgent(pending.source, pending.name);
        }
        setAgentLifecycle(null);
      } catch (error) {
        agentLifecycleBusy.current = false;
        setAgentLifecycle({
          ...pending,
          busy: false,
          error: errorMessage(error),
        });
      }
    };

    const members = visibleMembers(snapshot.members);
    const filteredMembers = filterAndSortMembers(snapshot.members, filter);
    const waitingRequests = useSyncExternalStore(
      subscribeLaneAttention,
      () => offline ? 0 : members.reduce((count, member) => count + laneWaitingCount(agentAttentionEndpoint(peekGateway, member)), 0),
      () => 0,
    );
    const archivedThreadNames = ui.archivedThreadNames();
    const visibleThreads = snapshot.threads.filter(
      (thread) => !archivedThreadNames.has(thread.name),
    );
    const groups = groupUnlinkedThreads(visibleThreads);

    return (
      <div className="nx-rail-block" data-testid="nexus-rail">
        {/* Wire dashed ghost, pinned at the TOP of the rail like New chat
            (Earl 2026-07-10: "New agent should be on top like the one in
            the new chat"). */}
        <button
          type="button"
          className="nx-rail-newagent"
          data-testid="nexus-rail-new-agent"
          disabled={offline}
          onClick={() => setLaunchOpen(true)}
        >
          <span className="nx-rail-newagent-plus" aria-hidden="true">
            +
          </span>{" "}
          New agent
        </button>
        <button type="button" className="nx-rail-loops"
          onClick={() => ui.ctx.nav.openSurface("nexus", { view: "loops" }, { title: "Nexus" })}>
          <Repeat2 size={15} aria-hidden="true" /> All loops
        </button>
        <SectionHead
          label="Channels"
          count={visibleThreads.length}
          action={
            <>
              <button
                type="button"
                className="nx-rail-add"
                title="New channel"
                aria-label="New channel"
                disabled={offline}
                onClick={(event) => {
                  event.stopPropagation();
                  setModalOpen(true);
                }}
              >
                +
              </button>
            </>
          }
        />
        <NewChannelModal
          ui={ui}
          open={!offline && modalOpen}
          onClose={() => setModalOpen(false)}
          members={members}
        />
        <div className="nx-rail-section-body">
          <div className="nx-rail-scroll">
            {[...groups.entries()].map(([project, threads]) => (
              <div key={project}>
                <div className="nx-rail-glabel nx-rail-sublabel">
                  {project}
                  <span className="nx-count">{threads.length}</span>
                </div>
                {threads.map((thread) => (
                  <ChannelRow
                    key={thread.name}
                    name={thread.name}
                    peekScope={peekScope}
                    memberCount={thread.members.length}
                    renaming={offline ? null : renaming}
                    onOpen={() => ui.openConversation("thread", thread.name)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      if (offline) return;
                      setFilterMenu(null);
                      setChannelMenu({
                        name: thread.name,
                        x: event.clientX,
                        y: event.clientY,
                      });
                    }}
                    onRenameValue={(value) => {
                      if (renaming?.name === thread.name) {
                        setRenaming({ ...renaming, value });
                      }
                    }}
                    onRenameKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void commitRename();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        renameDone.current = true;
                        setRenaming(null);
                      }
                    }}
                    onRenameBlur={() => {
                      void commitRename();
                    }}
                  />
                ))}
              </div>
            ))}
            {groups.size === 0 ? (
              <div className="nx-rail-empty">No channels yet.</div>
            ) : null}
          </div>
        </div>

        <SectionHead
          label="Agents"
          waitingRequests={waitingRequests}
          action={
            <>
              <button
                type="button"
                className="nx-rail-add"
                title="New agent"
                aria-label="New agent"
                disabled={offline}
                onClick={(event) => {
                  event.stopPropagation();
                  setLaunchOpen(true);
                }}
              >
                +
              </button>
              <span className="nx-count">
                {filteredMembers.length}/{members.length}
              </span>
              <span className="nx-rail-filter-wrap">
                <button
                  type="button"
                  className="nx-agentfilter-btn"
                  title="Filter agents"
                  aria-label="Filter agents"
                  aria-expanded={filterMenu !== null}
                  data-on={
                    filter.harness !== "all" ||
                    filter.presence !== "all" ||
                    filter.sort !== "az"
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    setChannelMenu(null);
                    const rect = event.currentTarget.getBoundingClientRect();
                    setFilterMenu((open) =>
                      open ? null : { x: rect.left, y: rect.bottom + 6 },
                    );
                  }}
                >
                  <Funnel size={13} aria-hidden="true" />
                </button>
                {filterMenu ? (
                  <AgentFilterMenu
                    filter={filter}
                    menu={filterMenu}
                    onChange={updateFilter}
                  />
                ) : null}
              </span>
            </>
          }
        />
        <div className="nx-rail-section-body">
          <div className="nx-rail-scroll">
            {filteredMembers.map((member) => {
              const runtime = findExactRuntimeForMember(
                snapshot.runtimes,
                member,
              );
              const compactionLive = isRuntimeCompactionLive({
                gatewayOffline: offline,
                connected: snapshot.status?.connected !== false,
                memberPresence: member.presence,
                runtime,
              });
              const laneKey =
                compactionLive &&
                ui.sessionStream &&
                typeof ui.sessionLaneKey === "function"
                  ? ui.sessionLaneKey(
                      member.name,
                      member.agentId && member.sessionId
                        ? {
                            agentId: member.agentId,
                            sessionId: member.sessionId,
                          }
                        : undefined,
                    )
                  : null;
              const laneStream = laneKey
                ? ui.sessionStream.getSnapshot(laneKey)
                : null;
              const activeCompaction = compactionLive
                ? (laneStream?.compaction.active ?? null)
                : null;
              const waitingCount =
                laneKey && laneStream && activeCompaction
                  ? countWaitingMessagesDuringCompaction(laneStream, (id) =>
                      ui.sessionStream.isQueueCommandDismissed(laneKey, id),
                    )
                  : 0;
              const subagents =
                offline || !isLivePresence(member.presence)
                  ? []
                  : resolveAgentLiveSubagents({
                      runtime: runtimeForMember(member, snapshot.runtimes),
                      member,
                    });
              return (
              <AgentRow
                key={`${member.agentId ?? "agent"}:${member.sessionId}`}
                member={member}
                peekScope={peekScope}
                readOnly={offline}
                compaction={activeCompaction}
                waitingCount={waitingCount}
                subagents={subagents}
                renaming={offline ? null : agentRenaming}
                onOpen={() =>
                  ui.openAgentSession(member.name, {
                    agentId: member.agentId ?? "",
                    sessionId: member.sessionId,
                  })
                }
                onRename={() => {
                  agentRenameDone.current = false;
                  setAgentRenaming({
                    source: member.agentId ?? member.sessionId,
                    name: member.name,
                    value: member.name,
                    busy: false,
                    error: null,
                  });
                }}
                onKill={() => {
                  agentLifecycleBusy.current = false;
                  setAgentLifecycle({
                    action: "kill",
                    source: member.agentId ?? member.name,
                    name: member.name,
                    busy: false,
                    error: null,
                  });
                }}
                onDelete={() => {
                  agentLifecycleBusy.current = false;
                  setAgentLifecycle({
                    action: "delete",
                    source: member.agentId ?? member.name,
                    name: member.name,
                    busy: false,
                    error: null,
                  });
                }}
                onRenameValue={(value) => {
                  if (agentRenaming?.name === member.name) {
                    setAgentRenaming({ ...agentRenaming, value });
                  }
                }}
                onRenameKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void commitAgentRename();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    agentRenameDone.current = true;
                    setAgentRenaming(null);
                  }
                }}
                onRenameBlur={() => void commitAgentRename()}
              />
              );
            })}
            {filteredMembers.length === 0 ? (
              <div className="nx-rail-empty">No agents match this filter.</div>
            ) : null}
          </div>
        </div>
        {!offline && launchOpen ? (
          <NewAgentModal
            ui={ui}
            onClose={() => setLaunchOpen(false)}
            onLaunched={(name) => {
              setLaunchOpen(false);
              ui.openAgentSession(name);
            }}
          />
        ) : null}
        {!offline && channelMenu ? (
          <ChannelContextMenu
            menu={channelMenu}
            onRename={() => {
              renameDone.current = false;
              setRenaming({
                name: channelMenu.name,
                value: channelMenu.name,
                busy: false,
                error: null,
              });
              setChannelMenu(null);
            }}
            onEdit={() => {
              setEditingChannel(channelMenu.name);
              setChannelMenu(null);
            }}
            onArchive={() => {
              const name = channelMenu.name;
              setChannelMenu(null);
              void ui.archiveThread(name);
            }}
            onDelete={() => {
              setDeleting({
                name: channelMenu.name,
                busy: false,
                error: null,
              });
              setChannelMenu(null);
            }}
          />
        ) : null}
        {!offline && deleting ? (
          <DeleteChannelModal
            ui={ui}
            state={deleting}
            onChange={setDeleting}
            onClose={() => setDeleting(null)}
          />
        ) : null}
        <AgentLifecycleDialog
          state={offline ? null : agentLifecycle}
          onCancel={() => {
            if (!agentLifecycle?.busy) {
              agentLifecycleBusy.current = false;
              setAgentLifecycle(null);
            }
          }}
          onConfirm={() => void commitAgentLifecycle()}
        />
        {!offline && editingChannel ? (
          <EditChannelModal
            ui={ui}
            name={editingChannel}
            members={
              snapshot.threads.find((thread) => thread.name === editingChannel)
                ?.members ?? []
            }
            onClose={() => setEditingChannel(null)}
          />
        ) : null}
      </div>
    );
  };
}

function DeleteChannelModal({
  ui,
  state,
  onChange,
  onClose,
}: {
  ui: NexusUi;
  state: Exclude<DeleteState, null>;
  onChange: (state: DeleteState) => void;
  onClose: () => void;
}) {
  const confirm = async () => {
    if (state.busy) return;
    onChange({ ...state, busy: true, error: null });
    try {
      await ui.deleteThread(state.name);
      onClose();
    } catch (error) {
      onChange({
        ...state,
        busy: false,
        error: errorMessage(error),
      });
    }
  };

  return (
    <div className="nx-modal-overlay">
      <div
        aria-labelledby="nx-delete-channel-title"
        aria-modal="true"
        className="nx-modal-panel lens-modal-panel"
        role="dialog"
      >
        <div className="nx-modal-titlebar">
          <h2 id="nx-delete-channel-title">Delete #{state.name}?</h2>
          <button
            type="button"
            className="nx-modal-x"
            aria-label="Close"
            disabled={state.busy}
            onClick={onClose}
          >
            x
          </button>
        </div>
        <p className="nx-delete-copy">
          This removes the channel through the Nexus gateway. The rail refreshes
          from the registry after the command completes.
        </p>
        {state.error ? (
          <div className="nx-modal-error">{state.error}</div>
        ) : null}
        <div className="nx-modal-actions">
          <button
            type="button"
            className="nx-btn nx-btn-ghost"
            disabled={state.busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="nx-btn nx-btn-danger"
            disabled={state.busy}
            onClick={() => void confirm()}
          >
            {state.busy ? "Deleting..." : "Delete channel"}
          </button>
        </div>
      </div>
    </div>
  );
}

function EditChannelModal({
  ui,
  name,
  members,
  onClose,
}: {
  ui: NexusUi;
  name: string;
  members: readonly string[];
  onClose: () => void;
}) {
  const [channelName, setChannelName] = useState(name);
  const [topic, setTopic] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void ui.threadDescription(name).then((description) => {
      if (!cancelled) setTopic(description);
    });
    return () => {
      cancelled = true;
    };
  }, [name, ui]);

  const save = async () => {
    if (saving) return;
    const nextName = channelName.trim().replace(/^#+\s*/, "") || name;
    setSaving(true);
    setError(null);
    try {
      const renamed =
        nextName !== name ? await ui.renameThread(name, nextName) : nextName;
      await ui.setThreadDescription(renamed ?? nextName, topic);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="nx-modal-overlay">
      <div className="nx-modal-panel lens-modal-panel">
        <div className="nx-modal-titlebar">
          <h2>Edit channel</h2>
          <button
            type="button"
            className="nx-modal-x"
            aria-label="Close"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <div>
          <label className="nx-field-label" htmlFor="nx-edit-channel-name">
            Name
          </label>
          <div className="nx-input">
            <span className="nx-input-prefix">#</span>
            <input
              id="nx-edit-channel-name"
              className="nx-input-field"
              value={channelName}
              onChange={(event) => setChannelName(event.target.value)}
            />
          </div>
        </div>
        <div>
          <label className="nx-field-label" htmlFor="nx-edit-channel-topic">
            Topic <span className="nx-field-optional">optional</span>
          </label>
          <div className="nx-input">
            <input
              id="nx-edit-channel-topic"
              className="nx-input-field"
              placeholder="What is this channel about?"
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
            />
          </div>
        </div>
        <div>
          <div className="nx-field-label">
            Members <span className="nx-field-optional">{members.length}</span>
          </div>
          <div className="nx-edit-members">
            {members.map((member) => (
              <span className="nx-chip" key={member}>
                <code>{member}</code>
              </span>
            ))}
          </div>
        </div>
        {error ? <div className="nx-modal-error">{error}</div> : null}
        <div className="nx-modal-actions">
          <button
            type="button"
            className="nx-hc-btn nx-hc-btn-ghost"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="nx-hc-btn nx-hc-btn-primary"
            disabled={saving}
            onClick={() => void save()}
          >
            Save changes
          </button>
        </div>
      </div>
    </div>
  );
}

function AgentRow({
  member,
  readOnly,
  peekScope = null,
  compaction = null,
  waitingCount = 0,
  subagents = [],
  renaming,
  onOpen,
  onRename,
  onKill,
  onDelete,
  onRenameValue,
  onRenameKeyDown,
  onRenameBlur,
}: {
  member: NexusMember;
  readOnly: boolean;
  /** The connected Gateway, so the row's peek reads this agent there. */
  peekScope?: ReferenceScopeValue | null;
  compaction?: NexusCompactionEpisode | null;
  waitingCount?: number;
  subagents?: readonly NexusSubagent[];
  renaming: AgentRenameState;
  onOpen: () => void;
  onRename: () => void;
  onKill: () => void;
  onDelete: () => void;
  onRenameValue: (value: string) => void;
  onRenameKeyDown: KeyboardEventHandler<HTMLInputElement>;
  onRenameBlur: () => void;
}) {
  const waitingRequests = useLaneWaitingCount(agentAttentionEndpoint(readOnly ? null : peekScope?.gateway, member));
  const waitingOnYou = waitingRequests > 0;
  if (renaming?.name === member.name) {
    return (
      <div className="nx-sess-row">
        <div className="nx-sess-open nx-agent-card-row nx-agent-rename-row">
          <span className="nx-agent-ident" aria-hidden="true">
            <Identicon name={member.name} />
          </span>
          <span className="nx-agent-rename-stack">
            <input
              autoFocus
              className="nx-rename-input"
              aria-label={`Rename ${member.name}`}
              value={renaming.value}
              disabled={renaming.busy}
              onChange={(event) => onRenameValue(event.target.value)}
              onKeyDown={onRenameKeyDown}
              onBlur={onRenameBlur}
            />
            {renaming.error ? (
              <span className="nx-rename-error" role="alert">
                {renaming.error}
              </span>
            ) : null}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="nx-sess-row">
      <ContextMenu>
        {/* Hovering an agent peeks at it (state, current work); click and the menu are unchanged. */}
        <PeekFor person={{ name: member.name, state: waitingOnYou ? "waiting on you" : member.presence }} scope={peekScope} anchor="row">
        <ContextMenuTrigger asChild>
          <button
            type="button"
            className="nx-sess-open nx-agent-card-row"
            title={peekScope ? undefined : `${member.name} · ${member.agent} · ${member.sessionId}`}
            onClick={onOpen}
          >
            <span className="nx-agent-ident-wrap">
              <span className="nx-agent-ident">
                <Identicon name={member.name} />
              </span>
              {waitingOnYou ? <span className="nx-agent-waiting-dot" aria-hidden="true" /> : null}
              {!readOnly && compaction ? (
                <span
                  className="nx-rail-compact-badge"
                  data-testid="nexus-rail-compacting-badge"
                  title={compactingTooltip(compaction.trigger)}
                >
                  <span className="nx-compact-spin-xs" aria-hidden="true" />
                </span>
              ) : null}
            </span>
            <span className="nx-sess-stack">
              <span className="nx-sess-title">
                {member.name}
                {!readOnly && waitingCount > 0 ? (
                  <span
                    className="nx-compact-wait nx-rail-compact-wait"
                    data-testid="nexus-rail-waiting-badge"
                    title={waitingMessagesTooltip(waitingCount)}
                  >
                    <Mail className="nx-compact-wait-icon" aria-hidden="true" />
                    <span>{waitingCount}</span>
                  </span>
                ) : null}
                {!readOnly && !waitingOnYou && <Presence on={isLivePresence(member.presence)} />}
              </span>
              <span className="nx-sess-sub">
                {member.agent} / {shortSession(member.sessionId)}
              </span>
              {!readOnly && member.currentWork?.trim() ? (
                <span className="nx-sess-activity">
                  {agentActivityLine(member)}
                </span>
              ) : null}
            </span>
            {waitingOnYou && <AgentWaitingMark count={waitingRequests} />}
          </button>
        </ContextMenuTrigger>
        </PeekFor>
        {!readOnly && <ContextMenuContent>
          <ContextMenuItem onSelect={onRename}>Rename agent</ContextMenuItem>
          <ContextMenuItem onSelect={onKill}>Kill runtime</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onSelect={onDelete}>
            Delete agent…
          </ContextMenuItem>
        </ContextMenuContent>}
      </ContextMenu>
      {!readOnly && subagents.length > 0 ? (
        <SubagentListPopover
          items={subagents}
          compactCountOnly
          triggerVariant="badge"
          triggerClassName="nx-rail-subagents-badge"
          align="end"
          side="right"
          stopPropagationOnTrigger
          testId={`nexus-rail-subagents-${member.name}`}
        />
      ) : null}
    </div>
  );
}

function AgentLifecycleDialog({
  state,
  onCancel,
  onConfirm,
}: {
  state: AgentLifecycleState;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!state) return null;
  const deleting = state.action === "delete";
  const description = deleting
    ? `This permanently removes ${state.name}'s daemon-owned identity. Durable PACT history is preserved.`
    : `This stops ${state.name}'s live process. Its durable identity and history stay available to resume.`;
  return createPortal(
    <ConfirmDialog
      open
      title={
        deleting ? `Delete ${state.name}?` : `Kill ${state.name}'s runtime?`
      }
      description={description}
      error={state.error ? `Nexus rejected the action: ${state.error}` : null}
      confirmLabel={deleting ? "Delete agent" : "Kill runtime"}
      confirmContent={
        state.busy ? (deleting ? "Deleting…" : "Killing…") : undefined
      }
      destructive
      busy={state.busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
    document.body,
  );
}

function ChannelRow({
  name,
  peekScope = null,
  memberCount,
  renaming,
  onOpen,
  onContextMenu,
  onRenameValue,
  onRenameKeyDown,
  onRenameBlur,
}: {
  name: string;
  /** The connected Gateway, so the row's peek reads this channel there. */
  peekScope?: ReferenceScopeValue | null;
  memberCount: number;
  renaming: RenameState;
  onOpen: () => void;
  onContextMenu: MouseEventHandler;
  onRenameValue: (value: string) => void;
  onRenameKeyDown: KeyboardEventHandler<HTMLInputElement>;
  onRenameBlur: () => void;
}) {
  if (renaming?.name === name) {
    return (
      <div className="nx-chan-row nx-chan-row-edit" data-nxv-ch={name}>
        <span className="nx-hash">#</span>
        <input
          autoFocus
          className="nx-rename-input"
          aria-label={`Rename ${name}`}
          value={renaming.value}
          disabled={renaming.busy}
          onChange={(event) => onRenameValue(event.target.value)}
          onKeyDown={onRenameKeyDown}
          onBlur={onRenameBlur}
        />
        {renaming.error ? (
          <span className="nx-rename-error" role="alert">
            {renaming.error}
          </span>
        ) : null}
      </div>
    );
  }
  // Hovering a channel peeks at its latest messages (Earl: every chip peeks); click still opens it.
  return (
    <PeekFor channel={name} scope={peekScope}>
      <button
        type="button"
        className="nx-chan-row"
        data-nxv-ch={name}
        onClick={onOpen}
        onContextMenu={onContextMenu}
      >
        <span className="nx-hash">#</span>
        <span className="nx-name">{name}</span>
        <span className="nx-rail-count">{memberCount}</span>
      </button>
    </PeekFor>
  );
}

function ChannelContextMenu({
  menu,
  onRename,
  onEdit,
  onArchive,
  onDelete,
}: {
  menu: Exclude<ChannelMenu, null>;
  onRename: () => void;
  onEdit: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const width = globalThis.window?.innerWidth ?? 1000;
  const height = globalThis.window?.innerHeight ?? 700;
  const left = Math.max(8, Math.min(menu.x, width - 188));
  const top = Math.max(8, Math.min(menu.y, height - 88));
  return (
    <div
      className="nx-menu"
      role="menu"
      style={{ left, top }}
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onRename}
      >
        Rename channel
      </button>
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onEdit}
      >
        Edit channel…
      </button>
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l"
        role="menuitem"
        onClick={onArchive}
      >
        Archive channel
      </button>
      <button
        type="button"
        className="nx-menu-item nx-menu-item-l nx-menu-item-danger"
        role="menuitem"
        onClick={onDelete}
      >
        Delete channel
      </button>
    </div>
  );
}

function AgentFilterMenu({
  filter,
  menu,
  onChange,
}: {
  filter: AgentRailFilter;
  menu: Exclude<FilterMenu, null>;
  onChange: (patch: Partial<AgentRailFilter>) => void;
}) {
  const width = globalThis.window?.innerWidth ?? 1000;
  const left = Math.max(8, Math.min(menu.x, width - 194));
  const top = Math.max(8, menu.y);
  return (
    <div
      className="nx-menu nx-filtermenu"
      role="menu"
      style={{ left, top }}
      onClick={(event) => event.stopPropagation()}
    >
      <FilterSegment label="Harness">
        {(["all", "codex", "claude", "opencode"] as const).map((value) => (
          <FilterOption
            key={value}
            label={value === "all" ? "All" : value}
            selected={filter.harness === value}
            onClick={() => onChange({ harness: value })}
          />
        ))}
      </FilterSegment>
      <FilterSegment label="Presence">
        {(["all", "online"] as const).map((value) => (
          <FilterOption
            key={value}
            label={value === "all" ? "All" : "Online"}
            selected={filter.presence === value}
            onClick={() => onChange({ presence: value })}
          />
        ))}
      </FilterSegment>
      <FilterSegment label="Sort">
        {(["az", "za"] as const).map((value) => (
          <FilterOption
            key={value}
            label={value === "az" ? "A–Z" : "Z–A"}
            selected={filter.sort === value}
            onClick={() => onChange({ sort: value })}
          />
        ))}
      </FilterSegment>
    </div>
  );
}

function FilterSegment({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <>
      <div className="nx-menu-head">{label}</div>
      <div className="nx-fm-seg">{children}</div>
    </>
  );
}

function FilterOption({
  label,
  selected,
  onClick,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="nx-fm-opt"
      role="menuitemradio"
      aria-checked={selected}
      data-on={selected}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function SectionHead({
  label,
  count,
  waitingRequests = 0,
  action,
}: {
  label: string;
  count?: number;
  waitingRequests?: number;
  action?: ReactNode;
}) {
  return (
    <div className="nx-rail-glabel">
      <span className="nx-fold-label">{label}</span>
      {count !== undefined ? <span className="nx-count">{count}</span> : null}
      {waitingRequests > 0 && (
        <span className="nx-agent-waiting-total" role="img" aria-label={`${waitingRequests} waiting ${waitingRequests === 1 ? "request" : "requests"}`}>
          {waitingRequests}
        </span>
      )}
      <span className="nx-rail-glabel-actions">{action}</span>
    </div>
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Action failed";
}
