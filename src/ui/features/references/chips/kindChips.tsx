// One chip per kind, each with its peek and its click (Earl 2026-11-25:
// "hover shows, click goes to where the thing lives"; "hover should work for
// every chip too"). References in text draw these, and so does every place
// in the app that shows a ticket, decision, channel, agent or file as a chip.
import type { MouseEvent, ReactElement } from "react";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { openExternalEditor } from "@/runtime/implementations/tauriCommands";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { ticketStage, ticketStatusLabel } from "./ticketStatus";
import {
  openReference,
  openScopedReference,
  resolveScopedName,
  scopedReferenceStyle,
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
  const open = () => {
    openReference(reference, context);
  };
  return (
    <ReferencePeek
      target={{ kind: "ticket", alias }}
      actions={{ place: task?.project ? `${task.project} · Action Board` : "Action Board", open, copy: written }}
      label={`${alias} preview`}
    >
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
  const open = () => {
    openReference(reference, context);
  };
  return (
    <ReferencePeek target={{ kind: "decision", alias }} actions={{ place: "Decisions", open, copy: written }} label={`${alias} preview`}>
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

export function openFileInApp(path: string): void {
  requestPaneActivation(FILES_SURFACE_ID, { reveal: true });
  requestExplorerFileOpen(path);
}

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
  // A path outside the project folders draws the unavailable chip: nothing was read.
  const blocked = state?.status === "blocked";
  const missing = state?.status === "missing" || blocked;
  const folder = state?.status === "ready" && state.data.folder;
  // Unavailable (missing, or outside the project folders): the chip opens nothing.
  const open = missing ? () => undefined : () => openFileInApp(path);
  return (
    <ReferencePeek
      target={{ kind: "file", path, ...(line ? { line } : {}) }}
      actions={missing
        ? { place: "File unavailable" }
        : { place: line ? `Files, line ${line}` : "Files", open, copy: written, extra: { label: "External", run: () => openFileExternally(path) } }}
      label={`${path} preview`}
      pinnable={!missing}
    >
      <ReferenceChip
        as="a"
        kind="file"
        written={written}
        label={label ?? fileChipLabel(path)}
        {...(line && !label ? { suffix: `:${line}` } : {})}
        mark={<FileMark type={missing ? "missing" : folder ? "folder" : fileMarkType(path)} />}
        state={blocked ? "blocked" : missing ? "missing" : null}
        description={blocked ? "not readable here" : missing ? "not found" : undefined}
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
  const style = scopedReferenceStyle(reference.kind) ?? "link";
  const open = () => {
    openScopedReference(reference, entry, scope);
  };
  const name = reference.value;
  const label = style === "link" ? `${reference.text.slice(0, reference.text.length - reference.value.length)}${name.slice(0, 8)}` : name;
  const place =
    style === "agent" ? `${name}’s lane`
      : style === "channel" ? `&${name}`
        : `${entry.label.replace(/^#\s*/, "&").replace(/^✉\s*/, "DM with ")}, at the message`;
  return (
    <ReferencePeek target={{ kind: "scoped", style, reference, entry, scope }} actions={{ place, open, copy: reference.text }} label={`${reference.text} preview`}>
      <ReferenceChip
        kind={style === "agent" ? "agent" : style === "channel" ? "channel" : "link"}
        written={reference.text}
        label={label}
        mark={style === "agent" ? <AgentMark name={name} /> : style === "channel" ? <ChannelMark /> : <MessageMark />}
        referenceKind={reference.kind}
        className="lens-ref-link"
        onClick={clickOnly(open)}
      />
    </ReferencePeek>
  );
}

/**
 * A person or agent the app names (an assignee, who answered a decision).
 * Where a Nexus owner knows the name in this scope it is that agent's chip
 * (its peek, its lane on click); otherwise an avatar chip whose peek says
 * who it is here.
 */
export function PersonChip({ name, scope = null, role }: { name: string; scope?: ReferenceScope | null; role?: string }) {
  const inside = useInsidePeek();
  const known = inside ? null : resolveScopedName("agent", name, scope);
  if (known) return <ScopedChip reference={known.reference} entry={known.entry} scope={scope} />;
  const chip = (
    <ReferenceChip as="span" kind="agent" written={name} label={name === "user" ? "you" : name} mark={<AgentMark name={name} />} />
  );
  return (
    <ReferencePeek target={{ kind: "person", name, ...(role ? { role } : {}) }} actions={{ place: role ?? name, copy: name }} label={`${name} preview`}>
      {chip}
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
  anchor,
  children,
}: {
  ticket?: string;
  decision?: string;
  file?: { path: string; line?: number };
  /** `projectId`: the project whose Nexus agents may know this name (read when the peek opens). */
  person?: { name: string; role?: string; projectId?: string | null };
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
      <ReferencePeek anchor={anchor} target={{ kind: "ticket", alias: ticket }} actions={{ place: "Action Board", open: () => void openReference(reference, context), copy: ticket }} label={`${ticket} preview`}>
        {children}
      </ReferencePeek>
    );
  }
  if (decision) {
    const reference: Reference = { kind: "decision", text: decision, value: decision, alias: decision };
    return (
      <ReferencePeek anchor={anchor} target={{ kind: "decision", alias: decision }} actions={{ place: "Decisions", open: () => void openReference(reference, context), copy: decision }} label={`${decision} preview`}>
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
  if (person) {
    const known = resolveScopedName("agent", person.name, scope);
    if (known) {
      return (
        <ReferencePeek
          anchor={anchor}
          target={{ kind: "scoped", style: "agent", reference: known.reference, entry: known.entry, scope }}
          actions={{ place: `${person.name}’s lane`, open: () => void openScopedReference(known.reference, known.entry, scope), copy: `@${person.name}` }}
          label={`${person.name} preview`}
        >
          {children}
        </ReferencePeek>
      );
    }
    return (
      <ReferencePeek
          anchor={anchor}
        target={{ kind: "person", name: person.name, ...(person.role ? { role: person.role } : {}), projectId: person.projectId ?? null, scope }}
        actions={{ place: person.role ?? person.name, copy: person.name }}
        label={`${person.name} preview`}
      >
        {children}
      </ReferencePeek>
    );
  }
  return children;
}
