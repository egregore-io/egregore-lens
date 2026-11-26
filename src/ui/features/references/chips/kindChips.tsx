// One chip per kind, each with its peek and its click (Earl 2026-11-25:
// "hover shows, click goes to where the thing lives"; "hover should work for
// every chip too"). References in text draw these, and so does every place
// in the app that shows a ticket, decision, channel, agent or file as a chip.
import { useContext, useSyncExternalStore, type MouseEvent, type ReactElement } from "react";
import { AgentLaneOpened, useReferenceScope } from "../ReferenceScope";
import { useProjectReferenceScope } from "../useProjectReferenceScope";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { openExternalEditor } from "@/runtime/implementations/tauriCommands";
import { goToSource, openFileInApp, sourceLabel, type SourceTarget } from "./referenceSource";
import { openReferenceOverlay, type OverlayTarget } from "./referenceOverlay";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/ui/design/primitives";
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { toast } from "@/stores/toasts";
import { ticketStage, ticketStatusLabel } from "./ticketStatus";
import {
  openReference,
  openScopedReference,
  resolveScopedName,
  scopedReferenceStyle,
  subscribeScopedReferences,
  scopedReferencesRevision,
  type Reference,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import { useReferenceData } from "./referenceData";
import { aliasKey, aliasLoader, fileKey, fileLoader, type AliasTarget, type FileFacts } from "./referenceLoaders";
import {
  AgentMark,
  ChannelMark,
  DecisionMark,
  FileMark,
  fileChipLabel,
  fileMarkType,
  MessageMark,
  ReferenceChip,
  TicketMark,
  type ChipState,
} from "./ReferenceChip";
import { ReferencePeek, useInsidePeek } from "./ReferencePeek";

function useOpenContext() {
  const layout = useLayoutPortOptional();
  const navigation = useNavigationOptional();
  return { ...(layout ? { layout } : {}), ...(navigation ? { navigation } : {}) };
}

/** Inside a card or a row: the chip opens its thing, nothing around it does. */
function clickOnly(open: () => void) {
  return (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    open();
  };
}

/**
 * The right-click menu every reference has (Earl: "rightclicking it then go
 * to source should go to it"): Go to source, Open in overlay where the kind
 * has one, Open in right rail for a ticket, Copy link and Copy id or path.
 * The menu key and Shift+F10 open it from the keyboard (the platform's
 * context-menu event on the focused chip).
 */
function ReferenceMenu({ source, overlay, rail, link, id, idLabel = "Copy id", children }: {
  source: SourceTarget | null;
  overlay?: OverlayTarget;
  rail?: string;
  link: string;
  id: string;
  idLabel?: string;
  children: ReactElement;
}) {
  const context = useOpenContext();
  const inside = useInsidePeek();
  if (inside) return children;
  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).catch((error: unknown) => toast({ kind: "error", message: `Could not copy ${text}. ${String(error)}` }));
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        {source ? <ContextMenuItem onSelect={() => void goToSource(source, context)}>{sourceLabel(source)}</ContextMenuItem> : null}
        {overlay ? <ContextMenuItem onSelect={() => void openReferenceOverlay(overlay)}>Open in overlay</ContextMenuItem> : null}
        {rail && context.layout ? <ContextMenuItem onSelect={() => context.layout && openTaskTab(context.layout, rail)}>Open in right rail</ContextMenuItem> : null}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => copy(link)}>Copy link</ContextMenuItem>
        <ContextMenuItem onSelect={() => copy(id)}>{idLabel}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ---- ticket ----------------------------------------------------------------

export function TicketChip({ alias, written = alias, referenceKind = "ticket" }: { alias: string; written?: string; referenceKind?: string }) {
  const context = useOpenContext();
  const state = useReferenceData<AliasTarget>(aliasKey(alias), aliasLoader(alias, "task"));
  const task = state?.status === "ready" && state.data.kind === "task" ? state.data.task : null;
  const stage = task ? ticketStage(task) : null;
  const chipState: ChipState | null =
    state?.status === "missing" ? "missing"
      : stage === "done" ? "done"
        : stage === "cancelled" ? "cancelled"
          : state?.status === "loading" ? "loading" : null;
  const reference: Reference = { kind: "ticket", text: written, value: alias, alias };
  // A click opens the ticket over the window (Earl: "Modal overlay"); where no
  // overlay is mounted, the right rail. Never a split.
  const open = () => {
    if (!openReferenceOverlay({ kind: "ticket", alias })) openReference(reference, context);
  };
  const source: SourceTarget = { kind: "ticket", alias };
  return (
    <ReferencePeek
      target={{ kind: "ticket", alias }}
      actions={{ place: "Overlay", open, copy: written, sourceLabel: sourceLabel(source), source: () => void goToSource(source, context) }}
      label={`${alias} preview`}
      anchor="text"
    >
      <ReferenceMenu source={source} overlay={{ kind: "ticket", alias }} rail={alias} link={written} id={alias}>
      <ReferenceChip
        kind="ticket"
        written={written}
        label={alias}
        mark={<TicketMark status={task?.status ?? null} scope={task?.egregoreProjectId ?? ""} />}
        state={chipState}
        description={task ? ticketStatusLabel(task) : chipState === "missing" ? "not found" : undefined}
        referenceKind={referenceKind}
        className="lens-ref-link"
        onClick={clickOnly(open)}
      />
      </ReferenceMenu>
    </ReferencePeek>
  );
}

// ---- decision --------------------------------------------------------------

export function DecisionChip({ alias, written = alias, referenceKind = "decision" }: { alias: string; written?: string; referenceKind?: string }) {
  const context = useOpenContext();
  const state = useReferenceData<AliasTarget>(aliasKey(alias), aliasLoader(alias, "decision"));
  const decision = state?.status === "ready" && state.data.kind === "decision" ? state.data.decision : null;
  const chipState: ChipState | null =
    state?.status === "missing" ? "missing"
      : decision?.state === "withdrawn" ? "withdrawn"
        : state?.status === "loading" ? "loading" : null;
  const reference: Reference = { kind: "decision", text: written, value: alias, alias };
  // A click opens its card over the window (answerable there); else its Decisions tab.
  const open = () => {
    if (!openReferenceOverlay({ kind: "decision", alias })) openReference(reference, context);
  };
  const source: SourceTarget = { kind: "decision", alias };
  return (
    <ReferencePeek target={{ kind: "decision", alias }} actions={{ place: "Overlay", open, copy: written, sourceLabel: sourceLabel(source), source: () => void goToSource(source, context) }} label={`${alias} preview`} anchor="text">
      <ReferenceMenu source={source} overlay={{ kind: "decision", alias }} link={written} id={alias}>
      <ReferenceChip
        kind="decision"
        written={written}
        label={alias}
        mark={<DecisionMark state={decision?.state ?? null} />}
        state={chipState}
        description={decision ? decision.state : chipState === "missing" ? "not found" : undefined}
        referenceKind={referenceKind}
        className="lens-ref-link"
        onClick={clickOnly(open)}
      />
      </ReferenceMenu>
    </ReferencePeek>
  );
}

// ---- file ------------------------------------------------------------------

/** The old file card's second action, kept on the pinned peek: the external editor. */
export function openFileExternally(path: string): void {
  void openExternalEditor(path).catch((error: unknown) => {
    console.error("Failed to open local path externally", error);
  });
}

export { openFileInApp } from "./referenceSource";

/**
 * A local file: its name (and telling folder), a type mark, `:line` when one
 * is named; dashed when nothing is at the path now. Opens in Files.
 */
export function FileChip({
  path,
  line,
  written,
  label,
  href,
  className,
  onClick,
}: {
  path: string;
  line?: number;
  /** As written (the whole path, or an author's link text). */
  written: string;
  /** The author's own link text, when it is not the path itself. */
  label?: string;
  href?: string;
  className?: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const state = useReferenceData<FileFacts>(fileKey(path), fileLoader(path));
  const missing = state?.status === "missing";
  const folder = state?.status === "ready" && state.data.folder;
  const open = missing ? () => undefined : () => openFileInApp(path);
  return (
    <ReferencePeek
      target={{ kind: "file", path, ...(line ? { line } : {}) }}
      actions={missing
        ? { place: "File unavailable" }
        : { place: line ? `Files, line ${line}` : "Files", open, copy: written, extra: { label: "External", run: () => openFileExternally(path) } }}
      label={`${path} preview`}
      pinnable={!missing}
      anchor="text"
    >
      <ReferenceMenu source={missing ? null : { kind: "file", path, ...(line ? { line } : {}) }} link={written} id={path} idLabel="Copy path">
      <ReferenceChip
        as="a"
        kind="file"
        written={written}
        label={label ?? fileChipLabel(path)}
        {...(line && !label ? { suffix: `:${line}` } : {})}
        mark={<FileMark type={missing ? "missing" : folder ? "folder" : fileMarkType(path)} />}
        state={missing ? "missing" : null}
        description={missing ? "not found" : undefined}
        className={["lens-markdown-link lens-markdown-link-local", className].filter(Boolean).join(" ")}
        data-lens-local-path-link="true"
        {...(missing ? { "aria-disabled": true } : { href: href ?? path })}
        onClick={(event: MouseEvent<HTMLElement>) => {
          if (missing) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          onClick?.(event as MouseEvent<HTMLAnchorElement>);
          if (event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          open();
        }}
      />
      </ReferenceMenu>
    </ReferencePeek>
  );
}

// ---- agents, channels, Nexus links (a plugin's declared kinds) --------------

export function ScopedChip({
  reference,
  entry,
  scope,
}: {
  reference: Reference;
  entry: ScopedReferenceEntry;
  scope: ReferenceScope | null;
}) {
  const laneOpened = useContext(AgentLaneOpened);
  const style = scopedReferenceStyle(reference.kind) ?? "link";
  const context = useOpenContext();
  const overlay: OverlayTarget | undefined = style === "link" ? { kind: "message", reference, entry, scope } : undefined;
  const source: SourceTarget = { kind: "scoped", reference, entry, scope };
  // A channel opens the channel, an agent its lane; a message opens over the
  // window with the messages around it (else where it was said).
  const open = () => {
    if (overlay && openReferenceOverlay(overlay)) return;
    if (openScopedReference(reference, entry, scope) && style === "agent") laneOpened?.();
  };
  const name = reference.value;
  const label = style === "link" ? `${reference.text.slice(0, reference.text.length - reference.value.length)}${name.slice(0, 8)}` : name;
  const place =
    style === "agent" ? `${name}’s lane`
      : style === "channel" ? `&${name}`
        : `${entry.label.replace(/^#\s*/, "&").replace(/^✉\s*/, "DM with ")}, at the message`;
  return (
    <ReferencePeek target={{ kind: "scoped", style, reference, entry, scope }} actions={{ place: overlay ? "Overlay" : place, open, copy: reference.text, sourceLabel: sourceLabel(source), source: () => void goToSource(source, context) }} label={`${reference.text} preview`} anchor="text">
      <ReferenceMenu source={source} {...(overlay ? { overlay } : {})} link={reference.text} id={style === "link" ? reference.text : reference.value}>
      <ReferenceChip
        kind={style === "agent" ? "agent" : style === "channel" ? "channel" : "link"}
        written={reference.text}
        label={label}
        mark={style === "agent" ? <AgentMark name={name} /> : style === "channel" ? <ChannelMark /> : <MessageMark />}
        referenceKind={reference.kind}
        className="lens-ref-link"
        onClick={clickOnly(open)}
      />
      </ReferenceMenu>
    </ReferencePeek>
  );
}

/**
 * A person or agent the app names (an assignee, who answered a decision).
 * Where a Nexus owner knows the name in this scope it is that agent's chip
 * (its peek, its lane on click); otherwise an avatar chip whose peek says
 * who it is here.
 */
function usePersonReference(name: string, projectId?: string | null, supplied?: ReferenceScope | null) {
  const ambient = useReferenceScope();
  const inherited = supplied ?? (projectId && ambient?.projectId !== projectId ? null : ambient);
  const project = useProjectReferenceScope(inherited ? null : projectId ?? null);
  const scope = inherited ?? project;
  useSyncExternalStore(subscribeScopedReferences, scopedReferencesRevision, scopedReferencesRevision);
  return { known: resolveScopedName("agent", name, scope), scope };
}

export function PersonChip({ name, scope: supplied, role, projectId, agent = true }: {
  name: string; scope?: ReferenceScope | null; role?: string; projectId?: string | null; agent?: boolean;
}) {
  const { known, scope } = usePersonReference(name, agent ? projectId : null, supplied);
  if (agent && known) return <ScopedChip reference={known.reference} entry={known.entry} scope={scope} />;
  return (
    <ReferencePeek target={{ kind: "person", name, role }} actions={{ place: role ?? name, copy: name }} label={`${name} preview`}>
      <ReferenceChip as="span" kind="agent" written={name} label={name === "user" ? "you" : name} mark={<AgentMark name={name} />} />
    </ReferencePeek>
  );
}

type NamedPerson = { name: string; role?: string; projectId?: string | null };

function PersonReferencePeek({ person, scope: supplied, openOnClick, anchor, children }: {
  person: NamedPerson; scope?: ReferenceScope | null; openOnClick: boolean; anchor?: "inline" | "row"; children: ReactElement;
}) {
  const { name, role, projectId } = person;
  const { known, scope } = usePersonReference(name, projectId, supplied);
  const laneOpened = useContext(AgentLaneOpened);
  if (!known) return (
    <ReferencePeek anchor={anchor} target={{ kind: "person", name, role }} actions={{ place: role ?? name, copy: name }} label={`${name} preview`}>
      {children}
    </ReferencePeek>
  );
  const open = () => {
    if (openScopedReference(known.reference, known.entry, scope)) laneOpened?.();
  };
  return (
    <ReferencePeek anchor={anchor} target={{ kind: "scoped", style: "agent", ...known, scope }}
      actions={{ place: `${name}’s lane`, open, copy: `@${name}`, sourceLabel: "Open chat", source: open }} label={`${name} preview`}>
      {openOnClick
        ? <button type="button" className="lens-agent-lane-trigger" aria-label={`Open ${name}’s lane`} onClick={clickOnly(open)}>{children}</button>
        : children}
    </ReferencePeek>
  );
}

/**
 * The peek alone, around an element the app already draws (an assignee
 * avatar, a menu button, a recipient chip): it keeps its own look and click;
 * hovering or focusing it shows the peek after the delay.
 */
export function PeekFor({
  ticket,
  decision,
  file,
  person,
  channel,
  scope = null,
  openOnClick = false,
  anchor,
  children,
}: {
  ticket?: string;
  decision?: string;
  file?: { path: string; line?: number };
  /** `projectId`: the project whose Nexus agents may know this name (read when the peek opens). */
  person?: NamedPerson;
  /** Make a passive agent face a lane button. Controls with their own click keep it. */
  openOnClick?: boolean;
  /** A channel by name, read as a plugin's channel in `scope` (its latest messages). */
  channel?: string;
  scope?: ReferenceScope | null;
  /** The element is another popup's trigger (a menu button, a context-menu row). */
  anchor?: "inline" | "row";
  children: ReactElement;
}) {
  const context = useOpenContext();
  if (ticket) {
    const reference: Reference = { kind: "ticket", text: ticket, value: ticket, alias: ticket };
    return (
      <ReferencePeek anchor={anchor} target={{ kind: "ticket", alias: ticket }}
        actions={{ place: "Overlay", open: () => { if (!openReferenceOverlay({ kind: "ticket", alias: ticket })) openReference(reference, context); }, copy: ticket, sourceLabel: "Go to board", source: () => void goToSource({ kind: "ticket", alias: ticket }, context) }}
        label={`${ticket} preview`}>
        {children}
      </ReferencePeek>
    );
  }
  if (decision) {
    const reference: Reference = { kind: "decision", text: decision, value: decision, alias: decision };
    return (
      <ReferencePeek anchor={anchor} target={{ kind: "decision", alias: decision }}
        actions={{ place: "Overlay", open: () => { if (!openReferenceOverlay({ kind: "decision", alias: decision })) openReference(reference, context); }, copy: decision, sourceLabel: "Go to board", source: () => void goToSource({ kind: "decision", alias: decision }, context) }}
        label={`${decision} preview`}>
        {children}
      </ReferencePeek>
    );
  }
  if (file) {
    return (
      <ReferencePeek anchor={anchor} target={{ kind: "file", ...file }} actions={{ place: "Files", open: () => openFileInApp(file.path), copy: file.path }} label={`${file.path} preview`}>
        {children}
      </ReferencePeek>
    );
  }
  if (channel) {
    const known = resolveScopedName("channel", channel, scope);
    if (!known) return children;
    return (
      <ReferencePeek
          anchor={anchor}
        target={{ kind: "scoped", style: "channel", reference: known.reference, entry: known.entry, scope }}
        actions={{ place: `&${channel}`, open: () => void openScopedReference(known.reference, known.entry, scope), copy: `&${channel}` }}
        label={`&${channel} preview`}
      >
        {children}
      </ReferencePeek>
    );
  }
  if (person) return <PersonReferencePeek person={person} scope={scope} anchor={anchor} openOnClick={openOnClick}>{children}</PersonReferencePeek>;
  return children;
}
