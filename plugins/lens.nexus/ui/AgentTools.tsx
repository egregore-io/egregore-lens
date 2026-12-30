import { useBriefButtonSeat } from "@/ui/workbench/frame/briefSeat";
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import {
  ChevronUp,
  FileText,
  FolderOpen,
  Gauge,
  Inbox,
  ListChecks,
  ContactRound,
  NotebookText,
  ArrowLeft,
  Pencil,
  Pin,
  PinOff,
  SquareTerminal,
  Tickets,
  Users,
} from "lucide-react";
import {
  IconButton,
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@lens/plugin";
import { DockEditor } from "@lens/plugin";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { InboxHeaderSlot, openLaneInbox } from "./inboxHeaderSlot";
import { latestArtifactsFromStream } from "./liveArtifacts";
import {
  isRemoteMember,
  resolveAgentLiveSubagents,
  type NexusMember,
  type NexusRuntime,
} from "./model";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import { buildTelemetrySummary } from "./telemetryBrief";
import type { NexusUi } from "./runtime";
import { useAgentTickets } from "@/ui/features/projects/useAgentTickets";
import { openTicketAnywhere } from "@/plugin/ticketOpenDoor";
import { localShellsAvailable } from "@/ui/terminal/localShell";
import { useQuietLayout } from "@/lib/lensTheme";
import type { AgentChatTarget } from "./agentSessionFacts";
import { ChatHeaderCard } from "./ChatHeaderCard";
import "./agentTools.css";

const tools = [
  { id: "outputs", label: "Outputs", Icon: FolderOpen },
  { id: "tickets", label: "Current tickets", Icon: Tickets },
  { id: "subagents", label: "Subagents", Icon: Users },
  { id: "inbox", label: "Inbox", Icon: Inbox },
  { id: "context", label: "Context", Icon: Gauge },
  { id: "shell", label: "Shell", Icon: SquareTerminal },
];
/** The Shell only where Lens can start one. */
const offeredTools = () => localShellsAvailable() ? tools : tools.filter((tool) => tool.id !== "shell");
const keyPrefix = "lens.nexus.session-tools";
const changed = "lens:nexus-session-tools-change";
function subscribe(fn: () => void) {
  window.addEventListener(changed, fn);
  window.addEventListener("storage", fn);
  return () => {
    window.removeEventListener(changed, fn);
    window.removeEventListener("storage", fn);
  };
}
const fallback = new Map<string, string>();
function read(storageKey: string) {
  if (fallback.has(storageKey)) return fallback.get(storageKey)!;
  try {
    return window.localStorage.getItem(storageKey) ?? "";
  } catch {
    return "";
  }
}
function preferences(raw: string) {
  try {
    const data = JSON.parse(raw);
    // Add the new section once to older saved layouts, preserving user order.
    if (
      Array.isArray(data?.order) &&
      !data.ticketsKnown &&
      !data.order.includes("tickets")
    ) {
      data.order.splice(data.order.indexOf("outputs") + 1, 0, "tickets");
    }
    return {
      expanded: data?.expanded === true,
      pinned: data?.pinned === true,
      order: Array.isArray(data?.order)
        ? [
            ...new Set<string>(
              data.order.filter((id: unknown) =>
                tools.some((t) => t.id === id),
              ),
            ),
          ]
        : undefined,
    };
  } catch {
    return { expanded: false, pinned: false, order: undefined };
  }
}
function persist(storageKey: string, next: ReturnType<typeof preferences>) {
  const raw = JSON.stringify({ ...next, ticketsKnown: true });
  try {
    window.localStorage.setItem(storageKey, raw);
    fallback.delete(storageKey);
  } catch {
    fallback.set(storageKey, raw);
  }
  window.dispatchEvent(new Event(changed));
}

export type AgentToolsSource = {
  ui: NexusUi;
  laneKey: string;
  offline: boolean;
  openBrief: () => void;
  target?: AgentChatTarget;
  frameKey?: string | null;
};
type Props = {
  details?: ReactNode;
  source: AgentToolsSource;
  owner: string;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  shellOpen?: boolean;
  shellWaiting?: boolean;
  onOpenShell?: () => void;
};
function Outputs({
  source,
  member,
  close,
}: Pick<Props, "source" | "member"> & { close: () => void }) {
  const stream = source.ui.sessionStream;
  const revision = useSyncExternalStore(
    stream.subscribe,
    () => stream.getArtifactRevision?.(source.laneKey) ?? 0,
    () => 0,
  );
  const files = useMemo(() => {
    if (!member || isRemoteMember(member)) return [];
    const snapshot = stream.getSnapshot(source.laneKey);
    return latestArtifactsFromStream(
      Array.from(snapshot.rows.values()),
      (path) => {
        requestPaneActivation(FILES_SURFACE_ID);
        requestExplorerFileOpen(path);
        close();
      },
    )
      .filter((item) => item.sub === "write" || item.sub === "edit")
      .reverse()
      .slice(0, 3);
  }, [revision, stream, source.laneKey, member, close]);
  return (
    <div className="nx-tools-outputs">
      <button
        type="button"
        onClick={() => {
          source.openBrief();
          close();
        }}
      >
        <FolderOpen />
        Outputs
      </button>
      {files.map((file) => (
        <button
          type="button"
          key={file.id}
          title={file.actions.revealPath}
          onClick={file.actions.open}
        >
          <FileText />
          <span>{file.name}</span>
        </button>
      ))}
      {!files.length && (
        <small>
          {member && isRemoteMember(member)
            ? "View in session brief"
            : "No files changed this turn"}
        </small>
      )}
    </div>
  );
}
function CurrentTickets({
  source,
  member,
  close,
}: Pick<Props, "source" | "member"> & { close: () => void }) {
  const agentId =
    member && !isRemoteMember(member) ? member.agentId?.trim() : undefined;
  const { tickets, loading, unavailable } = useAgentTickets(agentId);
  const [all, setAll] = useState(false);
  const message = unavailable
    ? "Tickets unavailable"
    : loading
      ? "Loading tickets…"
      : !tickets.length
        ? "No open tickets"
        : null;
  return (
    <section
      className="nx-tools-outputs nx-tools-tickets"
      aria-label="Current tickets"
    >
      <div className="nx-tools-ticket-heading">
        <Tickets aria-hidden /> Current tickets
        {!message && <small>{tickets.length}</small>}
      </div>
      {message ? (
        <small>{message}</small>
      ) : (
        <>
          {(all ? tickets : tickets.slice(0, 3)).map((ticket) => (
            <button
              key={ticket.id}
              type="button"
              data-active={ticket.active}
              title={[ticket.ref, ticket.title, ticket.stage]
                .filter(Boolean)
                .join(" · ")}
              onClick={(event) => {
                if (
                  openTicketAnywhere(ticket.id, "rail", event.currentTarget) ===
                  "fallback"
                ) {
                  source.ui.ctx.nav.openSurface(
                    "lens.action-board:action-board-task",
                    { taskRef: ticket.ref },
                  );
                }
                close();
              }}
            >
              <b>{ticket.ref}</b>
              <span>{ticket.title}</span>
            </button>
          ))}
          {tickets.length > 3 && (
            <button
              type="button"
              aria-expanded={all}
              onClick={() => setAll(!all)}
            >
              {all ? "Show fewer" : `Show all ${tickets.length} tickets`}
            </button>
          )}
        </>
      )}
    </section>
  );
}

function contextLabel(runtime: NexusRuntime | null) {
  try {
    const telemetry = parseRuntimeModelReport(runtime?.modelReport).telemetry;
    const row =
      telemetry &&
      buildTelemetrySummary(telemetry).rows.find((r) => r.id === "context");
    if (row?.status === "observed") return row.summary?.split(" · ")[0];
  } catch {
    /* No usable context observation. */
  }
}
export function AgentTools(props: Props) {
  const deco = useQuietLayout();
  if (deco) {
    const target: AgentChatTarget = props.source.target ?? {
      laneKey: props.source.laneKey,
      agentId: props.member?.agentId ?? null,
      sessionId: props.member?.sessionId ?? null,
      name: props.member?.name ?? null,
    };
    return (
      <ChatHeaderCard
        ui={props.source.ui}
        target={target}
        owner={props.owner}
        frameKey={props.source.frameKey ?? null}
        details={props.details}
        openBrief={props.source.openBrief}
        onOpenShell={props.onOpenShell}
      />
    );
  }
  return <ClassicAgentTools {...props} />;
}

function ClassicAgentTools({
  details,
  source,
  owner,
  member,
  runtime,
  shellOpen,
  shellWaiting,
  onOpenShell,
}: Props) {
  const storageKey = keyPrefix + "." + source.laneKey;
  const raw = useSyncExternalStore(
    subscribe,
    () => read(storageKey),
    () => "",
  );
  const prefs = preferences(raw);
  const save = (value: ReturnType<typeof preferences>) =>
    persist(storageKey, value);
  const expanded = prefs.expanded;
  const [editing, setEditing] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const seat = useBriefButtonSeat();
  const boundBrief = seat?.surfaceId === owner ? seat : null;
  const offered = offeredTools();
  const visible =
    prefs.order?.flatMap((id) => offered.filter((t) => t.id === id)) ?? offered;
  const tasks = source.offline
    ? []
    : resolveAgentLiveSubagents({ runtime, member });
  const close = () => {
    if (!prefs.pinned) toggle(false);
  };
  const edit = () => setEditing(true);
  const toggle = (next: boolean) => {
    save({ ...prefs, expanded: next });
    setEditing(false);
    setShowDetails(false);
  };
  const brief = () => {
    source.openBrief();
    close();
  };
  return (
    <>
      <span hidden>
        <InboxHeaderSlot owner={owner} />
      </span>
      <Popover open={expanded} onOpenChange={toggle} modal={false}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="lens-surface-frame-center-btn nx-tools-trigger"
            aria-label="Session tools"
            title="Session tools"
          >
            <ListChecks aria-hidden />
            {tasks.length > 0 && <span>{tasks.length}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="lens-dock-menu nx-tools-menu"
          side="bottom"
          align="end"
          sideOffset={8}
          collisionPadding={10}
          aria-label="Session tools"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            if (prefs.pinned) event.preventDefault();
          }}
        >
          {showDetails && details ? (
            <div className="nx-tools-details">
              <button
                type="button"
                className="nx-tools-back"
                onClick={() => setShowDetails(false)}
              >
                <ArrowLeft />
                Session tools
              </button>
              {details}
            </div>
          ) : editing ? (
            <DockEditor
              collection="tools"
              available={offered}
              visible={visible}
              limit={offered.length}
              save={(order) => save({ ...prefs, order })}
              close={() => setEditing(false)}
            />
          ) : (
            <>
              <div className="lens-dock-heading">
                <h2>{member?.name ?? "Session"}</h2>
                <IconButton
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Edit tools"
                  title="Edit tools"
                  onClick={edit}
                >
                  <Pencil />
                </IconButton>
                <IconButton
                  size="icon-sm"
                  variant="ghost"
                  aria-label={prefs.pinned ? "Unpin tools" : "Pin tools"}
                  title={prefs.pinned ? "Unpin tools" : "Pin tools"}
                  aria-pressed={prefs.pinned}
                  onClick={() => save({ ...prefs, pinned: !prefs.pinned })}
                >
                  {prefs.pinned ? <PinOff /> : <Pin />}
                </IconButton>
                <IconButton
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Collapse tools"
                  title="Collapse tools"
                  onClick={() => toggle(false)}
                >
                  <ChevronUp />
                </IconButton>
              </div>
              <div className="nx-tools-links">
                {details && (
                  <button type="button" onClick={() => setShowDetails(true)}>
                    <ContactRound />
                    Agent details
                  </button>
                )}
                <button
                  type="button"
                  aria-pressed={boundBrief?.active}
                  onClick={() => {
                    if (boundBrief) boundBrief.onPress();
                    else source.openBrief();
                    close();
                  }}
                >
                  <NotebookText />
                  Session brief
                </button>
              </div>
              <div className="nx-tools-list">
                {visible.map(({ id, label, Icon }) => {
                  if (id === "tickets")
                    return (
                      <CurrentTickets
                        key={id}
                        source={source}
                        member={member}
                        close={close}
                      />
                    );
                  if (id === "outputs")
                    return (
                      <Outputs
                        key={id}
                        source={source}
                        member={member}
                        close={close}
                      />
                    );
                  const value =
                    id === "context"
                      ? source.offline
                        ? "Offline"
                        : contextLabel(runtime) || "Not reported"
                      : id === "subagents"
                        ? source.offline
                          ? "Offline"
                          : tasks.length + " running"
                        : null;
                  return (
                    <button
                      key={id}
                      type="button"
                      disabled={
                        id === "shell" && (shellWaiting || !onOpenShell)
                      }
                      data-testid={
                        id === "shell" ? "nexus-lane-shell-btn" : undefined
                      }
                      onClick={(event) => {
                        if (id === "shell") {
                          if (event.nativeEvent.isTrusted) onOpenShell?.();
                        } else if (id === "inbox") {
                          openLaneInbox(owner);
                          toggle(false);
                          return;
                        } else {
                          brief();
                          return;
                        }
                        close();
                      }}
                    >
                      <Icon />
                      <span>
                        {id === "shell"
                          ? shellOpen
                            ? "Focus Shell"
                            : "Open Shell"
                          : label}
                      </span>
                      {value && <small>{value}</small>}
                    </button>
                  );
                })}
                {!visible.length && (
                  <button type="button" onClick={edit}>
                    <Pencil />
                    Add tools
                  </button>
                )}
              </div>
            </>
          )}
        </PopoverContent>
      </Popover>
    </>
  );
}
