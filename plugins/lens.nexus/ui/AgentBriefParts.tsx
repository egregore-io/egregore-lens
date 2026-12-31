/** The parts of the agent brief that list something: what happened, files, others, access, the session. */
import { StackMotion } from "@/ui/design/motion/StackMotion";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Archive, Blocks, BookOpen, CalendarDays, Compass, FileText, Globe, Image, LayoutGrid, Layers, Network, SquareTerminal, type LucideIcon } from "lucide-react";
import { Identicon, LineFigure, type LineSheet } from "@/ui/design/primitives";
import { useAgentAccessFact } from "./agentAccessStore";
import type {
  AgentHelperFact,
  AgentTimelineEventFact,
  ChatFileAction,
  ChatFileFact,
} from "./agentSessionFacts";
import { formatHelperElapsed } from "./chatHeaderCardModel";
import type { NexusUi } from "./runtime";

const DONE: Readonly<Record<ChatFileAction, string>> = { created: "Made", edited: "Changed", read: "Read" };

export function clock(epochMs: number): string {
  const date = new Date(epochMs < 1e11 ? epochMs * 1000 : epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** A day and a time, as one says it. */
export function dayAndClock(epochMs: number, now = Date.now()): string {
  const at = new Date(epochMs < 1e11 ? epochMs * 1000 : epochMs);
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(new Date(now)) - day(at)) / 86_400_000);
  const name = days === 0 ? "Today" : days === 1 ? "Yesterday" : at.toLocaleDateString(undefined, { day: "numeric", month: "long" });
  return `${name} ${clock(at.getTime())}`;
}

export function ago(epochMs: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - (epochMs < 1e11 ? epochMs * 1000 : epochMs)) / 1000));
  const said = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"} ago`;
  if (seconds < 60) return said(seconds, "second");
  if (seconds < 3600) return said(Math.round(seconds / 60), "minute");
  return seconds < 86_400 ? said(Math.round(seconds / 3600), "hour") : dayAndClock(epochMs, now);
}

/** A folder as one says it. A session folder of Nexus has only an ID, which is never shown. */
export function folderName(path: string): string {
  if (/[\\/]\.nexus[\\/]/.test(path)) return "Its own folder";
  return path.replace(/^(?:\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/, "~");
}

function fileIcon(name: string): LucideIcon {
  if (/\.(?:png|jpe?g|gif|webp|svg)$/i.test(name)) return Image;
  if (/\.html?$/i.test(name)) return LayoutGrid;
  return /\.(?:[cm]?[jt]sx?|py|rs|go|css|sh|json|toml|ya?ml|sql)$/i.test(name) ? SquareTerminal : FileText;
}

/* ---------- What happened ---------- */

const STRANDS = 7;

type Beat = Readonly<{ at: number; swing: number }>;

/** The line down the side: it swings where the person spoke, half as far where something else was. Only what is in sight is drawn. */
function drawTimeline({ ctx, width, height, time, ink, canvas }: LineSheet, beats: readonly Beat[]) {
  const from = canvas.getBoundingClientRect().top - (canvas.parentElement?.getBoundingClientRect().top ?? 0);
  const middle = width / 2;
  const near = beats.filter(({ at }) => at > from - 60 && at < from + height + 60);
  const steps = Array.from({ length: Math.ceil(height / 2) + 1 }, (_, step) => {
    const y = from + step * 2;
    return { y, swing: near.reduce((most, beat) => Math.max(most, beat.swing * Math.exp(-(((y - beat.at) / 17) ** 2))), 0.07) };
  });
  ctx.strokeStyle = ink;
  for (let strand = 0; strand < STRANDS; strand += 1) {
    const place = strand / (STRANDS - 1);
    ctx.globalAlpha = 0.85 * (1 - place * 0.72);
    ctx.lineWidth = strand ? 0.75 : 1.1;
    ctx.beginPath();
    for (const { y, swing } of steps) {
      ctx.lineTo(middle + (middle - 5) * swing * (1 - place * 0.84) * Math.sin(y * 0.17 + place * 1.5 - time * 0.5), y - from);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

const SWING: Readonly<Record<string, number>> = { now: 1.15, you: 1 };

export function BriefEvents({ now, helpers, events, faceOf, onFile }: {
  /** What it does right now. */
  now: string;
  helpers: readonly AgentHelperFact[];
  events: readonly AgentTimelineEventFact[];
  faceOf: (name: string) => string;
  onFile: (path: string) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [beats, setBeats] = useState<readonly Beat[]>([]);
  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    const measure = () => {
      const measured = [...box.querySelectorAll<HTMLElement>("[data-kind]")].map((row) => ({
        at: row.offsetTop + ((row.firstElementChild as HTMLElement | null)?.offsetHeight ?? row.offsetHeight) / 2 + 7,
        swing: SWING[row.dataset.kind ?? ""] ?? 0.5,
      }));
      setBeats((before) => (JSON.stringify(before) === JSON.stringify(measured) ? before : measured));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(measure);
    sizes.observe(box);
    return () => sizes.disconnect();
  }, [events, now, helpers.length]);
  const draw = useCallback((sheet: LineSheet) => drawTimeline(sheet, beats), [beats]);
  return (
    <div className="nx-brief-timeline" ref={list}>
      <StackMotion within={list} news="first" stamp={events.map(({ id }) => id).join("\n")} pieces={(within) => within.querySelectorAll(":scope > .nx-brief-event:not([data-kind=\"now\"])")} />
      <span className="nx-brief-timeline-wave" aria-hidden="true">
        <LineFigure draw={draw} />
      </span>
      {now ? (
        <div className="nx-brief-event" data-kind="now">
          <span className="nx-brief-event-said">{now}</span>
          <time>now</time>
        </div>
      ) : null}
      {helpers.length ? <div className="nx-brief-event-helpers"><BriefHelpers helpers={helpers} /></div> : null}
      {events.map((event) => {
        const time = <time>{clock(event.when)}</time>;
        if (event.kind === "file" && event.filePath) {
          const Icon = fileIcon(event.title);
          return (
            <button key={event.id} type="button" className="nx-brief-event" data-kind="file" title={event.filePath} onClick={() => onFile(event.filePath!)}>
              <span className="nx-brief-event-body">
                <Icon aria-hidden="true" />
                <b>{event.title}</b>
                {event.fileAction && event.fileAction !== "created" ? <small>{DONE[event.fileAction].toLowerCase()}</small> : null}
              </span>
              {time}
            </button>
          );
        }
        return (
          <div key={event.id} className="nx-brief-event" data-kind={event.kind}>
            {event.kind === "you" ? (
              <span className="nx-brief-event-said">{event.title}</span>
            ) : (
              <span className="nx-brief-event-body">
                {event.kind === "message" && event.actor
                  ? <><Identicon seed={faceOf(event.actor)} className="nx-brief-event-face" /><b>{event.actor}</b></>
                  : <Layers aria-hidden="true" />}
                <em>{event.title}</em>
              </span>
            )}
            {time}
          </div>
        );
      })}
    </div>
  );
}

export function BriefHelpers({ helpers }: { helpers: readonly AgentHelperFact[] }) {
  return (
    <>
      {helpers.map((helper) => (
        <div key={helper.id} className="nx-brief-helper-row">
          <i className="nx-brief-pulse-dot" aria-hidden="true" />
          <span className="nx-brief-helper-main">
            <b>{helper.name}</b>
            {helper.task ? <small>{helper.task}</small> : null}
          </span>
          <small className="nx-brief-helper-meta">
            {helper.model ? <>{helper.model}<br /></> : null}
            {formatHelperElapsed(helper.startedAt)}
          </small>
        </div>
      ))}
    </>
  );
}

/* ---------- Files ---------- */

export function BriefFiles({ files, stepBegan, none, onOpen }: {
  files: readonly ChatFileFact[];
  /** When the person spoke last: what came after belongs to the present step. */
  stepBegan: number;
  none: string;
  onOpen: (path: string) => void;
}) {
  if (!files.length) return <p className="nx-brief-note">{none}</p>;
  const groups = [
    ["In this step", files.filter(({ createdAt }) => (createdAt ?? 0) >= stepBegan)],
    ["Before", files.filter(({ createdAt }) => (createdAt ?? 0) < stepBegan)],
  ] as const;
  return (
    <>
      {groups.map(([title, group]) => group.length ? (
        <section key={title}>
          <h3 className="nx-brief-group-title">{title}</h3>
          {group.map((file) => {
            const Icon = fileIcon(file.name);
            return (
              <button key={file.id} type="button" className="nx-brief-file-row" title={file.path} onClick={() => onOpen(file.path)}>
                <Icon aria-hidden="true" />
                <span>
                  <b>{file.name}</b>
                  <small>{DONE[file.action]}{file.createdAt ? `, ${clock(file.createdAt)}` : ""}</small>
                </span>
              </button>
            );
          })}
        </section>
      ) : null)}
    </>
  );
}

/* ---------- From others ---------- */

export function BriefMessages({ messages, faceOf, none }: {
  messages: readonly AgentTimelineEventFact[];
  faceOf: (name: string) => string;
  none: string;
}) {
  if (!messages.length) return <p className="nx-brief-note">{none}</p>;
  return (
    <>
      {messages.map((message) => (
        <div key={message.id} className="nx-brief-message">
          <Identicon seed={faceOf(message.actor ?? "")} className="nx-brief-message-face" />
          <span>
            <b>{message.actor ?? "Message"}</b> <time>{clock(message.when)}</time>
            <p>{message.title}</p>
          </span>
        </div>
      ))}
    </>
  );
}

/* ---------- Facts: a name, what it is, and what can be done ---------- */

export function BriefFact({ name, children, title, action }: {
  name: string;
  children: ReactNode;
  title?: string;
  action?: ReactNode;
}) {
  return (
    <div className="nx-brief-fact">
      <span title={title}>
        <b>{name}</b>
        <small>{children}</small>
      </span>
      {action}
    </div>
  );
}

export function BriefAccess({ ui, agentId, harness, harnessName, cwd, remote }: {
  ui: NexusUi;
  agentId: string | null;
  harness: string;
  harnessName: string;
  cwd: string | null;
  remote: boolean;
}) {
  const { access, status } = useAgentAccessFact(ui, { agentId, harness, cwd, remote });
  if (!access) {
    return <p className="nx-brief-note">{status === "unavailable" ? "What it may touch is not known right now." : "Reading what it may touch…"}</p>;
  }
  const facts: readonly (readonly [string, string | null])[] = [
    ["Internet", access.network ? access.network.filter(({ on }) => on).map(({ name }) => name).join(", ") || "Closed" : null],
    ["How it asks", access.mode?.value ?? null],
    ["Allowed", access.rules?.allow.length ? access.rules.allow.join(", ") : null],
    ["Never", access.rules?.deny.length ? access.rules.deny.join(", ") : null],
    ["Hooks", access.hooks ? [access.hooks.nexus.length ? `Nexus, ${access.hooks.nexus.length}` : null, ...access.hooks.own].filter(Boolean).join(", ") || "None" : null],
    ["Plugins of the program", access.plugins ? access.plugins.join(", ") || "None" : null],
  ];
  // A session has one folder of its own, even when it is reported twice.
  const folders = access.folders.filter(({ path }, at) =>
    access.folders.findIndex((other) => folderName(other.path) === folderName(path)) === at);
  const known = facts.filter((fact): fact is readonly [string, string] => fact[1] !== null);
  return (
    <>
      <h3 className="nx-brief-group-title">Folders</h3>
      {folders.length
        ? folders.map((folder) => (
          <BriefFact key={folder.path} name={folderName(folder.path)} title={folder.path}>
            {folder.mode === "r" ? "Only reads" : "Reads and writes"}
          </BriefFact>
        ))
        : <p className="nx-brief-note">No folder is reported.</p>}
      {known.length ? <h3 className="nx-brief-group-title">Set by {harnessName || "the program"}</h3> : null}
      {known.map(([name, value]) => <BriefFact key={name} name={name} title={value}>{value}</BriefFact>)}
      <p className="nx-brief-note">Lens shows this, it is changed in {harnessName || "the program"} itself.</p>
    </>
  );
}

/** Another way to the provider is set in place; the field stays shut until it is asked for. */
export function BriefProviderWay({ own, children }: { own: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <BriefFact
        name="Way to the provider"
        action={
          <button type="button" className="nx-brief-notice-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Done" : own ? "Change" : "Own way"}
          </button>
        }
      >
        {own ? "A way of its own" : "The way of its account"}
      </BriefFact>
      {open ? children : null}
    </>
  );
}

const ABILITIES: Readonly<Record<string, string>> = {
  prompt: "write to it",
  observe: "see what it does",
  attach: "open its terminal",
  model: "change the model",
  compact: "make room",
  steer: "tell it something in between",
  interrupt: "stop a step",
};

/** What a session offers, as one says it. What has no words here is left out. */
export function abilitiesInWords(capabilities: readonly string[]): string {
  const said = Object.keys(ABILITIES).filter((name) => capabilities.includes(name)).map((name) => ABILITIES[name]).join(", ");
  return said.charAt(0).toUpperCase() + said.slice(1);
}

const PROVIDER_ICONS: readonly (readonly [RegExp, LucideIcon])[] = [
  [/nexus/i, Network],
  [/lens/i, Compass],
  [/inbox|mail|message/i, Archive],
  [/memory|docs|library|wiki/i, BookOpen],
  [/browser|web|chrome/i, Globe],
  [/calendar|schedule/i, CalendarDays],
  [/pixel|image|design|draw/i, Image],
];

/** The picture of an MCP follows from what its name says it is about. */
export function ProviderIcon({ id }: { id: string }) {
  const Icon = PROVIDER_ICONS.find(([word]) => word.test(id))?.[1] ?? Blocks;
  return <Icon aria-hidden="true" />;
}
