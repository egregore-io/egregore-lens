import type { Project } from "./Project";
import { emptyEffects, type Effects } from "./effects";
import { flushSync } from "react-dom";
import {
  dispatchEditor,
  EditorAccessDeniedError,
  extractMentionedAgentName,
  listEditorsWithStatus,
  openEditorChat,
  pollProposal,
  prepareEditor,
  type EditorAgent,
  type PreparedEditor,
} from "./dispatch";
import { VIDEO_SKILLS, type VideoSkill } from "./skills";
import { useEffect, useRef, useState } from "react";
import {
  mentionedIn,
  type CommentMentionControl,
  type MentionCandidate,
  type PluginInteropAPI,
} from "@lens/plugin";
import { contains, FPS, type Note } from "./cut";
import { AgentFace, MicIcon, PlusIcon, SendUpIcon, TickIcon } from "./EditorIcons";

const ALLOWED_KEYS = new Set([
  "project", "base", "id", "revision", "start", "end",
  "title", "cue", "summary", "refusal",
  "caption", "captionStart", "captionEnd", "preset", "captionMode",
  "volume", "fadeIn", "fadeOut", "duck", "reduceNoise", "beats", "track",
  "crop", "follow", "x", "y", "scale", "opacity", "speed", "transition",
  "filter", "contrast", "saturation", "brightness",
]);

const PRESETS = ["Quiet title", "Lower third", "Chapter"];
const CAPTION_MODES = ["Two lines", "Word by word", "Single line"];
const TRANSITIONS = ["Cut", "None", "Fade", "Slide", "Dissolve"];
const FILTERS = ["Original", "Warm", "Monochrome"];
const CROPS = ["16:9", "9:16", "1:1"];
const TRACKS = ["Mix", "Voice", "Music", "Effects"];
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.5, 2];

const PICTURE_KEYS = ["crop", "follow", "x", "y", "scale", "opacity", "speed", "transition", "filter", "contrast", "saturation", "brightness"];
const CAPTION_KEYS = ["caption", "captionStart", "captionEnd", "preset", "captionMode"];
const SOUND_KEYS = ["volume", "fadeIn", "fadeOut", "duck", "reduceNoise", "beats", "track"];
const EDIT_KEYS = ["title", "cue", "refusal", ...PICTURE_KEYS, ...CAPTION_KEYS, ...SOUND_KEYS];

/** Asks for a conversation, or opens what this plugin may do. */
export function useAccess(plugins?: PluginInteropAPI, suggestedName?: string) {
  const [status, message] = useState("");
  const controller = useRef<AbortController>();
  useEffect(() => () => controller.current?.abort(), []);
  async function request(review: boolean) {
    if (!plugins || controller.current) return;
    const task = new AbortController();
    controller.current = task;
    message("Requesting…");
    try {
      if (review) await plugins.reviewAccess({ pluginId: "lens.nexus" });
      else await openEditorChat(plugins, suggestedName, task.signal);
      message(review ? "" : "Chooser requested. No message sent.");
    } catch {
      message("Could not confirm access. Check the conversation plugin and its permissions.");
    } finally { controller.current = undefined; }
  }
  return { status, request };
}

export function Access({ plugins, suggestedName }: { plugins?: PluginInteropAPI; suggestedName?: string }) {
  const { status, request } = useAccess(plugins, suggestedName);
  return <>
    <div className="lv-actions">
      <button disabled={!plugins} onClick={() => request(false)}>Choose conversation</button>
      <button disabled={!plugins} onClick={() => request(true)}>Review access</button>
    </div>
    <small role="status">{status}</small>
  </>;
}

export function importEdit(raw: string, note: Note, revision: number, project: string): Note {
  const error = new Error("Expected the current project, revision, note and range, and bounded editor changes.");
  if (raw.length > 4096) throw error;
  let data: Record<string, unknown>;
  try { data = JSON.parse(raw); } catch { throw error; }
  const length = note.end - note.start;
  const intIn = (value: unknown, min: number, max: number) =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
  const bool = (value: unknown) => typeof value === "boolean";

  if (!data || typeof data !== "object" || Array.isArray(data) ||
    data.project !== project || data.base !== revision || data.id !== note.id ||
    data.revision !== note.revision || data.start !== note.start || data.end !== note.end ||
    Object.keys(data).some((k) => !ALLOWED_KEYS.has(k)) ||
    ("summary" in data && (typeof data.summary !== "string" || !data.summary.trim() || data.summary.length > 200)) ||
    ("refusal" in data && (typeof data.refusal !== "string" || !data.refusal.trim() || data.refusal.length > 300)) ||
    ("title" in data && (typeof data.title !== "string" || !data.title.trim() || data.title.length > 48)) ||
    ("cue" in data && (!Number.isInteger(data.cue) || !contains(note, data.cue as number))) ||
    ("volume" in data && !intIn(data.volume, 0, 100)) ||
    ("fadeIn" in data && !intIn(data.fadeIn, 0, length)) ||
    ("fadeOut" in data && !intIn(data.fadeOut, 0, length)) ||
    ("duck" in data && !bool(data.duck)) ||
    ("reduceNoise" in data && !bool(data.reduceNoise)) ||
    ("beats" in data && !bool(data.beats)) ||
    ("track" in data && (typeof data.track !== "string" || !TRACKS.includes(data.track))) ||
    ("caption" in data && (typeof data.caption !== "string" || !data.caption.trim() || data.caption.length > 120)) ||
    ("captionStart" in data && (!data.caption || !intIn(data.captionStart, 0, Math.max(0, length - 1)))) ||
    ("captionEnd" in data && (!data.caption || !intIn(data.captionEnd, 1, length) || (data.captionEnd as number) <= ((data.captionStart as number | undefined) ?? 0))) ||
    ("preset" in data && (typeof data.preset !== "string" || !PRESETS.includes(data.preset))) ||
    ("captionMode" in data && (typeof data.captionMode !== "string" || !CAPTION_MODES.includes(data.captionMode))) ||
    ("crop" in data && (typeof data.crop !== "string" || !CROPS.includes(data.crop))) ||
    ("follow" in data && !bool(data.follow)) ||
    ("x" in data && !intIn(data.x, -50, 50)) ||
    ("y" in data && !intIn(data.y, -50, 50)) ||
    ("scale" in data && !intIn(data.scale, 25, 250)) ||
    ("opacity" in data && !intIn(data.opacity, 0, 100)) ||
    ("speed" in data && (typeof data.speed !== "number" || !SPEEDS.includes(data.speed))) ||
    ("transition" in data && (typeof data.transition !== "string" || !TRANSITIONS.includes(data.transition))) ||
    ("filter" in data && (typeof data.filter !== "string" || !FILTERS.includes(data.filter))) ||
    ("contrast" in data && !intIn(data.contrast, 0, 200)) ||
    ("saturation" in data && !intIn(data.saturation, 0, 200)) ||
    ("brightness" in data && !intIn(data.brightness, 0, 200)) ||
    !EDIT_KEYS.some((k) => k in data)) {
    throw error;
  }

  if (typeof data.refusal === "string") {
    return {
      ...note,
      refusal: data.refusal.trim(),
      summary: typeof data.summary === "string" ? data.summary.trim() : undefined,
      status: "Open",
      base: revision,
    };
  }

  const effects: Effects = emptyEffects();
  if (PICTURE_KEYS.some((k) => k in data)) {
    effects.groups.push("Picture");
    if (typeof data.crop === "string") effects.crop = data.crop as Effects["crop"];
    if (typeof data.follow === "boolean") {
      effects.follow = data.follow;
      if (data.follow && !("crop" in data)) effects.crop = "9:16";
    }
    if (typeof data.x === "number") effects.values.x = data.x;
    if (typeof data.y === "number") effects.values.y = data.y;
    if (typeof data.scale === "number") effects.values.scale = data.scale;
    if (typeof data.opacity === "number") effects.values.opacity = data.opacity;
    if (typeof data.speed === "number") effects.speed = data.speed;
    if (typeof data.transition === "string") {
      effects.transition = data.transition === "Dissolve" ? -1 : data.transition === "Slide" ? -2 : data.transition === "Fade" ? 10 : 0;
    }
    if (typeof data.filter === "string") effects.filter = data.filter as Effects["filter"];
    if (typeof data.contrast === "number") effects.contrast = data.contrast;
    if (typeof data.brightness === "number") effects.brightness = data.brightness;
    if (typeof data.saturation === "number") effects.saturation = data.saturation;
  }
  if (CAPTION_KEYS.some((k) => k in data)) {
    effects.groups.push("Captions");
    if (typeof data.caption === "string") {
      effects.caption = data.caption.trim();
      effects.captionStart = (data.captionStart as number | undefined) ?? 0;
      effects.captionEnd = (data.captionEnd as number | undefined) ?? length;
    }
    if (typeof data.preset === "string") effects.preset = data.preset as Effects["preset"];
    if (typeof data.captionMode === "string") effects.captionMode = data.captionMode as Effects["captionMode"];
  }
  if (SOUND_KEYS.some((k) => k in data)) {
    effects.groups.push("Sound");
    if (typeof data.volume === "number") effects.values.volume = data.volume;
    if (typeof data.fadeIn === "number") effects.fadeIn = data.fadeIn;
    if (typeof data.fadeOut === "number") effects.fadeOut = data.fadeOut;
    if (typeof data.duck === "boolean") effects.duck = data.duck;
    if (typeof data.reduceNoise === "boolean") effects.reduceNoise = data.reduceNoise;
    if (typeof data.beats === "boolean") {
      effects.beats = data.beats ? Array.from({ length: Math.floor(length / 15) }, (_, i) => i * 15) : [];
    }
    if (typeof data.track === "string") effects.track = data.track as Effects["track"];
  }

  return {
    ...note,
    refusal: undefined,
    summary: typeof data.summary === "string" ? data.summary.trim() : undefined,
    agentName: note.delivery?.agentName ?? note.agentName,
    effects: effects.groups.length ? effects : undefined,
    title: typeof data.title === "string" ? data.title.trim() : undefined,
    fork: data.cue !== undefined,
    cue: data.cue as number | undefined,
    base: revision,
    status: "Ready",
  };
}

export function Handoff({
  memory,
  plugins,
  note,
  revision,
  project,
  skill,
  preview,
}: {
  memory?: Project;
  plugins?: PluginInteropAPI;
  note: Note;
  revision: number;
  project: string;
  skill?: string;
  preview: (n: Note) => void;
}) {
  const [response, setResponse] = useState("");
  const [status, setStatus] = useState("");
  const [activity, setActivity] = useState("");
  const brief = instruction(note, revision, project, memory, skill);
  const messageId = note.delivery?.messageId;
  const agentName = note.delivery?.agentName ?? note.agentName;

  useEffect(() => {
    if (!plugins || !messageId || note.status !== "Editing" || note.anchor?.revision !== revision) {
      setActivity("");
      return;
    }
    const controller = new AbortController();
    let timer: number;
    let tries = 0;
    async function read() {
      try {
        const result = await pollProposal(plugins!, messageId!, controller.signal);
        if (controller.signal.aborted) return;
        if (result.activity) setActivity(result.activity);
        if (result.proposal) {
          setActivity("");
          preview(importEdit(result.proposal, note, revision, project));
          return;
        }
        if (++tries < 90) {
          timer = window.setTimeout(read, 3000);
          return;
        }
      } catch { /* No re-dispatch on timeout, revoked access or stale data. */ }
      if (!controller.signal.aborted) {
        setStatus("No matching proposal yet. Watch the conversation or paste a valid reply.");
      }
    }
    timer = window.setTimeout(read, 1500);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [messageId, note, revision, project, plugins]);

  return <>
    {note.status === "Editing" && messageId && (
      <div className="lv-live-work" role="status">
        <span>{activity || (agentName ? `${agentName} is working on this range…` : "Agent is working on this range…")}</span>
        {plugins && (
          <button
            type="button"
            onClick={() => void openEditorChat(plugins, agentName).catch(() => setStatus("Could not open conversation."))}
          >
            Watch live
          </button>
        )}
      </div>
    )}
    {note.refusal && <p role="status">{note.refusal}</p>}
    <details open={!!status}>
      <summary>Manual handoff</summary>
      <textarea readOnly aria-label="Edit brief" value={brief} onFocus={(e) => e.target.select()} />
      <button onClick={async () => {
        try { await navigator.clipboard.writeText(brief); setStatus("Brief copied"); }
        catch { setStatus("Select the brief above to copy manually."); }
      }}>Copy brief</button>
      <Access plugins={plugins} suggestedName={agentName} />
      <textarea aria-label="Proposal JSON" placeholder="Paste the reply object" maxLength={4096}
        value={response} onChange={(e) => setResponse(e.target.value)} />
      <button disabled={!response.trim()} onClick={() => {
        try {
          const input = JSON.parse(response);
          if (input?.returnId !== undefined) {
            if (!messageId || input.returnId !== messageId) throw Error("Reply belongs to another request.");
            delete input.returnId;
          }
          preview(importEdit(JSON.stringify(input), note, revision, project));
        } catch (error) { setStatus((error as Error).message); }
      }}>Validate and compare</button>
      <p role="status">{status}</p>
    </details>
  </>;
}

export function instruction(
  note: Note,
  revision: number,
  project: string,
  memory?: Project,
  skill = "lens-video",
) {
  const { id, start, end } = note;
  const context = memory?.id === project ? {
    brief: memory.brief.slice(0, 750),
    direction: memory.direction.slice(0, 600),
    approved: memory.approved,
    scenes: memory.storyboard.slice(0, 5).map((line) => line.slice(0, 180)),
  } : undefined;
  return JSON.stringify({
    instruction: note.body,
    feedback: note.replies?.map((text) => text.slice(0, 450)),
    skill,
    projectContext: context,
    fps: FPS,
    rules: "Return one JSON object matching reply (plus returnId if requested). Supported fields: summary (max 200), refusal (max 300 if unsupported), title (max 48), cue (fork frame in [start, end)), caption (max 120), captionStart/captionEnd (relative frames), preset (Quiet title/Lower third/Chapter), captionMode (Two lines/Word by word/Single line), crop (16:9/9:16/1:1), follow (bool), x/y (-50..50), scale (25..250), opacity (0..100), speed (0.25/0.5/0.75/1/1.5/2), transition (Cut/Fade/Slide/Dissolve), filter (Original/Warm/Monochrome), contrast/saturation/brightness (0..200), track (Mix/Voice/Music/Effects), volume (0..100), fadeIn/fadeOut (frames), duck/reduceNoise/beats (bool). Add only requested edits.",
    reply: { project, base: revision, id, revision: note.revision, start, end },
  });
}

export function editorMentionCandidates(
  editors: readonly EditorAgent[],
  projectScope?: string,
): MentionCandidate[] {
  return editors.map((e) => ({
    key: e.agentId,
    label: e.name,
    seed: e.agentId,
    pm: false,
    projectId: projectScope || null,
    section: "nexus",
    memberKind: "agent",
    note: e.harness ?? null,
  }));
}

export function buildEditorMentionControl(
  editors: readonly EditorAgent[],
  projectScope?: string,
): CommentMentionControl | null {
  const candidates = editorMentionCandidates(editors, projectScope);
  if (!candidates.length) return null;
  return {
    candidates,
    reachOf: () => ({ notified: true, reason: null }),
  };
}

export function useEditors(
  plugins: PluginInteropAPI | undefined,
  selectedAgentId: string,
  onAgent: (id: string, name: string) => void,
) {
  const [editors, setEditors] = useState<EditorAgent[]>([]);
  const [accessDenied, setAccessDenied] = useState(false);
  const selectedAgentIdRef = useRef(selectedAgentId);
  const onAgentRef = useRef(onAgent);
  selectedAgentIdRef.current = selectedAgentId;
  onAgentRef.current = onAgent;

  useEffect(() => {
    if (!plugins) { setEditors([]); setAccessDenied(false); return; }
    let ctl = new AbortController();
    const refresh = () => {
      ctl.abort();
      ctl = new AbortController();
      const active = ctl;
      void listEditorsWithStatus(plugins, active.signal).then(({ editors: items, accessDenied: denied }) => {
        if (active.signal.aborted) return;
        setEditors(items);
        setAccessDenied(denied);
        if (items.length && !items.some((e) => e.agentId === selectedAgentIdRef.current)) {
          onAgentRef.current(items[0].agentId, items[0].name);
        }
      });
    };
    refresh();
    const onFocus = () => { refresh(); };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      ctl.abort();
    };
  }, [plugins]);

  return { editors, accessDenied, setAccessDenied };
}

export function Send({
  memory,
  note,
  project,
  revision,
  plugins,
  editors,
  accessDenied,
  onAccessDenied,
  skills = VIDEO_SKILLS.filter((s) => s.defaultCurated),
  selectedSkill,
  onSkill,
  selectedAgentId,
  onAgent,
  save,
  settle,
  flush,
  mentionButton,
}: {
  memory?: Project;
  note: Note;
  project: string;
  revision: number;
  plugins?: PluginInteropAPI;
  editors: readonly EditorAgent[];
  accessDenied: boolean;
  onAccessDenied: (denied: boolean) => void;
  skills?: VideoSkill[];
  selectedSkill: string;
  onSkill: (skillId: string) => void;
  selectedAgentId: string;
  onAgent: (agentId: string, name: string) => void;
  save: (n: Note) => void;
  settle: (id: number, delivery: NonNullable<Note["delivery"]>) => void;
  flush: () => Promise<void>;
  mentionButton?: React.ReactNode;
}) {
  const [destination, setTarget] = useState<(PreparedEditor & { brief: string })>();
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState(false);
  const [openMenu, setOpenMenu] = useState<"plus" | "agent" | null>(null);
  const busy = useRef<AbortController>();
  const rowRef = useRef<HTMLDivElement>(null);
  const brief = instruction(note, revision, project, memory, selectedSkill);
  const target = destination?.brief === brief ? destination : undefined;

  useEffect(() => { setTarget(undefined); setStatus(""); }, [brief, selectedAgentId]);
  useEffect(() => () => busy.current?.abort(), []);
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (ev: MouseEvent) => {
      if (!rowRef.current?.contains(ev.target as Node)) setOpenMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openMenu]);

  const mentionCandidates = editorMentionCandidates(editors);
  const mentionedCandidate = mentionCandidates.length
    ? mentionedIn(note.body, mentionCandidates)[0]
    : undefined;
  const mentionedEditor = mentionedCandidate
    ? editors.find((e) => e.agentId === mentionedCandidate.key)
    : undefined;
  const mentionName = extractMentionedAgentName(note.body);
  const chosen = mentionedEditor ?? editors.find((e) => e.agentId === selectedAgentId) ?? editors[0];
  const agentLabel = chosen?.name || mentionName || "Editor";
  const label = chosen ? `Send to ${chosen.name}` : "Send to agent";

  async function openAccessReview() {
    if (!plugins) return;
    try {
      await plugins.reviewAccess({ pluginId: "lens.nexus" });
    } catch {
      setStatus("Could not open Plugin access. Open Plugins › Access to allow Video to reach Nexus.");
    }
  }

  async function send() {
    if (!plugins || busy.current) return;
    setOpenMenu(null);
    setPending(true);
    const ctl = busy.current = new AbortController();
    try {
      if (!target) {
        setStatus("Checking agent session…");
        const selector = chosen
          ? { agentId: chosen.agentId }
          : mentionName
            ? { preferredName: mentionName }
            : {};
        const dest = await prepareEditor(plugins, selector, ctl.signal);
        if (!ctl.signal.aborted) {
          onAccessDenied(false);
          setTarget({ ...dest, brief });
          onAgent(dest.agentId, dest.name);
        }
        setStatus("");
        return;
      }
      const delivery: NonNullable<Note["delivery"]> = {
        requestId: crypto.randomUUID(),
        session: target.sessionId,
        agentId: target.agentId,
        agentName: target.name,
        skill: selectedSkill,
        state: "sending",
      };
      // Record intent before crossing the plugin boundary. Never replay on mount.
      flushSync(() => save({ ...note, agentName: target.name, refusal: undefined, delivery }));
      try {
        await flush();
        ctl.signal.throwIfAborted();
        const { messageId } = await dispatchEditor(plugins, target.target, brief, delivery.requestId, selectedSkill, ctl.signal);
        flushSync(() => settle(note.id, { ...delivery, state: "delivered", messageId }));
        await flush().catch(() => {});
      } catch (err) {
        settle(note.id, { ...delivery, state: "unknown" });
        throw err;
      }
    } catch (e) {
      if (e instanceof EditorAccessDeniedError) onAccessDenied(true);
      setStatus(e instanceof Error ? e.message : "Unable to send.");
    }
    finally { busy.current = undefined; setPending(false); }
  }

  return (
    <div ref={rowRef} className="lv-composer-foot">
      {target && (
        <div className="lv-confirm-inline">
          <p className="lv-confirm-meta">
            Text only · Skill: {selectedSkill} · {target.name} · {target.sessionId}
          </p>
          <details>
            <summary>Review brief and project context</summary>
            <pre className="lv-brief-pre">{brief}</pre>
          </details>
          <div className="lv-actions">
            <button type="button" className="lv-key lv-key-bare" onClick={() => setTarget(undefined)}>
              Cancel
            </button>
            <button
              type="button"
              className="lv-key lv-key-main"
              disabled={pending}
              onClick={() => void send()}
            >
              Confirm send to {target.name}
            </button>
          </div>
        </div>
      )}

      {accessDenied && plugins && (
        <div className="lv-access-inline">
          <button type="button" className="lv-key" onClick={() => void openAccessReview()}>
            Review access
          </button>
        </div>
      )}

      {status && <small className="lv-send-status" role="status">{status}</small>}

      <div className="lv-box-row">
        <div className="lv-menu-anchor">
          <button
            type="button"
            className="lv-tool"
            aria-label="Add or save note"
            aria-haspopup="menu"
            aria-expanded={openMenu === "plus"}
            title="Save note"
            onClick={() => setOpenMenu((m) => (m === "plus" ? null : "plus"))}
          >
            <PlusIcon size={16} />
          </button>
          {openMenu === "plus" && (
            <div className="lv-menu lv-menu-up" role="menu" aria-label="Note actions">
              <button
                type="button"
                role="menuitem"
                disabled={!note.body || pending}
                onClick={() => {
                  save(note);
                  setOpenMenu(null);
                }}
              >
                Save note
              </button>
            </div>
          )}
        </div>

        <div className="lv-menu-anchor">
          <button
            type="button"
            className="lv-chip lv-agent-chip"
            aria-label="Who does it and skill"
            aria-haspopup="menu"
            aria-expanded={openMenu === "agent"}
            title="Who does it and skill"
            onClick={() => setOpenMenu((m) => (m === "agent" ? null : "agent"))}
          >
            <AgentFace name={agentLabel} seed={chosen?.agentId || agentLabel} />
            <span>{agentLabel}</span>
          </button>
          {openMenu === "agent" && (
            <div className="lv-menu lv-menu-up lv-menu-wide" role="menu" aria-label="Agent and skill">
              <div className="lv-menu-head">Who does it</div>
              {editors.length > 0 ? (
                editors.map((e) => (
                  <button
                    key={e.agentId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={chosen?.agentId === e.agentId}
                    onClick={() => {
                      onAgent(e.agentId, e.name);
                      setOpenMenu(null);
                    }}
                  >
                    <AgentFace name={e.name} seed={e.agentId} />
                    <span className="lv-menu-label">{e.name}</span>
                    {chosen?.agentId === e.agentId && <TickIcon size={13} />}
                  </button>
                ))
              ) : (
                <div className="lv-menu-note">
                  {accessDenied ? "Allow Nexus access to pick an online agent." : "No online agents yet."}
                </div>
              )}
              {skills.length > 0 && (
                <>
                  <div className="lv-menu-sep" />
                  <div className="lv-menu-head">Skill</div>
                  {skills.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selectedSkill === s.id}
                      title={s.summary}
                      onClick={() => {
                        onSkill(s.id);
                        setOpenMenu(null);
                      }}
                    >
                      <span className="lv-menu-label">{s.label}</span>
                      {selectedSkill === s.id && <TickIcon size={13} />}
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>

        {mentionButton}

        <span className="lv-g" />

        <button
          type="button"
          className="lv-tool"
          aria-label="Speak"
          title="Speak"
          disabled
        >
          <MicIcon size={16} />
        </button>

        <button
          type="button"
          className="lv-send"
          aria-label={target ? `Confirm send to ${target.name}` : label}
          title={target ? `Confirm send to ${target.name}` : label}
          disabled={!plugins || !note.body || pending}
          onClick={() => void send()}
        >
          <SendUpIcon size={16} />
        </button>
      </div>
    </div>
  );
}
