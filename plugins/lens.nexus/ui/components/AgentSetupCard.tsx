// Everything a new agent can be given, on one card. The new-chat page holds the choices and
// starts the agent; the card only shows them and changes them, so closing it loses nothing.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Asterisk, AtSign, ChevronDown, UserRound, Folder, Hash, KeyRound, Layers, Paperclip, Plus, RotateCw,
  SquareTerminal, StickyNote, Wrench, X,
} from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { useImageAttachment } from "@/ui/features/chat/attachments/useImageAttachment";
import type { ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
import { useCommentMentions, type CommentMentionControl } from "@/ui/features/comments/CommentMentions";
import { addProjectJobRole, isProjectRetiredJobRoleId, useProjectJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import type { AgentSetup, ChosenTool } from "../agentSetup";
import type { ChatProject } from "../firstChatLaunch";
import type { FirstModel } from "../harnessModels";
import { Identicon } from "../identicon";
import type { LaunchableHarness } from "../model";
import { makerName, type OpenCodeKeys as Keys } from "../opencodeKeys";
import type { SetupTools } from "../setupTools";
import { effortLabel, modelGroups, modelNote, nameOf, SEARCH_FROM } from "./FirstModel";
import { firstChatRoleText } from "./FirstChatRoles";
import { formatHarnessLabel, HarnessMark } from "./HarnessMark";
import { OpenCodeKeys } from "./OpenCodeKeys";
import { toolTitle } from "./profile/profileModel";
import { Act, Choice, Findable, MenuField, SetupMenu, SetupTile, Switch } from "./SetupMenu";
import "./agentSetupCard.css";

/** The programs with a place of their own, in this order. Every other one is under Others. */
const FRONT: readonly LaunchableHarness[] = ["claude", "codex", "opencode", "agy"];
const NAME_LENGTH = 24;

export type SetupProgram = Readonly<{
  kind: LaunchableHarness;
  /** Said before it can start; without `stops` it is only an offer. */
  need?: Readonly<{ text: string; action?: string; run?(): void; stops: boolean }>;
  runs: Readonly<{ headed: boolean; headless: boolean }>;
}>;

export type AgentSetupCardProps = {
  name: string;
  onName(name: string): void;
  onAnotherName(): void;
  programs: readonly SetupProgram[];
  kind: LaunchableHarness;
  onKind(kind: LaunchableHarness): void;
  project: string;
  projects: readonly ChatProject[];
  onProject(id: string): void;
  onCreateProject?(name: string): Promise<void>;
  role: string | null;
  onRole(id: string | null): void;
  model?: FirstModel | null;
  noModels: string;
  keys?: Keys;
  onSignIn?(): void;
  setup: AgentSetup;
  onSetup(change: Partial<AgentSetup>): void;
  tools: SetupTools;
  chosen: readonly ChosenTool[];
  channels: readonly string[];
  text: string;
  onText(text: string): void;
  files: ComposerDraft;
  mentions: CommentMentionControl;
  error: string | null;
  busy: boolean;
  ready: boolean;
  /** The chosen program is on the computer. */
  here: boolean;
  /** The menu the card opens with. */
  openAt?: "project";
  onStart(): void;
  onClose(): void;
};

const short = (kind: LaunchableHarness) => (formatHarnessLabel(kind) ?? kind).replace(/ Code$/, "");
const RUNS = [
  { terminal: true, label: "Terminal you can open", note: "See the program itself, and type in it" },
  { terminal: false, label: "In the background", note: "Only the chat, no terminal" },
] as const;

function Programs({ programs, kind, onKind }: Pick<AgentSetupCardProps, "programs" | "kind" | "onKind">) {
  const front = FRONT.flatMap(kind => programs.filter(program => program.kind === kind));
  const rest = programs.filter(program => !FRONT.includes(program.kind));
  const other = rest.find(program => program.kind === kind);
  return <div className="agent-setup-programs" role="group" aria-label="Runs on">
    {front.map(program => <button key={program.kind} type="button" role="radio" aria-checked={program.kind === kind}
      onClick={() => onKind(program.kind)}>
      {program.need?.stops && <i title={program.need.text} />}
      <HarnessMark harness={program.kind} size={22} decorative />{short(program.kind)}
    </button>)}
    <SetupMenu label="Other programs" align="end" wide trigger={
      <button type="button" className="agent-setup-others" data-on={other ? "" : undefined}>
        {other ? <HarnessMark harness={other.kind} size={22} decorative /> : <Plus size={22} aria-hidden="true" />}
        <span><span>{other ? short(other.kind) : "Others"}</span>{other && <ChevronDown size={12} aria-hidden="true" />}</span>
      </button>
    }>{close => rest.length ? <Findable items={rest} find="Search programs" none="No program by that name"
      words={program => `${formatHarnessLabel(program.kind)} ${program.kind}`}>
      {program => <Choice key={program.kind} on={program.kind === kind} label={formatHarnessLabel(program.kind) ?? program.kind}
        icon={<HarnessMark harness={program.kind} size={18} decorative />} side={program.need?.stops ? program.need.action : undefined}
        onPick={() => { onKind(program.kind); close(); }} />}
    </Findable> : <p>No other program is on this computer.</p>}</SetupMenu>
  </div>;
}

function ProjectMenu({ project, projects, onProject, onCreateProject, setup, onSetup, close }: Pick<AgentSetupCardProps,
  "project" | "projects" | "onProject" | "onCreateProject" | "setup" | "onSetup"> & { close(): void }) {
  const [page, setPage] = useState<"new" | "folder" | null>(null);
  if (page === "new") return <MenuField label="Name of the project" action="Create project" icon={Plus}
    onDone={async name => { await onCreateProject!(name); close(); }} />;
  if (page === "folder") return <>
    <h4>Start in another folder</h4>
    <MenuField label="The program’s usual folder" value={setup.folder} action="Use this folder" icon={Folder} may={() => true}
      onDone={folder => { onSetup({ folder }); close(); }} />
  </>;
  const pick = (id: string) => { onProject(id); close(); };
  return <>
    <div className="agent-setup-list" role="radiogroup" aria-label="Project">
      {projects.map(item => <Choice key={item.id} on={item.id === project} label={item.name}
        icon={<Layers size={16} aria-hidden="true" />} onPick={() => pick(item.id)} />)}
      <Choice on={!project} label="No project" onPick={() => pick("")} />
    </div>
    {onCreateProject && <Act icon={Plus} onPick={() => setPage("new")}>New project</Act>}
    <hr />
    <Act icon={Folder} onPick={() => setPage("folder")}>Start in another folder{setup.folder && <small>{setup.folder}</small>}</Act>
  </>;
}

function RoleMenu({ project, role, onRole, close }: Pick<AgentSetupCardProps, "project" | "role" | "onRole"> & { close(): void }) {
  const roles = useProjectJobRoles(project).filter(item => !isProjectRetiredJobRoleId(project, item.id));
  const [adding, setAdding] = useState(false);
  if (adding) return <MenuField label="Name of the role" action="Add role" icon={Plus} onDone={label => {
    onRole(addProjectJobRole(project, { label }).id);
    close();
  }} />;
  const pick = (id: string | null) => { onRole(id); close(); };
  return <>
    <div className="agent-setup-list" role="radiogroup" aria-label="Role">
      <Choice on={!role} label="No role" note="Only what you tell it" onPick={() => pick(null)} />
      {roles.map(item => <Choice key={item.id} on={item.id === role} label={item.label} note={firstChatRoleText(item.id).does}
        onPick={() => pick(item.id)} />)}
    </div>
    <hr />
    <Act icon={Plus} onPick={() => setAdding(true)}>New role</Act>
  </>;
}

function ModelMenu({ model, noModels, keys, onSignIn, close }: Pick<AgentSetupCardProps, "model" | "noModels" | "keys" | "onSignIn"> & { close(): void }) {
  const [query, setQuery] = useState("");
  const [keyOpen, setKeyOpen] = useState(false);
  const takesKeys = keys?.state === "ready";
  const models = model?.list.models ?? [];
  const note = modelNote(model, noModels);
  if (keyOpen && takesKeys) return <>
    <Act icon={Asterisk} onPick={() => setKeyOpen(false)}>Back to the models</Act>
    <div className="agent-setup-keys"><OpenCodeKeys keys={keys} autoFocus found={maker => model?.settling ? undefined
      : models.filter(row => row.provider === maker && !row.free && !row.requiresSignIn).length} /></div>
  </>;
  const groups = modelGroups(models, query, keys);
  const named = models.some(row => row.free || row.requiresSignIn);
  const current = model?.current;
  const pick = (id: string | null) => {
    model?.choose({ model: id });
    // How hard it thinks is asked right under it.
    if (!models.find(row => row.id === id)?.efforts.length) close();
  };
  return <>
    {models.length >= SEARCH_FROM && <input data-find="" className="agent-setup-find" placeholder="Search models" aria-label="Search models"
      value={query} autoComplete="off" spellCheck={false} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape" && query) {
          event.preventDefault();
          event.stopPropagation();
          setQuery("");
        }
      }} />}
    {note ? <p role="status">{note.text}</p> : <div className="agent-setup-list" role="radiogroup" aria-label="Model">
      {!query.trim() && !model!.list.suggestedModel && <Choice on={!current} label="Default model"
        note={`${formatHarnessLabel(model!.kind)} decides`} onPick={() => pick(null)} />}
      {groups.map(group => <div role="group" aria-label={group.title} key={group.title}>
        {named && <h4>{group.title}</h4>}
        {group.rows.map(row => <Choice key={row.id} on={row.id === current?.id} label={nameOf(row)} onPick={() => pick(row.id)} />)}
      </div>)}
      {!groups.length && <p>No model by that name</p>}
    </div>}
    {note?.signIn && onSignIn && <Act icon={UserRound} onPick={() => { close(); onSignIn(); }}>Sign in</Act>}
    {!!current?.efforts.length && (() => {
      const efforts = current.efforts;
      const selectedIdx = efforts.indexOf(model!.effort ?? "");
      const tabbableIdx = selectedIdx >= 0 ? selectedIdx : 0;
      return <>
        <h4>Effort</h4>
        <div
          className="agent-setup-effort"
          role="radiogroup"
          aria-label="Effort"
          onKeyDown={event => {
            if (!efforts.length) return;
            const radios = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
            );
            const focusedIndex = radios.indexOf(document.activeElement as HTMLButtonElement);
            const baseIndex = focusedIndex >= 0 ? focusedIndex : tabbableIdx;
            let nextIndex = -1;
            if (event.key === "ArrowRight" || event.key === "ArrowDown") {
              nextIndex = (baseIndex + 1) % efforts.length;
            } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
              nextIndex = (baseIndex - 1 + efforts.length) % efforts.length;
            } else if (event.key === "Home") {
              nextIndex = 0;
            } else if (event.key === "End") {
              nextIndex = efforts.length - 1;
            }
            if (nextIndex < 0) return;
            event.preventDefault();
            event.stopPropagation();
            model!.choose({ model: current.id, effort: efforts[nextIndex]! });
            radios[nextIndex]?.focus();
          }}
        >
          {efforts.map((effort, index) => (
            <button
              key={effort}
              type="button"
              role="radio"
              aria-checked={effort === model!.effort}
              tabIndex={index === tabbableIdx ? 0 : -1}
              onClick={() => model!.choose({ model: current.id, effort })}
            >
              {effortLabel(effort)}
            </button>
          ))}
        </div>
      </>;
    })()}
    {takesKeys && <><hr /><Act icon={KeyRound} onPick={() => setKeyOpen(true)}>Use my own key
      {keys.saved.length > 0 && <small>{keys.saved.map(key => makerName(key.maker)).join(", ")}</small>}</Act></>}
  </>;
}

/** What is on stands first, as it was when the menu opened: nothing moves under the hand. */
function ToolMenu({ tools, chosen, role, setup, onSetup }: Pick<AgentSetupCardProps, "tools" | "chosen" | "setup" | "onSetup"> & { role: string | null }) {
  const [first, setFirst] = useState<ReadonlySet<string>>();
  useEffect(() => { if (!first && chosen.length) setFirst(new Set(chosen.filter(tool => tool.on).map(tool => tool.id))); }, [first, chosen]);
  if (!tools) return <p role="status">{tools === null ? "Lens could not read the skills and tools. The agent starts with its usual ones."
    : "Looking for skills and tools."}</p>;
  const sorted = [...chosen].sort((a, b) => Number(first?.has(b.id) ?? b.on) - Number(first?.has(a.id) ?? a.on));
  return <Findable items={sorted} find="Search skills and tools" none="Nothing by that name" words={tool => `${tool.name} ${toolTitle(tool.name)} ${tool.note}`}>
    {tool => <Switch key={tool.id} on={tool.on} label={toolTitle(tool.name)} fixed={tool.fixed}
      note={tool.fromRole && role ? `From ${role}. ${tool.note}` : tool.note}
      onFlip={on => onSetup({ switched: { ...setup.switched, [tool.id]: on } })} />}
  </Findable>;
}

export function AgentSetupCard(props: AgentSetupCardProps) {
  const { name, kind, programs, projects, project, role, model, setup, onSetup, chosen, tools, channels, text, onText, files, busy, error } = props;
  const program = programs.find(item => item.kind === kind);
  const need = program?.need;
  const { headed, headless } = program?.runs ?? { headed: true, headless: true };
  const terminal = headed && (!headless || setup.terminal);
  const clean = name.trim();
  const stopped = !!need?.stops && !(terminal && need.action === "Sign in");
  // What was switched by hand must not be left behind because the list is still read.
  const looking = tools === undefined && Object.keys(setup.switched).length > 0;
  const can = props.ready && !busy && !stopped && !looking && !!clean;
  const roles = useProjectJobRoles(project);
  const roleName = roles.find(item => item.id === role)?.label ?? null;
  const [keep, setKeep] = useState(!!setup.rules);
  // The keyboard stays inside while the card is open, and goes back to where it was.
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const start = () => { if (can) props.onStart(); };
  const attached = useImageAttachment({ canAttachImages: true, canAttachFiles: true, draftStore: files });
  const at = useCommentMentions({ control: props.mentions, value: text, onChange: onText, fieldRef: field, disabled: busy });
  const joined = setup.channels.map(channel => `#${channel}`);
  const on = chosen.filter(tool => tool.on).length;
  const both = headed && headless;
  const close = () => { if (!busy) props.onClose(); };

  const keyStart = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing) return;
    event.preventDefault();
    start();
  };
  const tile = { disabled: busy };
  // What a program brings along is known when it is here.
  const absent = { disabled: busy || !props.here };
  const tiles: ReactNode[] = [
    <SetupTile key="project" {...tile} icon={Layers} label="Project" startOpen={props.openAt === "project"}
      value={projects.find(item => item.id === project)?.name ?? "No project"} detail={setup.folder && "other folder"}>
      {close => <ProjectMenu {...props} close={close} />}</SetupTile>,
    <SetupTile key="role" {...tile} icon={UserRound} label="Role" align="end" value={roleName ?? "No role"}>
      {close => <RoleMenu {...props} close={close} />}</SetupTile>,
    <SetupTile key="model" {...absent} icon={Asterisk} label="Model" value={model?.current ? nameOf(model.current) : "Default model"}
      detail={model?.current?.free ? "Free" : model?.effort && effortLabel(model.effort)}>
      {close => <ModelMenu {...props} close={close} />}</SetupTile>,
    <SetupTile key="tools" {...absent} icon={Wrench} label="Skills and tools" align="end"
      value={!props.here ? "The usual ones" : tools ? `${on} on` : tools === null ? "The usual ones" : "Looking"}>
      {() => <ToolMenu {...props} role={roleName} />}</SetupTile>,
    <SetupTile key="channels" {...tile} icon={Hash} label="Channels" value={joined.slice(0, 2).join(", ") || "None"}
      detail={joined.length > 2 && `and ${joined.length - 2} more`}>
      {() => channels.length ? <Findable items={channels} find="Search channels" none="No channel by that name" words={channel => channel}>
        {channel => <Switch key={channel} on={setup.channels.includes(channel)} label={`#${channel}`} onFlip={on => onSetup({
          channels: on ? [...setup.channels, channel] : setup.channels.filter(item => item !== channel),
        })} />}
      </Findable> : <p>No channels yet.</p>}</SetupTile>,
    <SetupTile key="runs" {...tile} icon={SquareTerminal} label="Runs with" align="end"
      value={RUNS.find(run => run.terminal === terminal)!.label}>
      {close => <div role="radiogroup" aria-label="Runs with">
        {RUNS.filter(run => run.terminal ? headed : headless).map(run => <Choice key={run.label} on={run.terminal === terminal}
          label={run.label} note={both ? run.note : kind === "opencode" && !headed
            ? `${run.note}. OpenCode 2 cannot run in a terminal here yet. Start it without a terminal.`
            : `${run.note}. ${short(kind)} has no other way here.`}
          onPick={() => { onSetup({ terminal: run.terminal }); close(); }} />)}
      </div>}</SetupTile>,
  ];

  return createPortal(<ModalDialog ariaLabel="New agent" header={<></>} layout="own" onClose={close} closeOnOverlayMouseDown
    overlayClassName="agent-setup-overlay" panelClassName="agent-setup-card">
    <button type="button" className="agent-setup-round lens-dialog-frame-close agent-setup-close" aria-label="Close" title="Close" disabled={busy} onClick={close}>
      <X size={16} aria-hidden="true" /></button>
    <div className="agent-setup-body">
      <div className="agent-setup-who">
        <span className="agent-setup-face"><Identicon name={clean || "?"} /></span>
        <div>
          <label htmlFor="agent-setup-name">New agent</label>
          <div>
            <input id="agent-setup-name" autoFocus={!props.openAt} value={name} placeholder="Name" maxLength={NAME_LENGTH} autoComplete="off"
              spellCheck={false} readOnly={busy} aria-invalid={!clean || undefined} onChange={event => props.onName(event.target.value)}
              onKeyDown={event => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                start();
              }} />
            <button type="button" className="agent-setup-round" aria-label="Another name" title="Another name" disabled={busy}
              onClick={props.onAnotherName}><RotateCw size={16} aria-hidden="true" /></button>
          </div>
        </div>
      </div>
      <Programs {...props} />
      {need && <div className="agent-setup-need" role="status"><span>{need.text}</span>
        {need.run && <button type="button" className="agent-setup-pill" disabled={busy} onClick={need.run}>{need.action}</button>}
      </div>}
      <div className="agent-setup-tiles">{tiles}</div>
      <div className="agent-setup-say" onDrop={attached.handleDrop} onDragOver={attached.handleDragOver} onPaste={attached.handlePaste}>
        {at.list(<textarea ref={field} rows={2} value={text} readOnly={busy} aria-label="First message"
          placeholder={`What should ${clean || "the agent"} do first? You can also say it later.`} {...at.fieldProps}
          onChange={event => { at.handleChange(event); onText(event.target.value); }}
          onKeyDown={event => { if (!at.handleKeyDown(event)) keyStart(event); }} />)}
        {attached.attachments.length > 0 && <ul aria-label="Files">
          {attached.attachments.map(file => <li key={file.id} title={file.label ?? undefined}><span>{file.label}</span>
            <button type="button" className="agent-setup-round" aria-label={`Remove ${file.label}`} disabled={busy}
              onClick={() => attached.removeAttachment(file.id)}><X size={13} aria-hidden="true" /></button></li>)}
        </ul>}
        {attached.attachmentError && <p role="alert" data-wrong="">{attached.attachmentError}</p>}
        <div className="agent-setup-foot">
          <button type="button" className="agent-setup-round" aria-label="Attach a file" title="Attach a file" disabled={busy}
            onClick={() => picker.current?.click()}><Paperclip size={16} aria-hidden="true" /></button>
          <input ref={picker} type="file" multiple hidden onChange={event => {
            const picked = [...event.target.files ?? []];
            event.target.value = "";
            void (async () => { for (const file of picked) await attached.attachImageFile(file); })();
          }} />
          <button type="button" className="agent-setup-round" aria-label="Mention an agent" title="Mention an agent" disabled={busy}
            onMouseDown={event => event.preventDefault()} onClick={at.openFromButton}><AtSign size={16} aria-hidden="true" /></button>
          {!keep && <button type="button" className="agent-setup-keep" disabled={busy} onClick={() => setKeep(true)}>
            <StickyNote size={15} aria-hidden="true" />Always keep in mind</button>}
        </div>
      </div>
      {keep && <div className="agent-setup-rules">
        <label htmlFor="agent-setup-rules">Always keep in mind</label>
        <div className="agent-setup-say"><textarea id="agent-setup-rules" rows={2} value={setup.rules} readOnly={busy} autoFocus={!setup.rules}
          placeholder="Rules it follows in every chat, such as: answer short, never push."
          onChange={event => onSetup({ rules: event.target.value })} onKeyDown={keyStart} /></div>
      </div>}
    </div>
    <div className="agent-setup-end">
      <p role={error ? "alert" : "status"} data-wrong={error ? "" : undefined}>{error ?? (clean ? "" : "Give the agent a name.")}</p>
      <button type="button" className="agent-setup-cancel" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="agent-setup-start" disabled={!can} onClick={start}>{busy ? "Starting…" : `Start ${clean || "agent"}`}</button>
    </div>
  </ModalDialog>, document.body);
}
