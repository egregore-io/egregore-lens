// What the chat itself puts into the places of the framed composer. A plugin registers its
// own items the same way, through its extension host.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  AtSign, Cpu, FileText, Gauge, Hash, Info, Layers, MessageSquare, Monitor, Paperclip, Slash, Terminal, Clock, ShieldCheck, Sparkles,
} from "lucide-react";
import type { ExtensionHost, ExtensionMeta } from "@/ports";
import { DropdownMenuItem, DropdownMenuLabel } from "@/ui/design/primitives";
import type { FileBlock } from "@/lib/types";
import type { ChatProjectScopeAction } from "@/ui/workbench/contracts";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { helpersInWords } from "@/ui/features/subagents";
import { useChatContract } from "../chatContractContext";
import { DurableQueueRows, useElapsed } from "./AuxiliaryChatBar";
import { ModelMenuOptions, UsageRing, useModelInWords, usePermissionInWords, useUnusualPermission } from "./ComposerInput";
import { useComposerActivity, useComposerControls, useComposerDrawer, useComposerFrame } from "./composerFrame";
import { useSharedComposerStop } from "./composerStopContext";
import { selectOperatorQueue } from "./operatorQueue";
import { projectScopeLabel, useProjectChoices } from "./projectScope";
import { ProjectScopeChip } from "./ProjectScopeBar";

function timeInWords(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// ── The bar on top: what happens now ─────────────────────────────────────────

function Status() {
  const activity = useComposerActivity();
  const contract = useChatContract();
  const stop = useSharedComposerStop(contract);
  const working = Boolean(activity?.inFlight);
  // What it does after a confirmed stop is new work, and counted anew.
  const elapsed = useElapsed(working && activity?.stopPhase !== "stopped");
  const beside = helpersInWords(contract.addOns.subagents?.items);
  if (!activity) return null;
  const { stopPhase, backgroundWork, changedFiles } = activity;
  const failed = stopPhase === "failed";
  const words =
    stopPhase === "stopping" ? "Stopping…"
    : stopPhase === "stopped" ? (backgroundWork ? `Stopped, ${beside ?? "working in background"}` : "Stopped")
    : failed ? "It did not stop"
    : working ? `Working, ${timeInWords(elapsed)}`
    : backgroundWork ? beside ?? "Working in background"
    : changedFiles.length ? "Done" : null;
  if (!words) return null;
  const live = stopPhase === "stopping" || (stopPhase === "idle" && (working || backgroundWork));
  return (
    <span className="lens-composer-status" data-testid="auxbar-working-strip" data-stop-phase={stopPhase}>
      <i data-tone={failed ? "ask" : live ? "live" : "still"} aria-hidden="true" />
      <b>{words}</b>
      {failed && stop.canStop ? (
        <button type="button" className="lens-composer-word" data-testid="auxbar-stop-retry" disabled={stop.stopping} onClick={() => void stop.requestStop()}>
          Try again
        </button>
      ) : null}
    </span>
  );
}

function RunningCommand() {
  const commands = useComposerActivity()?.commands ?? [];
  const terminal = useComposerControls()?.terminal;
  const drawer = useComposerDrawer("command");
  if (!commands.length) return null;
  return (
    <>
      <button type="button" className="lens-composer-running" aria-expanded={drawer.open} title={commands[0]} onClick={drawer.toggle}>
        {commands.length > 1 ? `${commands.length} commands` : commands[0]}
      </button>
      {drawer.draw(commands.map((command, index) => (
        <button key={index} type="button" className="lens-composer-row" disabled={!terminal || Boolean(terminal.disabledReason)}
          title={terminal?.disabledReason ?? command} onClick={(event) => terminal?.onOpen({ trusted: event.nativeEvent.isTrusted })}>
          <Terminal aria-hidden="true" />
          <code>{command}</code>
          {terminal && !terminal.disabledReason ? <small>Open the terminal</small> : null}
        </button>
      )))}
    </>
  );
}

function LetItWait() {
  const later = useComposerControls()?.later;
  return later ? (
    <button type="button" className="lens-composer-word" title="Send after this turn (Ctrl+Shift+Enter)" onClick={later}>
      <Clock aria-hidden="true" /><span>Let it wait</span>
    </button>
  ) : null;
}

/** A number in the bar that opens what it counts. */
function Count({ icon, count, words, tone, open, onToggle }: {
  icon: ReactNode; count: number; words: string; tone?: "ask"; open: boolean; onToggle(): void;
}) {
  const said = count ? `${count} ${words}` : words;
  return (
    <button type="button" className="lens-composer-word lens-composer-count" data-tone={tone} aria-expanded={open}
      aria-label={said} title={said} onClick={onToggle}>
      {icon}{count || null}<span>{words}</span>
    </button>
  );
}

function Waiting() {
  const activity = useComposerActivity();
  const drawer = useComposerDrawer("waiting");
  const queue = activity?.queue ? selectOperatorQueue(activity.queue) : null;
  const messages = queue?.pendingMessages ?? [];
  const sending = queue?.nativeQueueSummary?.sending === true;
  const attention = messages.filter((message) => message.state === "failed" || message.actionError ||
    message.deliveryEvidence === "ack_pending_uncertain" || message.deliveryEvidence === "terminal_uncertain").length;
  // A message that needs the person is never hidden behind a number.
  const { show } = drawer;
  const visit = activity?.visit;
  const seen = useRef({ visit, attention: 0 });
  useEffect(() => {
    if (attention > (seen.current.visit === visit ? seen.current.attention : 0)) show();
    seen.current = { visit, attention };
  }, [attention, show, visit]);
  // What waits stands open, also for the moment an idle agent takes to have it: until the chat
  // shows a message, this is the one place where it can be read. Folded by hand, it stays so until
  // the next message. A list that was open before comes back once nothing waits.
  const ids = messages.map((message) => message.clientMessageId ?? message.commandId ?? message.id).join("\n");
  const empty = !messages.length && !sending;
  const frame = useComposerFrame();
  const setOpen = frame?.setOpen;
  const openNow = frame?.open ?? null;
  const known = useRef<{ visit: typeof visit; ids: ReadonlySet<string> }>({ visit: undefined, ids: new Set() });
  const instead = useRef<{ visit: typeof visit; list: string | null }>({ visit: undefined, list: null });
  // Before the window is drawn, so that there is no picture without the message.
  useLayoutEffect(() => {
    const now = ids ? ids.split("\n") : [];
    const { visit: before, ids: were } = known.current;
    const came = now.some((id) => before !== visit || !were.has(id));
    known.current = { visit, ids: new Set(now) };
    if (empty) {
      const back = instead.current.visit === visit ? instead.current.list : null;
      instead.current = { visit, list: null };
      setOpen?.((open) => open === "waiting" ? back : open);
    } else if (came) {
      if (openNow !== "waiting") instead.current = { visit, list: openNow };
      setOpen?.("waiting");
    }
    // Only a message that comes or goes decides, not a list that is opened or closed by hand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [empty, ids, setOpen, visit]);
  if (!queue || empty) return null;
  const count = Math.max(queue.nativeQueueSummary?.trayMessageCount ?? 0,
    messages.reduce((sum, message) => sum + (message.queueMessageCount ?? 1), 0));
  // Handed over already, so nothing waits any more.
  const underway = messages.length > 0 && messages.every((message) => ["claimed", "started", "completed"].includes(message.state ?? "queued") &&
    message.deliveryEvidence !== "native_queued" && message.deliveryEvidence !== "nexus_overflow");
  return (
    <>
      <Count icon={<Clock aria-hidden="true" />} open={drawer.open} onToggle={drawer.toggle}
        {...(attention ? { count: attention, words: attention === 1 ? "needs you" : "need you", tone: "ask" as const }
          : { count, words: sending || underway ? "being sent" : "waiting" })} />
      {drawer.draw(<DurableQueueRows key={activity!.visit} queue={queue} />, true)}
    </>
  );
}

function FileRows({ files }: { files: readonly FileBlock[] }) {
  return files.map((file, index) => {
    const path = file.path ?? "";
    return (
      <button key={path || index} type="button" className="lens-composer-row" title={path} disabled={!path} onClick={() => openChatFileInRail(path)}>
        <FileText aria-hidden="true" /><span>{path || "Untitled"}</span>
      </button>
    );
  });
}

function Files() {
  const activity = useComposerActivity();
  const drawer = useComposerDrawer("files");
  const changed = activity?.changedFiles ?? [];
  // Files that were only read are worth a word while it works.
  const read = activity?.contextFiles.filter((file) => !changed.includes(file)) ?? [];
  if (!changed.length && !(read.length && activity?.inFlight)) return null;
  return (
    <>
      <Count icon={<FileText aria-hidden="true" />} open={drawer.open} onToggle={drawer.toggle}
        {...(changed.length ? { count: changed.length, words: changed.length === 1 ? "file changed" : "files changed" }
          : { count: read.length, words: read.length === 1 ? "file in context" : "files in context" })} />
      {drawer.draw(<>
        <FileRows files={changed} />
        {changed.length && read.length ? <h4>In context</h4> : null}
        <FileRows files={read} />
      </>)}
    </>
  );
}

// ── Under the box ────────────────────────────────────────────────────────────

function Project() {
  const { projectScope, workingDirectory } = useChatContract().core.composer;
  if (projectScope) return <ProjectScopeChip scope={projectScope} />;
  const project = workingDirectory?.project?.trim();
  return project ? (
    <span className="lens-composer-word" role="note" aria-label={`Project: ${project}`} title={`Project: ${project}`}>
      <Layers aria-hidden="true" /><span>{project}</span>
    </span>
  ) : null;
}

function Channel() {
  const channel = useChatContract().core.composer.channelFooter;
  const about = channel?.description?.trim();
  return channel ? (
    <span className="lens-composer-word" data-testid="composer-channel-footer" title={about}>
      <Hash aria-hidden="true" /><span>{channel.name.replace(/^#/, "")}</span>{about ? <em>{about}</em> : null}
    </span>
  ) : null;
}

function AddOns() {
  return useChatContract().addOns.custom.filter((addOn) => addOn.capability.available).map((addOn) => (
    <span key={addOn.id} className="lens-composer-word" data-addon={addOn.id}><span>{addOn.label}</span></span>
  ));
}

const Room = () => useComposerControls()?.limits.shown ? <UsageRing /> : null;

function Permission() {
  const words = useUnusualPermission();
  const open = useComposerControls()?.openPermissions;
  return words ? (
    <button type="button" className="lens-composer-word" data-odd="true" title="Permissions" aria-haspopup="menu" onClick={open}><span>{words}</span></button>
  ) : null;
}

const Model = () => <>{useComposerControls()?.model}</>;

// ── The plus menu ────────────────────────────────────────────────────────────

function PlusRow({ icon, label, note, disabled, run, testId }: {
  icon: ReactNode; label: string; note?: ReactNode; disabled?: boolean; run?: (trusted: boolean) => void; testId?: string;
}) {
  const after = useComposerControls()?.afterMenu;
  // The menu's own select event is synthetic; whether a person pressed is known from the press.
  const [trusted] = useState({ now: false });
  return (
    <DropdownMenuItem data-testid={testId} disabled={disabled || !run}
      onPointerDown={(event) => { trusted.now = event.nativeEvent.isTrusted; }}
      onKeyDown={(event) => { trusted.now = event.nativeEvent.isTrusted; }}
      onSelect={() => {
        const pressed = trusted.now;
        trusted.now = false;
        if (run) after?.(() => run(pressed));
      }}>
      {icon}<span>{label}</span>{note ? <small>{note}</small> : null}
    </DropdownMenuItem>
  );
}

function AddFile() {
  const attach = useComposerControls()?.attach;
  // The file dialog needs the press itself, so it does not wait for the menu to close.
  return attach ? (
    <DropdownMenuItem title={attach.title} onSelect={attach.pick}><Paperclip aria-hidden="true" /><span>{attach.files ? "Add a file" : "Add an image"}</span><small>{attach.note}</small></DropdownMenuItem>
  ) : null;
}

function Mention() {
  const mention = useComposerControls()?.mention;
  return mention === undefined ? null : <PlusRow icon={<AtSign aria-hidden="true" />} label="Mention someone" note="@" run={mention ?? undefined} />;
}

const LinkChannel = () => <PlusRow icon={<Hash aria-hidden="true" />} label="Link a channel" note="#" run={useComposerControls()?.channel ?? undefined} />;

const Command = () => <PlusRow icon={<Slash aria-hidden="true" />} label="Command or skill" note="/" run={useComposerControls()?.commands ?? undefined} />;

function ThisChat() {
  const controls = useComposerControls();
  const small = useComposerFrame()?.small;
  return controls && ((small && controls.model) || controls.limits.shown || controls.terminal || controls.runtimeMode || controls.brief)
    ? <DropdownMenuLabel>This chat</DropdownMenuLabel> : null;
}

function Limits() {
  const limits = useComposerControls()?.limits;
  const context = useChatContract().addOns.telemetry?.context;
  // An estimate says so, and a missing number says why it is missing.
  const note = context && (context.remainingPercent === undefined ? context.state
    : `${context.state === "Estimated" ? "≈" : ""}${context.remainingPercent}% left`);
  return limits?.shown ? (
    <PlusRow icon={<Gauge aria-hidden="true" />} label="Context and limits" note={note} run={() => limits.setOpen(true)} />
  ) : null;
}

const MODES = { headed: { label: "Headed", Icon: Monitor }, headless: { label: "Headless", Icon: Cpu } };

function OpenTerminal() {
  const controls = useComposerControls();
  const mode = controls?.runtimeMode ? MODES[controls.runtimeMode] : null;
  const door = controls?.terminal;
  if (door) return (
    <PlusRow icon={<Terminal aria-hidden="true" />} label={door.label} note={door.disabledReason ?? mode?.label} testId="composer-terminal-door"
      disabled={Boolean(door.disabledReason)} run={(trusted) => door.onOpen({ trusted })} />
  );
  return mode ? (
    <DropdownMenuLabel className="lens-composer-pop-fact" data-runtime-mode={controls!.runtimeMode}><mode.Icon aria-hidden="true" /><span>{mode.label}</span></DropdownMenuLabel>
  ) : null;
}

function Brief() {
  const brief = useComposerControls()?.brief;
  return brief ? (
    <PlusRow icon={<Info aria-hidden="true" />} label="Brief" note={brief.disabledReason} testId="composer-brief-button" run={brief.open ?? undefined} />
  ) : null;
}

// What stands under the box, where the chat is too small for that line.

function ModelRow() {
  const controls = useComposerControls();
  const words = useModelInWords();
  return useComposerFrame()?.small && controls?.model
    ? <PlusRow icon={<Sparkles aria-hidden="true" />} label="Model" note={words} run={controls.openModel} /> : null;
}

function ScopedProjectRow({ scope }: { scope: ChatProjectScopeAction }) {
  const setOpen = useComposerControls()?.project.setOpen;
  const { choices } = useProjectChoices(scope);
  return <PlusRow icon={<Layers aria-hidden="true" />} label="Project" note={scope.disabledReason ?? projectScopeLabel(scope, choices)}
    disabled={Boolean(scope.disabledReason)} run={() => setOpen?.(true)} />;
}

function ProjectRow() {
  const small = useComposerFrame()?.small;
  const { projectScope, workingDirectory } = useChatContract().core.composer;
  const project = workingDirectory?.project?.trim();
  if (!small) return null;
  if (projectScope) return <ScopedProjectRow scope={projectScope} />;
  return project ? (
    <DropdownMenuLabel className="lens-composer-pop-fact"><Layers aria-hidden="true" /><span>{project}</span></DropdownMenuLabel>
  ) : null;
}

function PermissionRow() {
  const words = usePermissionInWords();
  const open = useComposerControls()?.openPermissions;
  return useComposerFrame()?.small && words
    ? <PlusRow icon={<ShieldCheck aria-hidden="true" />} label="Permissions" note={words} run={open} /> : null;
}

function HowItIsSent() {
  const addOns = useChatContract().addOns.custom.filter((addOn) => addOn.capability.available);
  return useComposerFrame()?.small ? addOns.map((addOn) => (
    <DropdownMenuLabel key={addOn.id} className="lens-composer-pop-fact"><Info aria-hidden="true" /><span>{addOn.label}</span></DropdownMenuLabel>
  )) : null;
}

export const CHAT_EXTENSION_META: ExtensionMeta = {
  id: "lens.chat",
  name: "Chat",
  description: "The chat and its message composer.",
  status: "installed",
  Icon: MessageSquare,
};

export function registerComposerItems({ chips }: Pick<ExtensionHost, "chips">): void {
  chips.register({ id: "status", label: "What happens now", place: "bar-left", order: 10, Render: Status });
  chips.register({ id: "command", label: "Running command", place: "bar-left", order: 20, Render: RunningCommand });
  chips.register({ id: "later", label: "Let it wait", place: "bar-right", order: 10, Render: LetItWait });
  chips.register({ id: "waiting", label: "Waiting messages", place: "bar-right", order: 20, Render: Waiting });
  chips.register({ id: "files", label: "Files", place: "bar-right", order: 30, Render: Files });
  chips.register({ id: "project", label: "Project", place: "under-left", order: 10, Render: Project });
  chips.register({ id: "channel", label: "Channel", place: "under-left", order: 20, Render: Channel });
  chips.register({ id: "add-ons", label: "How it is sent", place: "under-left", order: 30, Render: AddOns });
  chips.register({ id: "room", label: "Context left", place: "under-right", order: 10, Render: Room });
  chips.register({ id: "permission", label: "Permissions", place: "under-right", order: 20, Render: Permission });
  chips.register({ id: "model", label: "Model", place: "under-right", order: 30, Render: Model });
  chips.register({ id: "add-file", label: "Add a file", place: "plus", order: 10, Render: AddFile });
  chips.register({ id: "mention", label: "Mention someone", place: "plus", order: 20, Render: Mention });
  chips.register({ id: "link-channel", label: "Link a channel", place: "plus", order: 30, Render: LinkChannel });
  chips.register({ id: "slash", label: "Command or skill", place: "plus", order: 40, Render: Command });
  chips.register({ id: "this-chat", label: "This chat", place: "plus", order: 50, Render: ThisChat });
  chips.register({ id: "limits", label: "Context and limits", place: "plus", order: 60, Render: Limits });
  chips.register({ id: "terminal", label: "Terminal", place: "plus", order: 70, Render: OpenTerminal });
  chips.register({ id: "brief", label: "Brief", place: "plus", order: 80, Render: Brief });
  chips.register({ id: "model-row", label: "Model", place: "plus", order: 52, Render: ModelRow });
  chips.register({ id: "project-row", label: "Project", place: "plus", order: 54, Render: ProjectRow });
  chips.register({ id: "permission-row", label: "Permissions", place: "plus", order: 56, Render: PermissionRow });
  chips.register({ id: "add-ons-row", label: "How it is sent", place: "plus", order: 58, Render: HowItIsSent });
  chips.register({ id: "options", label: "How the model works", place: "model-menu", order: 10, Render: ModelMenuOptions });
}
