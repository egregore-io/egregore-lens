/**
 * Obsidian Deco chat header card (list view).
 *
 * Strictly presentational: takes only the chat identity (`target`) and
 * existing store handle (`ui`), reads all facts UP from shared per-kind
 * stores via `useChatHeaderCard`, and invokes separated commands from
 * `chatHeaderCardCommands`.
 */

import { Rings } from "@/ui/design/motion/Rings";
import { Swaps } from "@/ui/design/motion/Swaps";
import { type CSSProperties, type ReactNode, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  ChevronRight,
  FileText,
  FolderOpen,
  Inbox,
  KeyRound,
  ListChecks,
  Pencil,
  Pin,
  Search,
  SquareTerminal,
  Tickets,
  Users,
  X,
} from "lucide-react";
import {
  Identicon,
  identiconMark,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives";
import { useBriefButtonSeat } from "@/ui/workbench/frame/briefSeat";
import { useAgentMemberAndRuntime } from "./agentSessionSelectors";
import { isRemoteMember } from "./model";
import type { AgentChatTarget, ChatFileAction } from "./agentSessionFacts";
import {
  openChatAccount,
  openChatBrief,
  openChatFile,
  openChatInbox,
  openChatProfile,
  openChatTicket,
} from "./chatHeaderCardCommands";
import {
  CARD_SECTION_LABELS,
  filterCardFiles,
  filterCardTickets,
  formatAgentStatusLine,
  formatHelperElapsed,
  groupCardTickets,
  resolveEditorSections,
  type CardFileFilter,
} from "./chatHeaderCardModel";
import { FullnessWave } from "./FullnessWave";
import { AgentAccountSwitch } from "./AgentAccountSwitch";
import { InboxHeaderSlot } from "./inboxHeaderSlot";
import type { NexusUi } from "./runtime";
import { useChatHeaderCard } from "./useChatHeaderCard";
import "./chatHeaderCard.css";

type CardSubview = null | "files" | "tickets" | "helpers" | "edit" | "details";

export type ChatHeaderCardProps = {
  ui: NexusUi;
  target: AgentChatTarget;
  owner: string;
  frameKey?: string | null;
  details?: ReactNode;
  openBrief?: () => void;
  onOpenShell?: () => void;
};

const FILE_FILTER_OPTIONS: readonly Readonly<{ id: CardFileFilter; label: string }>[] = [
  { id: "all", label: "All" },
  { id: "created", label: "Made" },
  { id: "edited", label: "Changed" },
  { id: "read", label: "Read" },
];

const FILE_ACTION_LABELS: Readonly<Record<ChatFileAction, string>> = {
  created: "Made",
  edited: "Changed",
  read: "Read",
};

export function ChatHeaderCard({
  ui,
  target,
  owner,
  frameKey,
  details,
  openBrief,
  onOpenShell,
}: ChatHeaderCardProps) {
  const {
    agent,
    context,
    files,
    tickets,
    helpers,
    shell,
    preferences,
    summary,
    prefActions,
  } = useChatHeaderCard(ui, target, { frameKey });

  const [subview, setSubview] = useState<CardSubview>(null);
  const [query, setQuery] = useState("");
  const [fileFilter, setFileFilter] = useState<CardFileFilter>("all");

  const seat = useBriefButtonSeat();
  const boundBrief = seat?.surfaceId === owner ? seat : null;

  const setOpen = (next: boolean) => {
    prefActions.setExpanded(next);
    if (!next) {
      setSubview(null);
      setQuery("");
      setFileFilter("all");
    }
  };

  const closeIfUnpinned = () => {
    if (!preferences.pinned) setOpen(false);
  };

  const openSubview = (next: CardSubview) => {
    setSubview(next);
    setQuery("");
  };

  const triggerBrief = () => {
    if (boundBrief) boundBrief.onPress();
    else openChatBrief(ui, target, openBrief);
    closeIfUnpinned();
  };

  const triggerAgentPage = () => {
    if (agent.canOpenProfile) {
      openChatProfile(ui, target);
      closeIfUnpinned();
    } else if (details) {
      openSubview("details");
    }
  };

  const triggerHeaderName = () => {
    if (details) openSubview("details");
    else if (agent.canOpenProfile) {
      openChatProfile(ui, target);
      closeIfUnpinned();
    }
  };

  const filteredFiles = useMemo(
    () => (subview === "files" ? filterCardFiles(files, query, fileFilter) : []),
    [subview, files, query, fileFilter],
  );

  const groupedTickets = useMemo(() => {
    if (subview !== "tickets" || !tickets.available) return [];
    return groupCardTickets(filterCardTickets(tickets.items, query));
  }, [subview, tickets, query]);

  const editorRows = useMemo(
    () =>
      subview === "edit"
        ? resolveEditorSections(preferences.order, summary.offeredSections)
        : [],
    [subview, preferences.order, summary.offeredSections],
  );

  const { member } = useAgentMemberAndRuntime(ui, target);
  const accountMember = member?.agentId && !isRemoteMember(member) ? member : null;
  const [switchingAccount, setSwitchingAccount] = useState(false);

  const inboxCount =
    summary.inboxUnreadCount > 0 ? summary.inboxUnreadCount : summary.inboxCount;

  const agentColor = useMemo(
    () => identiconMark(agent.avatarSeed).color,
    [agent.avatarSeed],
  );
  // How full the chat is, from 0 to 1, also for a theme that draws it on the card itself.
  const fullness = context.kind === "observed" ? context.usedPercent : null;
  const cardStyle = useMemo(
    () => ({ "--nx-card-agent-color": agentColor, ...(fullness === null ? {} : { "--nx-card-fullness": Math.max(0, Math.min(100, fullness)) / 100 }) }) as CSSProperties,
    [agentColor, fullness],
  );
  const statusLine = formatAgentStatusLine(agent.status);

  return (
    <>
      <span hidden>
        <InboxHeaderSlot owner={owner} />
      </span>
      <Popover open={preferences.expanded} onOpenChange={setOpen} modal={false}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="lens-surface-frame-center-btn nx-tools-trigger nx-header-card-trigger"
            aria-label="Session tools"
            title="Session tools"
            aria-pressed={preferences.expanded}
          >
            <ListChecks aria-hidden="true" />
            {summary.helpersCount > 0 && (
              <em className="nx-header-card-badge">{summary.helpersCount}</em>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="nx-header-card"
          style={cardStyle}
          data-fullness={fullness === null ? undefined : context.kind === "observed" && context.warning ? "high" : "known"}
          side="bottom"
          align="end"
          sideOffset={8}
          collisionPadding={12}
          aria-label="Session tools"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            if (preferences.pinned) event.preventDefault();
          }}
        >
          {subview === "files" ? (
            <div className="nx-header-card-subview">
              <button
                type="button"
                className="nx-header-card-back"
                onClick={() => openSubview(null)}
              >
                <ArrowLeft aria-hidden="true" />
                Files
              </button>
              <label className="nx-header-card-find">
                <Search aria-hidden="true" />
                <input
                  type="text"
                  placeholder="Find a file"
                  aria-label="Find a file"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <div className="nx-header-card-segmented" role="group" aria-label="Filter files">
                {FILE_FILTER_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={fileFilter === option.id}
                    onClick={() => setFileFilter(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              {filteredFiles.length > 0 ? (
                filteredFiles.map((file) => (
                  <button
                    key={file.id}
                    type="button"
                    className="nx-header-card-file-row"
                    title={file.path}
                    onClick={() => {
                      openChatFile(file.path);
                      closeIfUnpinned();
                    }}
                  >
                    <FileText aria-hidden="true" />
                    <span>
                      <b>{file.name}</b>
                      <small>{FILE_ACTION_LABELS[file.action]}</small>
                    </span>
                  </button>
                ))
              ) : (
                <p className="nx-header-card-empty">
                  {files.length === 0 ? "Nothing in this turn." : "No file fits."}
                </p>
              )}
              <button
                type="button"
                className="nx-header-card-action-btn"
                onClick={triggerBrief}
              >
                Open in brief
              </button>
            </div>
          ) : subview === "tickets" && tickets.available ? (
            <div className="nx-header-card-subview">
              <button
                type="button"
                className="nx-header-card-back"
                onClick={() => openSubview(null)}
              >
                <ArrowLeft aria-hidden="true" />
                Tickets
              </button>
              <label className="nx-header-card-find">
                <Search aria-hidden="true" />
                <input
                  type="text"
                  placeholder="Find a ticket"
                  aria-label="Find a ticket"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              {tickets.status === "loading" ? (
                <p className="nx-header-card-empty">Loading tickets…</p>
              ) : tickets.status === "unavailable" ? (
                <p className="nx-header-card-empty">Tickets unavailable.</p>
              ) : groupedTickets.length > 0 ? (
                groupedTickets.map((group) => (
                  <div key={group.label}>
                    <h3 className="nx-header-card-group-title">{group.label}</h3>
                    {group.items.map((ticket) => (
                      <button
                        key={ticket.id}
                        type="button"
                        className="nx-header-card-ticket-row"
                        data-active={ticket.active}
                        title={[ticket.ref, ticket.title, ticket.stage]
                          .filter(Boolean)
                          .join(" · ")}
                        onClick={(event) => {
                          openChatTicket(ui, ticket, event.currentTarget);
                          closeIfUnpinned();
                        }}
                      >
                        <small className="nx-header-card-ticket-ref">{ticket.ref}</small>
                        <b className="nx-header-card-ticket-title">{ticket.title}</b>
                        {ticket.active ? (
                          <i
                            className="nx-header-card-ticket-dot"
                            title={ticket.stage ?? "Active"}
                            aria-hidden="true"
                          />
                        ) : null}
                      </button>
                    ))}
                  </div>
                ))
              ) : (
                <p className="nx-header-card-empty">
                  {tickets.items.length === 0 ? "No open tickets." : "No ticket fits."}
                </p>
              )}
            </div>
          ) : subview === "helpers" ? (
            <div className="nx-header-card-subview">
              <button
                type="button"
                className="nx-header-card-back"
                onClick={() => openSubview(null)}
              >
                <ArrowLeft aria-hidden="true" />
                Helpers
              </button>
              {agent.offline ? (
                <p className="nx-header-card-empty">Offline.</p>
              ) : helpers.length === 0 ? (
                <p className="nx-header-card-empty">Nobody at work right now.</p>
              ) : (
                helpers.map((helper) => (
                  <div key={helper.id} className="nx-header-card-helper-row">
                    <i className="nx-header-card-helper-dot" aria-hidden="true" />
                    <span className="nx-header-card-helper-main">
                      <b>{helper.name}</b>
                      {helper.task ? <small>{helper.task}</small> : null}
                    </span>
                    <small className="nx-header-card-helper-meta">
                      {helper.model ? (
                        <>
                          {helper.model}
                          <br />
                        </>
                      ) : null}
                      {formatHelperElapsed(helper.startedAt)}
                    </small>
                  </div>
                ))
              )}
              <p className="nx-header-card-note">
                They end by themselves when they are done.
              </p>
              <button
                type="button"
                className="nx-header-card-action-btn"
                onClick={triggerBrief}
              >
                Open in brief
              </button>
            </div>
          ) : subview === "edit" ? (
            <div className="nx-header-card-subview">
              <button
                type="button"
                className="nx-header-card-back"
                onClick={() => openSubview(null)}
              >
                <ArrowLeft aria-hidden="true" />
                What the card shows
              </button>
              {editorRows.map((row, index) => {
                const label = CARD_SECTION_LABELS[row.id];
                return (
                  <div
                    key={row.id}
                    className="nx-header-card-edit-row"
                    data-visible={row.visible ? "true" : "false"}
                  >
                    <button
                      type="button"
                      className="nx-header-card-icon-btn"
                      disabled={index === 0}
                      aria-label={`Move ${label} up`}
                      title="Move up"
                      onClick={() => prefActions.moveEditorSectionUp(index)}
                    >
                      <ArrowUp aria-hidden="true" />
                    </button>
                    <b>{label}</b>
                    <label className="nx-header-card-switch">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label={label}
                        checked={row.visible}
                        onChange={(event) =>
                          prefActions.toggleSection(row.id, event.target.checked)
                        }
                      />
                      <i className="nx-header-card-switch-track" aria-hidden="true" />
                    </label>
                  </div>
                );
              })}
              <button
                type="button"
                className="nx-header-card-action-btn"
                onClick={() => prefActions.restoreDefaults()}
              >
                Restore defaults
              </button>
              <p className="nx-header-card-note">For this chat only.</p>
            </div>
          ) : subview === "details" && details ? (
            <div className="nx-header-card-subview">
              <button
                type="button"
                className="nx-header-card-back"
                onClick={() => openSubview(null)}
              >
                <ArrowLeft aria-hidden="true" />
                {agent.name}
              </button>
              <div className="nx-header-card-details">{details}</div>
            </div>
          ) : (
            <>
              <header className="nx-header-card-head">
                <Identicon seed={agent.avatarSeed} className="nx-header-card-avatar" />
                <div className="nx-header-card-identity">
                  <button
                    type="button"
                    className="nx-header-card-name"
                    title={details ? "Agent details" : "Open the agent page"}
                    onClick={triggerHeaderName}
                  >
                    <span>{agent.name}</span>
                    <ChevronRight aria-hidden="true" />
                  </button>
                  <span
                    className="nx-header-card-status"
                    data-tone={agent.status.tone}
                  >
                    <i className="nx-header-card-status-dot" aria-hidden="true"><Rings when={agent.status.tone} of={agent.name} /></i>
                    <Swaps name={agent.status.tone} way="flies">{statusLine}</Swaps>
                  </span>
                </div>
                <div className="nx-header-card-actions">
                  <button
                    type="button"
                    className="nx-header-card-icon-btn"
                    aria-label="Choose what it shows"
                    title="Choose what it shows"
                    onClick={() => openSubview("edit")}
                  >
                    <Pencil aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="nx-header-card-icon-btn"
                    aria-label={preferences.pinned ? "Unpin" : "Pin"}
                    title={preferences.pinned ? "Unpin" : "Pin"}
                    aria-pressed={preferences.pinned}
                    onClick={() => prefActions.togglePinned()}
                  >
                    <Pin aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="nx-header-card-icon-btn"
                    aria-label="Close"
                    title="Close"
                    onClick={() => setOpen(false)}
                  >
                    <X aria-hidden="true" />
                  </button>
                </div>
              </header>

              <div className="nx-header-card-body">
                {agent.signInRequired ? (
                  <div className="nx-header-card-notice" role="status">
                    <AlertTriangle aria-hidden="true" />
                    <p>Its sign-in has run out.</p>
                  </div>
                ) : null}

                {summary.visibleSections.length === 0 ? (
                  <button
                    type="button"
                    className="nx-header-card-action-btn"
                    onClick={() => openSubview("edit")}
                  >
                    Choose what it shows
                  </button>
                ) : (
                  summary.visibleSections.map((sectionId) => {
                    if (sectionId === "context") {
                      const observed = context.kind === "observed";
                      const meterLabel = observed
                        ? `${context.usedPercent}% full`
                        : context.kind === "offline"
                          ? "Offline"
                          : "Not reported";
                      return (
                        <button
                          key="context"
                          type="button"
                          className="nx-header-card-meter"
                          data-warning={observed && context.warning ? "true" : undefined}
                          onClick={triggerBrief}
                        >
                          <p className="nx-header-card-meter-head">
                            {observed ? (
                              <>
                                <b className="nx-header-card-meter-value">
                                  {context.usedPercent}%
                                </b>
                                <span>full</span>
                                {context.tokensLabel ? (
                                  <small className="nx-header-card-meter-meta">
                                    {context.tokensLabel}
                                  </small>
                                ) : null}
                              </>
                            ) : (
                              <>
                                <b className="nx-header-card-meter-value">{meterLabel}</b>
                                <span>How full</span>
                              </>
                            )}
                          </p>
                          <FullnessWave usedPercent={observed ? context.usedPercent : null} label={meterLabel} />
                        </button>
                      );
                    }

                    if (sectionId === "account") {
                      return (
                        <div key="account" className="nx-header-card-section">
                          <button
                            type="button"
                            className="nx-header-card-row"
                            onClick={() => {
                              if (accountMember) setSwitchingAccount(true);
                              else openChatAccount(ui, target);
                              closeIfUnpinned();
                            }}
                          >
                            <KeyRound aria-hidden="true" />
                            <span className="nx-header-card-row-label">Account</span>
                            <small className="nx-header-card-row-meta">
                              {summary.accountSummaryText}
                            </small>
                            <ChevronRight aria-hidden="true" />
                          </button>
                          {summary.accountNextStartText ? (
                            <p className="nx-header-card-account-next">
                              {summary.accountNextStartText}
                            </p>
                          ) : null}
                        </div>
                      );
                    }

                    if (sectionId === "outputs") {
                      return (
                        <button
                          key="outputs"
                          type="button"
                          className="nx-header-card-row"
                          onClick={() => {
                            if (agent.remote) triggerBrief();
                            else openSubview("files");
                          }}
                        >
                          <FolderOpen aria-hidden="true" />
                          <span className="nx-header-card-row-label">
                            Files
                            {summary.changedFilesCount > 0 ? (
                              <i className="nx-header-card-count">
                                {summary.changedFilesCount}
                              </i>
                            ) : null}
                          </span>
                          <small className="nx-header-card-row-meta">
                            {summary.filesSummaryText}
                          </small>
                          <ChevronRight aria-hidden="true" />
                        </button>
                      );
                    }

                    if (sectionId === "tickets") {
                      return (
                        <div key="tickets" className="nx-header-card-section">
                          <button
                            type="button"
                            className="nx-header-card-row"
                            onClick={() => openSubview("tickets")}
                          >
                            <Tickets aria-hidden="true" />
                            <span className="nx-header-card-row-label">
                              Tickets
                              {summary.totalTicketsCount > 0 ? (
                                <i className="nx-header-card-count">
                                  {summary.totalTicketsCount}
                                </i>
                              ) : null}
                            </span>
                            <small className="nx-header-card-row-meta">
                              {summary.ticketsSummaryText}
                            </small>
                            <ChevronRight aria-hidden="true" />
                          </button>
                          {summary.inlineTickets.length > 0 ? (
                            <div className="nx-header-card-inline-tickets">
                              {summary.inlineTickets.map((ticket) => (
                                <button
                                  key={ticket.id}
                                  type="button"
                                  className="nx-header-card-ticket-row"
                                  data-active={ticket.active}
                                  title={[ticket.ref, ticket.title, ticket.stage]
                                    .filter(Boolean)
                                    .join(" · ")}
                                  onClick={(event) => {
                                    openChatTicket(ui, ticket, event.currentTarget);
                                    closeIfUnpinned();
                                  }}
                                >
                                  <small className="nx-header-card-ticket-ref">
                                    {ticket.ref}
                                  </small>
                                  <b className="nx-header-card-ticket-title">
                                    {ticket.title}
                                  </b>
                                  {ticket.active ? (
                                    <i
                                      className="nx-header-card-ticket-dot"
                                      title={ticket.stage ?? "Active"}
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      );
                    }

                    if (sectionId === "subagents") {
                      return (
                        <button
                          key="subagents"
                          type="button"
                          className="nx-header-card-row"
                          onClick={() => openSubview("helpers")}
                        >
                          <Users aria-hidden="true" />
                          <span className="nx-header-card-row-label">
                            Helpers
                            {summary.helpersCount > 0 ? (
                              <i className="nx-header-card-count">
                                {summary.helpersCount}
                              </i>
                            ) : null}
                          </span>
                          <small className="nx-header-card-row-meta">
                            {summary.helpersSummaryText}
                          </small>
                          <ChevronRight aria-hidden="true" />
                        </button>
                      );
                    }

                    if (sectionId === "inbox") {
                      return (
                        <button
                          key="inbox"
                          type="button"
                          className="nx-header-card-row"
                          onClick={() => {
                            openChatInbox(owner);
                            setOpen(false);
                          }}
                        >
                          <Inbox aria-hidden="true" />
                          <span className="nx-header-card-row-label">
                            Inbox
                            {inboxCount > 0 ? (
                              <i className="nx-header-card-count">{inboxCount}</i>
                            ) : null}
                          </span>
                          <small className="nx-header-card-row-meta">
                            {summary.inboxSummaryText}
                          </small>
                          <ChevronRight aria-hidden="true" />
                        </button>
                      );
                    }

                    return (
                      <button
                        key="shell"
                        type="button"
                        className="nx-header-card-row"
                        disabled={shell.waiting || !onOpenShell}
                        data-testid="nexus-lane-shell-btn"
                        onClick={(event) => {
                          if (event.nativeEvent.isTrusted) onOpenShell?.();
                          closeIfUnpinned();
                        }}
                      >
                        <SquareTerminal aria-hidden="true" />
                        <span className="nx-header-card-row-label">
                          {summary.shellLabel}
                        </span>
                        <small className="nx-header-card-row-meta">
                          {summary.shellSummaryText}
                        </small>
                        <ChevronRight aria-hidden="true" />
                      </button>
                    );
                  })
                )}
              </div>

              <footer className="nx-header-card-footer">
                <button
                  type="button"
                  className="nx-header-card-footer-btn"
                  aria-pressed={boundBrief?.active}
                  onClick={triggerBrief}
                >
                  Open the brief
                </button>
                <button
                  type="button"
                  className="nx-header-card-footer-btn"
                  disabled={!agent.canOpenProfile && !details}
                  onClick={triggerAgentPage}
                >
                  Agent page
                </button>
              </footer>
            </>
          )}
        </PopoverContent>
      </Popover>
      {switchingAccount && accountMember ? (
        <AgentAccountSwitch ui={ui} member={accountMember} onClose={() => setSwitchingAccount(false)} />
      ) : null}
    </>
  );
}
