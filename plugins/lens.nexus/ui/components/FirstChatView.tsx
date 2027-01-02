import { CopyWord } from "@/ui/design/motion/CopyWords";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Picture } from "@/ui/theme-views/Picture";
import { ArrowUp, Folder, Pencil, Plus, RefreshCw, Settings2 } from "lucide-react";
import { Input, Textarea } from "@/ui/design/primitives/controls";
import { takeFirstChatIntro } from "@/ui/workbench/surfaces/firstChatIntro";
import type { LaunchableHarness } from "../model";
import { HarnessMark } from "../shared";
import { formatHarnessLabel } from "./HarnessMark";
import { ProgramPicker } from "./ProgramPicker";
import { type EarlyPrograms, ProgramInstall, installProgress } from "./ProgramInstall";
import type { InstallController } from "../programInstall";
import { Rosette } from "./Rosette";
import type { OpeningChat } from "./FirstChatOpening";
import { FirstLands } from "./FirstLands";
import { FirstChatRoles, firstChatRoleText } from "./FirstChatRoles";
import type { ChatProject } from "../firstChatLaunch";
import type { FirstModel as Model } from "../harnessModels";
import type { OpenCodeKeys } from "../opencodeKeys";
import { FirstModel } from "./FirstModel";
import { useDrawnByTheme } from "@/ui/theme-views/ThemeView";
import { StartPlace, type StartParts } from "./StartPlace";
import { PhoneSign } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { localShellsAvailable } from "@/ui/terminal/localShell";
import "./firstChat.css";

const ON_PHONE: SurfaceHeaderDeclaration = { identity: { title: "New session" }, phoneEdge: true };
const harnesses: LaunchableHarness[] = ["claude", "codex", "agy", "opencode", "hermes"];

interface FirstChatProps {
  earlyPrograms?: EarlyPrograms & { installer: InstallController };
  onChooseAnother?(): void;
  installation?: InstallController;
  role: string | null;
  onRole(role: string | null): void;
  /** Absent until Nexus has said what this program offers. */
  model?: Model | null;
  /** Why there is no list of models, in one line. */
  noModels: string;
  keys?: OpenCodeKeys;
  /** The question after OpenCode was installed. It takes the place of everything that starts a chat. */
  connect?: ReactNode;
  project: string;
  projects: readonly ChatProject[];
  onProject(project: string): void;
  creating: boolean;
  onCreateProject?(name: string): Promise<void>;
  retryLaunch?: boolean;
  providerLimited?: boolean;
  checkAgents?: () => void;
  landing?: boolean;
  localStarting?: boolean;
  localFirstStart?: boolean;
  ownerNotice?: string | null;
  olderDaemon?: {
    managed?: boolean;
    npmManaged?: boolean;
    npmUpdateAvailable?: boolean;
    npmLatestVersion?: string | null;
    updateKind?: "npm" | "bundled" | "appimage" | "manual" | null;
    updateCommand?: string | null;
    servicePath?: string | null;
    detectedVersion: string | null;
    expectedVersion: string | null;
    pid: number | null;
    reason: string;
  };
  incompatibleStore?: {
    summary: string;
    storePath: string;
    reason: string;
  };
  onQuit?: () => void;
  copyDetails?: string | null;
  retryLabel?: string;
  pageReady?: boolean;
  canQueue?: boolean;
  earlyQueued?: boolean;
  name: string;
  kind: LaunchableHarness;
  choices: readonly LaunchableHarness[];
  programs?: readonly LaunchableHarness[];
  text: string;
  sent: boolean;
  busy: boolean;
  loading: boolean;
  error: string | null;
  signInRequired?: boolean;
  onSignIn?: () => void;
  /** Takes the place of a sign-in for OpenCode, where Nexus takes keys. */
  onAddKey?: () => void;
  unavailable?: boolean;
  keepComposer: boolean;
  onName(name: string): void;
  onKind(kind: LaunchableHarness): void;
  onText(text: string): void;
  onSend(): void;
  /** `project` when that is what the person wants to change. */
  onAdvanced(openAt?: "project"): void;
  /** Something was chosen there that this page does not show. */
  settingsChanged?: boolean;
  onRefresh(): void;
  onAttach?(): void;
  /** Set from the first Send: the page turns into this chat. */
  opening?: OpeningChat | null;
  chat?: ReactNode;
}

function HarnessWord({ kind, duration }: { kind: LaunchableHarness; duration: number }) {
  const slot = useRef<HTMLSpanElement>(null);
  const last = useRef(kind);
  useLayoutEffect(() => {
    const el = slot.current!;
    const before = el.children[harnesses.indexOf(last.current)];
    const after = el.children[harnesses.indexOf(kind)];
    last.current = kind;
    if (!duration || before === after || !el.animate) return;
    const easing = "cubic-bezier(.45,.05,.25,1)";
    const animations = [
      before.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(-.32em)" }],
        { duration: duration * .46, easing }),
      after.animate([{ opacity: 0, transform: "translateY(.32em)" }, { opacity: 1 }],
        { duration: duration * .62, delay: duration * .38, easing, fill: "backwards" }),
      el.animate([before, after].map(word => ({ width: word.getBoundingClientRect().width + "px" })),
        { duration, easing }),
    ];
    return () => animations.forEach(a => a.cancel());
  }, [kind, duration]);
  return <span ref={slot} aria-hidden="true" className="nx-first-word">
    {harnesses.map(k => <span key={k} data-active={k === kind}>
      <HarnessMark kind={k} />{formatHarnessLabel(k)}
    </span>)}
  </span>;
}

export function FirstChatView({
  localStarting, localFirstStart, ownerNotice, olderDaemon, incompatibleStore, onQuit, copyDetails, retryLabel, pageReady, onChooseAnother, earlyPrograms, installation, canQueue, earlyQueued, name, kind, choices, programs, text, busy, sent, loading, error, onSignIn, onAddKey, signInRequired, unavailable, keepComposer, landing,
  role, onRole, project, projects, onProject, onCreateProject, creating, checkAgents, retryLaunch, providerLimited, model, noModels, keys, connect,
  onName, onKind, onText, onSend, onAdvanced, settingsChanged, onRefresh, onAttach, opening = null, chat,
}: FirstChatProps) {
  const phone = usePhoneLayout();
  useSurfaceHeader(phone && !opening ? ON_PHONE : null);
  const [draft, setDraft] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState("");
  const npmManagedService = Boolean(olderDaemon?.managed && olderDaemon.npmManaged);
  const npmUpdateCommand =
    npmManagedService && olderDaemon?.npmUpdateAvailable === true
      ? (olderDaemon.updateCommand || "npm install -g @egregore/nexus@latest && nexus daemon install")
      : null;
  const olderUpdateKind = npmManagedService
    ? (olderDaemon?.updateKind ?? (npmUpdateCommand ? "npm" : null))
    : null;
  const updateCommand =
    olderUpdateKind === "npm"
      ? npmUpdateCommand
      : olderUpdateKind === "bundled"
      ? (olderDaemon?.updateCommand ?? null)
      : null;
  const useBundled = olderDaemon?.managed ? undefined : window.lensElectron?.useBundledNexus;
  const switchNexus = async () => {
    if (!useBundled || switching) return;
    setSwitching(true);
    setSwitchError("");
    try {
      const result = await useBundled();
      if (result === "changed") setSwitchError("Nexus or its running agents changed. Check again before switching.");
      if (result === "unverified") setSwitchError("Lens could not verify the older Nexus and its running agents. Nothing was stopped.");
      if (result === "stop_failed") setSwitchError("Lens could not confirm that the older Nexus stopped. Check it and try again.");
      if (result === "start_failed") setSwitchError("The older Nexus stopped, but Lens could not start its own. Try again.");
    } catch {
      setSwitchError("Lens could not confirm the switch. Check Nexus and try again.");
    } finally {
      setSwitching(false);
    }
  };
  const [copiedDetails, setCopiedDetails] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  // The views of a theme come a moment after the page: then its message box is a new one.
  const drawnByTheme = useDrawnByTheme("start");
  const roleText = firstChatRoleText(role);
  const [reduced, setReduced] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false);
  const [interacted, setInteracted] = useState(!!text);
  const available = !unavailable && choices.includes(kind);
  const [intro, setIntro] = useState(false);
  const [glint, setGlint] = useState(false);
  useLayoutEffect(() => {
    if (!landing || !available || loading || !takeFirstChatIntro()) return;
    if (!reduced && !interacted && !text) {
      setIntro(true);
      setGlint(true);
    }
  }, [landing, available, loading, reduced, interacted, text]);
  const [step, setStep] = useState(0);
  const [finished, setFinished] = useState(false);
  const [manual, setManual] = useState(false);
  const disabled = busy || loading || creating;
  const canSend = canQueue ? !earlyQueued && !installation?.queued && !!text.trim() : installation
    ? !!installation.job && !installation.remote && !installation.queued && !!text.trim()
    : !onChooseAnother && !checkAgents && !disabled && available && !!text.trim();
  const preview = intro && !interacted && !reduced && available && !loading && !text;
  useEffect(() => {
    if (!preview || step !== harnesses.length - 1) return;
    const timer = window.setTimeout(() => setFinished(true), 1100);
    return () => window.clearTimeout(timer);
  }, [preview, step]);
  const shown = preview ? harnesses[(harnesses.indexOf(kind) + 1 + step) % harnesses.length] : kind;
  const duration = reduced ? 0 : preview ? (step ? 1100 : 0) : manual ? 900 : intro ? 260 : 0;

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const changed = () => {
      setReduced(media.matches);
      if (media.matches) setInteracted(true);
    };
    media?.addEventListener?.("change", changed);
    return () => media?.removeEventListener?.("change", changed);
  }, []);
  useEffect(() => {
    if (!preview || step === harnesses.length - 1) return;
    const timer = window.setTimeout(() => setStep(step + 1), step ? 1850 : 1700);
    return () => window.clearTimeout(timer);
  }, [preview, step]);
  const lastMeasuredRef = useRef<{ field: HTMLTextAreaElement | null; text: string }>({
    field: null,
    text: "",
  });
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) {
      lastMeasuredRef.current = { field: null, text: "" };
      return;
    }
    const prev = lastMeasuredRef.current;
    const nodeChanged = prev.field !== field;
    if (!nodeChanged && text === prev.text) return;
    const frame = window.requestAnimationFrame(() => {
      const measured = lastMeasuredRef.current;
      const attachedChanged = measured.field !== field;
      lastMeasuredRef.current = { field, text };
      const shrank =
        text.length < measured.text.length ||
        (measured.text.includes("\n") && !text.includes("\n"));
      if (attachedChanged || shrank || text.includes("\n")) {
        field.style.height = "auto";
        field.style.height = field.scrollHeight + "px";
      } else if (field.scrollHeight > field.clientHeight) {
        field.style.height = field.scrollHeight + "px";
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [text, available, keepComposer, opening, drawnByTheme]);

  // Give the desktop landing its first keystroke before discovery finishes.
  // Later discovery and installer updates must not reclaim keyboard focus.
  const initialFocus = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    const field = input.current;
    if (!landing || !window.lensElectron || !field || initialFocus.current === drawnByTheme) return;
    initialFocus.current = drawnByTheme;
    const active = document.activeElement;
    if (active === document.body || active?.closest(".lens-shell-titlebar")) {
      field.focus({ preventScroll: true });
    }
  }, [landing, keepComposer, drawnByTheme]);

  useLayoutEffect(() => {
    if (!busy && error && available) input.current?.focus();
  }, [busy, error, available]);

  // The question was answered: go on where a chat starts.
  const waited = useRef(!!connect);
  useLayoutEffect(() => {
    if (waited.current && !connect) input.current?.focus({ preventScroll: true });
    waited.current = !!connect;
  }, [connect]);

  function commitName() {
    if (draft?.trim() && draft.trim() !== name) onName(draft.trim());
    setDraft(null);
  }

  const nameInputRef = useRef<HTMLInputElement>(null);
  const editingName = draft !== null;
  useLayoutEffect(() => {
    if (editingName) {
      nameInputRef.current?.select();
    }
  }, [editingName]);

  const loadingText = localFirstStart
    ? "Starting for the first time. This can take a minute."
    : "Getting ready...";
  const setup = installation ?? earlyPrograms?.installer;
  const editableName = draft === null ? <button type="button" className="nx-first-name"
      aria-label={`Edit agent name: ${name}`} disabled={busy} onClick={() => setDraft(name)}>
      {name}<Pencil size={14} />
    </button> : <Input bare ref={nameInputRef} aria-label="Agent name" maxLength={24} autoFocus value={draft}
      style={{ width: Math.max(3, draft.length + 1) + "ch" }}
      onFocus={e => e.target.select()} onChange={e => setDraft(e.target.value)} onBlur={commitName}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") { e.stopPropagation(); setDraft(null); }
      }} />;

  if (opening) return <section className="nx-first-chat" aria-label={opening.name} data-chat="open">
    <FirstLands open />
    <div className="nx-first-opening">{chat}</div>
  </section>;

  const settings = { disabled: disabled || !available || !!checkAgents || !!connect, onClick: () => onAdvanced() };
  const parts: StartParts = {
    Settings: phone ? <PhoneTitle signs={<PhoneSign bare lit={settingsChanged} label="New agent settings" {...settings}><Settings2 /></PhoneSign>} /> : <button type="button" className="nx-first-settings" title={settingsChanged ? "New agent settings, changed" : "New agent settings"} aria-label="New agent settings"
      data-changed={settingsChanged || undefined}
      {...settings}><Settings2 size={18} /></button>,
    Mark: <div data-lens-opening-mark="" className="nx-first-mark" role="img" aria-label="Lens">
      {glint && !interacted && !reduced && !text &&
        <span onAnimationEnd={() => setGlint(false)} />}
    </div>,
    Roles: available && !providerLimited && !onChooseAnother && !connect && <FirstChatRoles role={role} onRole={onRole} project={project} projects={projects}
      busy={busy || creating} opening={preview} onProject={onProject}
      onCreateProject={onCreateProject && (async value => {
        await onCreateProject(value);
        input.current?.focus();
      })} />,
    Greeting: <>
      {!setup && !name && <div className="nx-first-greeting" role="status">Hi, I’m Lens.{loading && <><br />{loadingText}</>}</div>}
      {setup ? <ProgramInstall name={editableName} install={setup} early={earlyPrograms} onCheckAgain={onRefresh} /> : name && <div className="nx-first-greeting">
        Hi, I’m {editableName}
        {roleText.greeting && <span key={role} className="nx-first-role-greeting">, {roleText.greeting}</span>}
        {available && providerLimited ? "." : available && onChooseAnother ? <>.<br />You’re not signed in to {formatHarnessLabel(kind)}.</> : available ? <>,<br />running on <ProgramPicker
          current={kind} installed={choices} programs={programs ?? choices} disabled={disabled || !!checkAgents}
          onChoose={program => {
            setInteracted(true);
            setManual(true);
            onKind(program);
          }}>
          <HarnessWord kind={shown} duration={duration} />
        </ProgramPicker></> : <>.<br />{loading ? loadingText : unavailable ? null : "What should I run on?"}</>}
      </div>}
    </>,
    Message: keepComposer && <div className="nx-first-seat"><div className="nx-first-well">
      {onAttach && <button type="button" disabled={disabled} aria-label="Attach" title="Attach"
        onClick={onAttach}><Plus size={19} /></button>}
      <button type="button" disabled={!!installation || disabled || !!checkAgents} aria-label="Choose project" title="Choose project"
        onClick={() => onAdvanced("project")}><Folder size={17} /></button>
      <Textarea bare ref={input} rows={1} value={text} disabled={busy} aria-label="Message"
        placeholder={roleText.placeholder} onChange={e => { setInteracted(true); onText(e.target.value); }}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (canSend) onSend();
          }
        }} />
      <button type="button" className="nx-first-send" aria-label="Send" title="Send"
        disabled={!canSend} onClick={onSend}><ArrowUp size={19} /></button>
    </div></div>,
    Model: keepComposer && <FirstModel model={model} why={noModels} disabled={busy || creating || !!checkAgents} onSignIn={onSignIn} keys={keys} />,
    Below: connect || <>
      {ownerNotice && <p role="status">{ownerNotice}</p>}
      {(earlyQueued || installation?.queued) && !installation?.retryAvailability && installation?.job?.state !== "failed" && <p role="status">It is sent as soon as I am ready.</p>}
      {olderDaemon && <div className="nx-first-install" role="alert">
        {npmManagedService ? <>
          <p>
            {olderDaemon.detectedVersion
              ? `This computer runs Nexus ${olderDaemon.detectedVersion}.`
              : "This computer runs an older Nexus."}
            {" "}
            {olderDaemon.expectedVersion
              ? `Lens needs ${olderDaemon.expectedVersion} or newer.`
              : "Lens needs a newer version."}
            {" "}
            {olderUpdateKind === "npm" && updateCommand
              ? "Run this command in a terminal to update Nexus, then choose Try again."
              : olderUpdateKind === "bundled" && updateCommand
              ? "Run this command in a terminal to switch to the Nexus that came with Lens, then choose Try again. Your chats and agents are kept. Running agents stop briefly."
              : olderUpdateKind === "appimage"
              ? "Install the Lens .deb package to switch."
              : <>Update the existing Nexus service{olderDaemon.servicePath && <> at <code>{olderDaemon.servicePath}</code></>}, restart it, then choose Try again.</>}
          </p>
          {updateCommand && <p><code>{updateCommand}</code></p>}
        </> : <p>
          An older Nexus is running
          {olderDaemon.detectedVersion ? ` (${olderDaemon.detectedVersion})` : ""}
          {olderDaemon.pid ? `, PID ${olderDaemon.pid}` : ""}
          {olderDaemon.expectedVersion ? `. Lens needs ${olderDaemon.expectedVersion}.` : "."}
          {" "}{olderDaemon.managed
            ? <>Update the existing Nexus service{olderDaemon.servicePath && <> at <code>{olderDaemon.servicePath}</code></>}, restart it, then choose Try again.</>
            : useBundled ? "Update it, or let Lens use its own." : "Stop that process and try again, or quit Lens."}
        </p>}
        {!olderDaemon.managed && switchError && <p role="status">{switchError}</p>}
        <div role="group" aria-label="Older Nexus options" className="nx-first-signin-actions">
          <button type="button" className="nx-first-signin-primary" disabled={switching} onClick={onRefresh}>
            <RefreshCw size={14} />{retryLabel ?? "Try again"}
          </button>
          {useBundled && <button type="button" className="nx-first-login" disabled={switching} onClick={switchNexus}>
            {switching ? "Checking Nexus…" : "Use Lens' Nexus"}
          </button>}
          {updateCommand && <button type="button" className="nx-first-login" onClick={() => {
            void navigator.clipboard?.writeText?.(updateCommand).then(() => {
              setCopiedCommand(true);
              window.setTimeout(() => setCopiedCommand(false), 2000);
            }).catch(() => {});
          }}><CopyWord copied={copiedCommand} before="Copy command" /></button>}
          {copyDetails && <button type="button" className="nx-first-login" onClick={() => {
            void navigator.clipboard?.writeText?.(copyDetails).then(() => {
              setCopiedDetails(true);
              window.setTimeout(() => setCopiedDetails(false), 2000);
            }).catch(() => {});
          }}><CopyWord copied={copiedDetails} before="Copy details" /></button>}
          {onQuit && <button type="button" className="nx-first-signin-other" onClick={onQuit}>
            Quit
          </button>}
        </div>
      </div>}
      {incompatibleStore && <div className="nx-first-install" role="alert">
        <p>{incompatibleStore.summary}</p>
        <div role="group" aria-label="Incompatible store options" className="nx-first-signin-actions">
          <button type="button" className="nx-first-signin-primary" onClick={onRefresh}>
            <RefreshCw size={14} />{retryLabel ?? "Try again"}
          </button>
          {copyDetails && <button type="button" className="nx-first-login" onClick={() => {
            void navigator.clipboard?.writeText?.(copyDetails).then(() => {
              setCopiedDetails(true);
              window.setTimeout(() => setCopiedDetails(false), 2000);
            }).catch(() => {});
          }}><CopyWord copied={copiedDetails} before="Copy details" /></button>}
          {onQuit && <button type="button" className="nx-first-signin-other" onClick={onQuit}>
            Quit
          </button>}
        </div>
      </div>}
      {!olderDaemon && !incompatibleStore && !setup && !available && !loading && <div className="nx-first-install">
        {!unavailable && <p>Lens cannot set up a program on this computer yet.</p>}
        <button type="button" disabled={busy} onClick={onRefresh}><RefreshCw size={14} />{retryLabel ?? (unavailable ? "Look again" : "Try again")}</button>
        {unavailable && copyDetails && <button type="button" className="nx-first-login" onClick={() => {
          void navigator.clipboard?.writeText?.(copyDetails).then(() => {
            setCopiedDetails(true);
            window.setTimeout(() => setCopiedDetails(false), 2000);
          }).catch(() => {});
        }}><CopyWord copied={copiedDetails} before="Copy details" /></button>}
        {unavailable && onQuit && <button type="button" className="nx-first-signin-other" onClick={onQuit}>Quit</button>}
      </div>}
      {!olderDaemon && !incompatibleStore && onQuit && (loading || (localStarting && (available || !unavailable || !!setup))) && <div className="nx-first-install">
        <button type="button" className="nx-first-signin-other" onClick={onQuit}>Quit</button>
      </div>}
      {busy && <p role="status">Working</p>}
      {available && !busy && onSignIn && onChooseAnother && <div role="group" aria-label="Sign-in options" className="nx-first-signin-actions">
        <button type="button" className="nx-first-signin-primary" disabled={disabled} onClick={onSignIn}>Sign in</button>
        <button type="button" className="nx-first-signin-other" disabled={disabled} onClick={onChooseAnother}>Choose another</button>
      </div>}
      {available && !busy && onAddKey && !onChooseAnother && <p role="status">
        {signInRequired ? "OpenCode needs a key or an account before it can answer."
          : "You can chat without an account, or use a key of your own."}{" "}
        <button type="button" className="nx-first-login" onClick={onAddKey} disabled={disabled}>Add a key</button>
      </p>}
      {available && !busy && onSignIn && !onAddKey && !onChooseAnother && <p role="status">
        {kind !== "opencode" ? "Sign in to this harness before starting a chat."
          : signInRequired ? "OpenCode needs you to sign in before it can answer."
            : "You can chat without an account, or sign in to use your own."}{" "}
        <button type="button" className="nx-first-login" onClick={onSignIn} disabled={disabled}>
          {(kind === "opencode" || kind === "hermes") && localShellsAvailable() ? "Sign in via a Lens terminal tab" : "Sign in"}
        </button>
      </p>}
      {error && <p role="alert">{error}</p>}
      {!installation && available && providerLimited && <div role="group" aria-label="Program options" className="nx-first-signin-actions">
        <button type="button" className="nx-first-signin-primary" disabled={!canSend} onClick={onSend}>Try again</button>
        <ProgramPicker installed={choices} programs={programs ?? choices} selected={kind} disabled={disabled}
          onChoose={onKind}>Choose another</ProgramPicker>
      </div>}
      {!installation && available && !providerLimited && (checkAgents || (error && retryLaunch)) &&
        <button type="button" className="nx-first-login" disabled={disabled || (!checkAgents && !canSend)}
          onClick={checkAgents ?? onSend}>Try again</button>}
    </>,
  };
  const ready = available && !loading && !connect && !providerLimited && !onChooseAnother;
  return <section className="nx-first-chat" aria-label="New agent"
    data-lens-opening-starting={localStarting ? "" : undefined}
    data-lens-opening-ready={landing && pageReady ? "" : undefined}
    data-lens-opening-pending={!pageReady ? "" : undefined}
    onKeyDownCapture={event => {
      setInteracted(true);
      setManual(false);
      if (event.key === "Tab" || event.key.startsWith("Arrow")) delete event.currentTarget.dataset.pointer;
    }}
    onPointerDownCapture={event => { setInteracted(true); event.currentTarget.dataset.pointer = "true"; }}>
    <FirstLands open={false} />
    <StartPlace parts={parts} given={{ ready, asking: !!connect }}>
    <Picture kind="backdrop" name="start" className="nx-first-place"><Rosette kind={installation?.job?.kind ?? shown} progress={installation ? installProgress(installation.job) : undefined} duration={duration} typing={!!text && !busy}
      flow={available && !busy && !sent && !text && !reduced && (!preview || finished)} /></Picture>
    {parts.Settings}
    {parts.Mark}
    {parts.Roles}
    {connect ? <div className="nx-first-talk" data-connect="">{parts.Below}</div> : <div className="nx-first-talk">
      {parts.Greeting}
      {parts.Message}
      {parts.Model}
      {parts.Below}
    </div>}
    </StartPlace>
  </section>;
}
