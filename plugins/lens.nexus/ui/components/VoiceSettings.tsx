// Settings · Voice: microphone test, dictation, voice models, the
// voice model page and the Read aloud page. The phone shows the read-only
// model registry and never endpoint controls.
import { WorkWord } from "@/ui/design/motion/WorkWord";
import { AccessLead, InsetBox } from "./access/AccessKit";
import { FormField } from "@/ui/design/patterns/forms";
import { PageComing } from "@/ui/design/patterns/layout/PageComing";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, AudioLines, Check, KeyRound, Mic, MoreHorizontal, Plus, Volume2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/design/primitives/overlays";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { chooseDictationSource, useDictationSource } from "../phoneDictation";
import { saveDictationCleanup, useDictationCleanup } from "../dictationCleanup";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { visibleMembers } from "../model";
import { subscribeRegistry, type ModelRegistry } from "../modelRegistry";
import { speakSentence } from "../modelHub";
import { voiceReady } from "../voiceReady";
import {
  saveReadAloudPrefs,
  useReadAloudPrefs,
  type ReadAloudMode,
} from "../readAloudPrefs";
import {
  FocusCard,
  ListRow,
  PageHeader,
  Panel,
  StatePanel,
  StatusPill,
  ToggleRow,
} from "./kit";
import { InnerHead, OneOf, OnOff, RowButton, RowGroup, SaveLine, SettingLine, TextField, useSettingsLook } from "@/ui/design/patterns/settingRows";
import { VoiceRows } from "./VoiceRows";
import "./nexusManager.css";

type Entry = {
  type: "speech-to-text" | "text-to-speech";
  name: string;
  endpoint: string;
  keyRef?: string | null;
  /** Off models stay stored but are never chosen. */
  enabled?: boolean;
};
type Cleanup = "codex" | "claude" | "off";
type Settings = { models: Entry[]; cleanupModel: Cleanup };

export function validVoiceModel(model: Entry) {
  if (!/^[\w./:-]{1,128}$/.test(model.name) ||
      (model.keyRef && !/^secret:\/\/[A-Za-z0-9_.-]{1,100}$/.test(model.keyRef))) return false;
  try {
    const url = new URL(model.endpoint);
    return !/[\\\s?#]/.test(model.endpoint) && !url.username && !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  } catch { return false; }
}

const VOICE_MODEL_TYPE_LABELS: Record<string, string> = {
  "speech-to-text": "Speech to text",
  "text-to-speech": "Text to speech",
};

const VOICE_MODEL_LOCATION_LABELS: Record<string, string> = {
  local: "On this computer",
  colab: "Managed",
  custom: "Custom endpoint",
  kokoro: "Kokoro",
  remote: "Remote",
  cloud: "Cloud",
  phone: "On this phone",
  device: "On this phone",
};

function humanizeVoiceWord(value: string): string {
  const cleaned = value.trim().replace(/[-_]+/g, " ");
  if (!cleaned) return "";
  return cleaned[0]!.toUpperCase() + cleaned.slice(1);
}

export function humanVoiceModelType(type: string): string {
  const key = type.trim().toLowerCase();
  return VOICE_MODEL_TYPE_LABELS[key] ?? humanizeVoiceWord(type);
}

export function humanVoiceModelLocation(location: string): string {
  const trimmed = location.trim();
  if (!trimmed) return "";
  const key = trimmed.toLowerCase();
  if (VOICE_MODEL_LOCATION_LABELS[key]) return VOICE_MODEL_LOCATION_LABELS[key];
  if (trimmed[0] && trimmed[0] === trimmed[0].toUpperCase() && !/[-_]/.test(trimmed)) return trimmed;
  return humanizeVoiceWord(trimmed);
}

/** "kokoro" → "Kokoro"; names keep their own spelling otherwise. */
export function voiceModelTitle(name: string) {
  return name ? name[0]!.toUpperCase() + name.slice(1) : "Unnamed model";
}

function isPhone() {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-mobile");
}

type Page = { kind: "main" } | { kind: "model"; index: number | null } | { kind: "read-aloud" };

export function VoiceSettings({
  ui,
  initialModel,
  onSubPage,
}: {
  ui: NexusUi;
  initialModel?: string;
  /** Tells the Settings page to hide its header while a sub-page is open. */
  onSubPage?: (open: boolean) => void;
}) {
  const phone = isPhone();
  const [registry, setRegistry] = useState<ModelRegistry | null>(null);
  useEffect(() => subscribeRegistry(ui.ctx.backend, setRegistry), [ui]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, reload] = useState(0);
  const [page, setPage] = useState<Page>({ kind: "main" });
  useEffect(() => {
    if (phone) return;
    let active = true;
    setFailed(false);
    ui.ctx.backend.invoke<Settings>("voice_models").then(
      (result) => {
        if (!active) return;
        setSettings({ models: result.models, cleanupModel: result.cleanupModel ?? "codex" });
        if (initialModel) {
          const index = result.models.findIndex((m) => m.name === initialModel);
          if (index >= 0) setPage({ kind: "model", index });
        }
      },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [ui, phone, revision, initialModel]);

  const subPage = page.kind !== "main" && (page.kind !== "model" || Boolean(settings));
  useEffect(() => {
    onSubPage?.(subPage);
  }, [subPage, onSubPage]);
  useEffect(() => () => onSubPage?.(false), [onSubPage]);

  const configure = async (next: Settings) => {
    const result = await ui.ctx.backend.invoke<Settings>("voice_configure", {
      cleanupModel: next.cleanupModel,
      models: next.models.map(({ keyRef, ...entry }) => (keyRef ? { ...entry, keyRef } : entry)),
    });
    setSettings({ models: result.models, cleanupModel: result.cleanupModel ?? next.cleanupModel });
  };
  const setEnabled = async (model: Entry, enabled: boolean) => {
    const result = await ui.ctx.backend.invoke<Settings>("voice_model_set_enabled", {
      id: model.name,
      type: model.type,
      enabled,
    });
    setSettings((old) => ({ models: result.models, cleanupModel: result.cleanupModel ?? old?.cleanupModel ?? "codex" }));
  };

  if (page.kind === "model" && settings)
    return (
      <VoiceModelPage
        settings={settings}
        index={page.index}
        onClose={() => setPage({ kind: "main" })}
        onSave={configure}
        onSetEnabled={setEnabled}
        onVault={() => ui.ctx.nav.openSurface("nexus", { view: "manager", section: "secrets" }, { title: "Nexus" })}
      />
    );
  if (page.kind === "read-aloud")
    return (
      <ReadAloudPage
        settings={phone ? null : settings}
        registry={registry}
        onBack={() => setPage({ kind: "main" })}
        onManage={() => setPage({ kind: "main" })}
        onSave={configure}
      />
    );
  return (
    <VoiceMain
      ui={ui}
      phone={phone}
      settings={settings}
      registry={registry}
      failed={failed}
      onRetry={() => reload((n) => n + 1)}
      onSave={configure}
      openModel={(index) => setPage({ kind: "model", index })}
      openReadAloud={() => setPage({ kind: "read-aloud" })}
    />
  );
}

const SAMPLE_BARS = Array.from({ length: 46 }, (_, i) =>
  Math.round(22 + 60 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.31)) + (i / 46) * 18),
);

function WaveArt() {
  return (
    <div className="nx-voice-art" aria-hidden="true">
      <div className="nx-voice-wave">
        {SAMPLE_BARS.map((height, i) => (
          <i key={i} style={{ height: `${height}%` }} />
        ))}
      </div>
      <div className="nx-voice-axis">
        <span>00:00</span>
        <span>12:00</span>
        <span>Now</span>
      </div>
    </div>
  );
}

/** Speaks one phrase through the read-aloud model; resolves when it ends. */
async function playPhrase(ui: NexusUi, text: string, signal: AbortSignal) {
  const audio = new AudioContext();
  try {
    await audio.resume();
    const binding = await voiceReady(ui.ctx.backend, "text-to-speech", signal, () => {});
    let tail = audio.currentTime;
    for await (const wav of speakSentence(ui.ctx.backend, binding, text, signal)) {
      const buffer = await audio.decodeAudioData(wav.slice().buffer);
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      const when = Math.max(tail, audio.currentTime);
      source.start(when);
      tail = when + buffer.duration;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, (tail - audio.currentTime) * 1000)));
  } finally {
    void audio.close();
  }
}

function VoiceMain({
  ui,
  phone,
  settings,
  registry,
  failed,
  onRetry,
  onSave,
  openModel,
  openReadAloud,
}: {
  ui: NexusUi;
  phone: boolean;
  settings: Settings | null;
  registry: ModelRegistry | null;
  failed: boolean;
  onRetry: () => void;
  onSave: (next: Settings) => Promise<void>;
  openModel: (index: number | null) => void;
  openReadAloud: () => void;
}) {
  const look = useSettingsLook();
  const snapshot = useNexusSnapshot(ui.store);
  const source = useDictationSource();
  const readAloud = useReadAloudPrefs();
  const [dictation, setDictation] = useState(source);
  const [cleanup, setCleanup] = useState<Cleanup | null>(null);
  const [readReplies, setReadReplies] = useState(readAloud.mode === "always");
  const tidySaved = useDictationCleanup();
  const [tidy, setTidy] = useState(tidySaved);
  useEffect(() => setTidy(tidySaved), [tidySaved]);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [sample, setSample] = useState<"idle" | "playing" | "failed">("idle");
  const [shown, setShown] = useState(false);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => setDictation(source), [source]);
  useEffect(() => setReadReplies(readAloud.mode === "always"), [readAloud.mode]);
  useEffect(() => () => stop.current?.abort(), []);
  const agent = visibleMembers(snapshot.members).find((m) => m.agent !== "human")?.name;
  const phrase = `“Show me the latest update from ${agent ?? "Nexus"}.”`;
  const models: { name: string; type: string; keyRef?: string | null; enabled?: boolean }[] = phone
    ? (registry?.models ?? []).map((m) => ({ name: m.name, type: m.type, keyRef: null }))
    : settings?.models ?? [];
  const tts = models.find((m) => m.type === "text-to-speech");
  const cleanupValue = cleanup ?? settings?.cleanupModel ?? "codex";

  const play = async () => {
    if (stop.current) {
      stop.current.abort();
      return;
    }
    setShown(true);
    const controller = new AbortController();
    stop.current = controller;
    setSample("playing");
    try {
      await playPhrase(ui, phrase.replace(/[“”]/g, ""), controller.signal);
      setSample("idle");
    } catch {
      setSample(controller.signal.aborted ? "idle" : "failed");
    } finally {
      stop.current = null;
    }
  };

  const save = async () => {
    setSaving(true);
    setNotice(null);
    try {
      chooseDictationSource(dictation);
      saveDictationCleanup(tidy);
      saveReadAloudPrefs({
        ...readAloud,
        mode: readReplies ? "always" : readAloud.mode === "always" ? "request" : readAloud.mode,
      });
      if (!phone && settings && cleanupValue !== settings.cleanupModel)
        await onSave({ ...settings, cleanupModel: cleanupValue });
      setCleanup(null);
      setNotice({ error: false, text: "Saved" });
    } catch {
      setNotice({ error: true, text: "Could not save voice settings." });
    } finally {
      setSaving(false);
    }
  };

  const firstOfType = new Set<number>();
  for (const type of ["speech-to-text", "text-to-speech"]) {
    const index = models.findIndex((m) => m.type === type);
    if (index >= 0) firstOfType.add(index);
  }
  const enabled = (name: string, type: string) =>
    registry?.models.find((m) => m.name === name && m.type === type)?.enabled;

  if (look) return (
    <VoiceRows
      models={models}
      nameOf={voiceModelTitle}
      cleanup={phone || !settings ? null : settings.cleanupModel}
      failed={failed}
      loaded={phone ? !!registry : !!settings}
      stateOf={(model, index) => {
        const on = model.enabled === false ? false : enabled(model.name, model.type);
        return model.keyRef ? { tone: "warn", label: "Waits for the vault" } : on === false ? { label: "Off" }
          : firstOfType.has(index) ? { tone: "good", label: "On" } : { label: "Standby" };
      }}
      onCleanup={(cleanupModel) => onSave({ ...settings!, cleanupModel })}
      onVoice={phone || !settings ? undefined : (index) => onSave({ ...settings, models: voiceFirst(settings.models, index) })}
      onListen={(signal) => playPhrase(ui, phrase.replace(/[“”]/g, ""), signal)}
      onRetry={onRetry}
      onOpen={phone ? undefined : openModel}
      onAdd={!phone && settings && settings.models.length < 16 ? () => openModel(null) : undefined}
    />
  );
  return (
    <div className="nx-settings-stack" data-testid="nexus-settings-voice">
      <AccessLead
        eyebrow="Microphone test"
        title="Try a short phrase"
        body="This preview illustrates the input level without using your microphone."
        action={
          <Button variant="outline" onClick={() => void play()} aria-pressed={sample === "playing"}>
            <AudioLines size={14} aria-hidden="true" />
            {sample === "playing" ? "Stop sample" : "Play sample"}
          </Button>
        }
        diagram={<WaveArt />}
      />
      {shown ? (
        <InsetBox role="status" data-testid="nexus-voice-sample">
          <p>{phrase}</p>
          {sample === "failed" ? <p>Read aloud is unavailable right now.</p> : null}
        </InsetBox>
      ) : null}
      <div className="nx-split">
        <Panel data-settings-row="dictation" title="Dictation">
          <div className="nx-mgr-form">
            <FormField className="nx-field" label="Speech recognition">
              <Select value={dictation} disabled={saving} onChange={(e) => setDictation(e.currentTarget.value)}>
                <option value="whisper">High quality · Whisper</option>
                <option value="phone">Phone speech recognition</option>
              </Select>
            </FormField>
            {!phone ? (
              <FormField className="nx-field" label="Clean up the transcript">
                <Select
                  value={cleanupValue}
                  disabled={saving || !settings}
                  onChange={(e) => setCleanup(e.currentTarget.value as Cleanup)}
                >
                  <option value="codex">Codex</option>
                  <option value="claude">Claude</option>
                  <option value="off">Off</option>
                </Select>
              </FormField>
            ) : null}
            <div className="nx-voice-toggle" data-settings-row="dictation-cleanup">
              <ToggleRow
                title="Clean up dictation"
                subtitle="Tidy dictated words in the composer · This device"
                checked={tidy}
                disabled={saving}
                onChange={setTidy}
              />
            </div>
            <div className="nx-voice-toggle">
              <ToggleRow
                title={
                  <button type="button" className="nx-list-title-btn" onClick={(e) => { e.preventDefault(); openReadAloud(); }}>
                    Read replies aloud
                  </button>
                }
                subtitle={`${tts ? voiceModelTitle(tts.name) : "No voice"} · This device`}
                checked={readReplies}
                disabled={saving}
                onChange={setReadReplies}
              />
            </div>
            <Button variant="primary" className="nx-mgr-wide" disabled={saving} onClick={() => void save()}>
              <WorkWord busy={saving} failed={notice?.error} words={["Save changes", "Saving…", "Saved"]} />
            </Button>
            {notice ? (
              <p className="nx-panel-note" role={notice.error ? "alert" : "status"}>
                {notice.text}
              </p>
            ) : null}
          </div>
        </Panel>
        <Panel
          data-settings-row="models"
          title="Voice models"
          action={
            !phone && settings && settings.models.length < 16 ? (
              <Button variant="outline" size="sm" onClick={() => openModel(null)}>
                <Plus size={14} aria-hidden="true" />
                Add model
              </Button>
            ) : undefined
          }
        >
          {failed ? (
            <StatePanel
              tone="error"
              title="Voice unavailable"
              actions={<Button variant="outline" onClick={onRetry}>Retry</Button>}
            />
          ) : (phone ? !registry : !settings) ? (
            <PageComing shape="rows" label="Loading voice models…" />
          ) : !models.length ? (
            <p className="nx-panel-note">No voice models. Voice is off.</p>
          ) : (
            models.map((model, index) => {
              const on = model.enabled === false ? false : enabled(model.name, model.type);
              const pill = model.keyRef
                ? { tone: "warning" as const, label: "Waiting for vault" }
                : on === false
                  ? { tone: "default" as const, label: "Off" }
                  : firstOfType.has(index)
                    ? { tone: "good" as const, label: "On" }
                    : { tone: "default" as const, label: "Standby" };
              return (
                <ListRow
                  key={`${index}:${model.name}`}
                  leading={
                    model.type === "text-to-speech" ? (
                      <Volume2 size={17} aria-hidden="true" />
                    ) : (
                      <Mic size={17} aria-hidden="true" />
                    )
                  }
                  title={voiceModelTitle(model.name)}
                  subtitle={humanVoiceModelType(model.type)}
                  trailing={<StatusPill tone={pill.tone}>{pill.label}</StatusPill>}
                  onClick={phone ? undefined : () => openModel(index)}
                />
              );
            })
          )}
        </Panel>
      </div>
    </div>
  );
}

/** The first model that speaks is the one in use: this puts another one in its place. */
function voiceFirst(list: readonly Entry[], voice: number): Entry[] {
  const models = [...list];
  const first = models.findIndex((m) => m.type === "text-to-speech");
  if (voice >= 0 && first >= 0 && voice !== first) models.splice(first, 0, ...models.splice(voice, 1));
  return models;
}

function VoiceModelPage({
  settings,
  index,
  onClose,
  onSave,
  onSetEnabled,
  onVault,
}: {
  settings: Settings;
  index: number | null;
  onClose: () => void;
  onSave: (next: Settings) => Promise<void>;
  onSetEnabled: (model: Entry, enabled: boolean) => Promise<void>;
  onVault: () => void;
}) {
  const look = useSettingsLook();
  const existing = index === null ? null : settings.models[index] ?? null;
  const [draft, setDraft] = useState<Entry>(
    existing ?? {
      name: "",
      endpoint: "",
      type: settings.models.some((m) => m.type === "speech-to-text") ? "text-to-speech" : "speech-to-text",
    },
  );
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const update = (patch: Partial<Entry>) => {
    setDraft({ ...draft, ...patch });
    setNotice(null);
  };
  const [toggling, setToggling] = useState(false);
  const toggle = async (on: boolean) => {
    // A new model saves its switch with Save model; a stored one switches now.
    if (!existing) {
      update({ enabled: on });
      return;
    }
    setToggling(true);
    setNotice(null);
    try {
      await onSetEnabled(existing, on);
      setDraft((d) => ({ ...d, enabled: on }));
    } catch {
      setNotice(on ? "Could not turn this model on." : "Could not turn this model off.");
    } finally {
      setToggling(false);
    }
  };
  const save = async () => {
    const clean: Entry = { ...draft, keyRef: draft.keyRef?.trim() || null };
    if (!validVoiceModel(clean)) {
      setNotice("Check the name, an HTTPS endpoint and a secret:// reference.");
      return;
    }
    setSaving(true);
    try {
      const models = [...settings.models];
      if (index === null) models.push(clean);
      else models[index] = clean;
      await onSave({ ...settings, models });
      onClose();
    } catch {
      setNotice("Could not save this model.");
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    if (index === null) return;
    setSaving(true);
    try {
      await onSave({ ...settings, models: settings.models.filter((_, i) => i !== index) });
      onClose();
    } catch {
      setNotice("Could not remove this model.");
    } finally {
      setSaving(false);
    }
  };
  if (look) {
    const changed = Boolean(existing) && (["name", "type", "endpoint"] as const).some((key) => draft[key] !== existing![key]) ||
      Boolean(existing) && (draft.keyRef ?? "") !== (existing!.keyRef ?? "");
    const kinds = [{ value: "speech-to-text", label: "Speech to text" }, { value: "text-to-speech", label: "Text to speech" }] as const;
    return (
      <div data-testid="nexus-voice-model">
        <InnerHead back="Voice" onBack={onClose} title={existing ? voiceModelTitle(existing.name) : "Add a voice model"} say={existing ? undefined : "Connect a speech service of your own."} />
        <RowGroup>
          <SettingLine label="Name" stacked>
            <TextField aria-label="Name" value={draft.name} maxLength={128} disabled={saving} placeholder="For example studio-voice" onChange={(e) => update({ name: e.currentTarget.value })} />
          </SettingLine>
          <SettingLine label="What it does">
            <OneOf label="What it does" value={draft.type} options={kinds} disabled={saving} onChange={(type) => update({ type })} />
          </SettingLine>
          <SettingLine label="Address" stacked>
            <TextField type="url" aria-label="Address" value={draft.endpoint} maxLength={512} placeholder="https://" disabled={saving} onChange={(e) => update({ endpoint: e.currentTarget.value })} />
          </SettingLine>
          <SettingLine label="Key" hint="The name of one you keep in the vault. Not every service needs it." stacked>
            <TextField aria-label="Key from the vault" value={draft.keyRef ?? ""} placeholder="secret://name" disabled={saving} onChange={(e) => update({ keyRef: e.currentTarget.value })} />
            <RowButton kind="icon" aria-label="Open the vault" title="Open the vault" onClick={onVault}><KeyRound aria-hidden="true" /></RowButton>
          </SettingLine>
          <SettingLine label="Use this model">
            <OnOff label="Use this model" value={(existing ?? draft).enabled !== false} disabled={saving || toggling} data-testid="nexus-voice-model-enabled" onChange={(on) => void toggle(on)} />
          </SettingLine>
          {existing ? <SettingLine label="Remove this model"><RowButton kind="quiet" disabled={saving} onClick={() => void remove()}>Remove</RowButton></SettingLine> : null}
        </RowGroup>
        {existing ? <SaveLine changed={changed} saving={saving} error={notice} onUndo={() => { setDraft(existing); setNotice(null); }} onSave={() => void save()} /> : <>
          {notice ? <p role="alert" data-tone="bad" className="lens-rows-after">{notice}</p> : null}
          <div className="lens-row-actions" data-end="">
            <RowButton kind="quiet" disabled={saving} onClick={onClose}>Cancel</RowButton>
            <RowButton kind="key" disabled={saving} onClick={() => void save()}>Add</RowButton>
          </div>
        </>}
      </div>
    );
  }
  return (
    <div className="nx-solo" data-testid="nexus-voice-model">
      <FocusCard
        icon={<AudioLines size={22} />}
        title="Voice model"
        subtitle="Connect a speech service using a saved reference."
        footer={
          <>
            {index !== null ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    className="nx-focus-more"
                    aria-label="More model actions"
                    disabled={saving}
                  >
                    <MoreHorizontal size={15} aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={() => void remove()}>Remove model</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <Button variant="outline" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={saving} onClick={() => void save()}>
              {saving ? "Saving…" : "Save model"}
            </Button>
          </>
        }
      >
        <FormField className="nx-field" label="Name">
          <Input value={draft.name} maxLength={128} disabled={saving} onChange={(e) => update({ name: e.currentTarget.value })} />
        </FormField>
        <FormField className="nx-field" label="Type">
          <Select
            value={draft.type}
            disabled={saving}
            onChange={(e) => update({ type: e.currentTarget.value as Entry["type"] })}
          >
            <option value="speech-to-text">Speech to text</option>
            <option value="text-to-speech">Text to speech</option>
          </Select>
        </FormField>
        <FormField className="nx-field" label="Endpoint">
          <Input
            type="url"
            value={draft.endpoint}
            maxLength={512}
            placeholder="https://…/v1"
            disabled={saving}
            onChange={(e) => update({ endpoint: e.currentTarget.value })}
          />
        </FormField>
        <FormField className="nx-field" label="Vault reference">
          <Input
            autoComplete="off"
            spellCheck={false}
            value={draft.keyRef ?? ""}
            placeholder="Optional · secret://name"
            disabled={saving}
            onChange={(e) => update({ keyRef: e.currentTarget.value })}
          />
        </FormField>
        <div className="nx-voice-toggle">
          <ToggleRow
            title="Enable model"
            subtitle="Uses the selected voice service."
            checked={(existing ?? draft).enabled !== false}
            disabled={saving || toggling}
            testId="nexus-voice-model-enabled"
            onChange={(on) => void toggle(on)}
          />
        </div>
        <Button variant="outline" className="nx-mgr-wide" onClick={onVault}>
          <KeyRound size={14} aria-hidden="true" />
          View vault
        </Button>
        {notice ? (
          <p className="nx-panel-note" role="alert">
            {notice}
          </p>
        ) : null}
      </FocusCard>
    </div>
  );
}

function ReadAloudPage({
  settings,
  registry,
  onBack,
  onManage,
  onSave,
}: {
  settings: Settings | null;
  registry: ModelRegistry | null;
  onBack: () => void;
  onManage: () => void;
  onSave: (next: Settings) => Promise<void>;
}) {
  const prefs = useReadAloudPrefs();
  const source: { name: string; type: string }[] = settings ? settings.models : registry?.models ?? [];
  const voices = source
    .map((m, index) => ({ m, index }))
    .filter(({ m }) => m.type === "text-to-speech");
  const [voice, setVoice] = useState(voices[0]?.index ?? -1);
  useEffect(() => setVoice(voices[0]?.index ?? -1), [voices[0]?.index]);
  const [mode, setMode] = useState<ReadAloudMode>(prefs.mode);
  const [skipCode, setSkipCode] = useState(prefs.skipCode);
  const [linkTitles, setLinkTitles] = useState(prefs.linkTitles);
  const [punctuation, setPunctuation] = useState((settings?.cleanupModel ?? "codex") !== "off");
  const [keepOriginal, setKeepOriginal] = useState(prefs.keepOriginal);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    setNotice(null);
    try {
      saveReadAloudPrefs({ mode, skipCode, linkTitles, keepOriginal });
      if (settings) {
        const first = settings.models.findIndex((m) => m.type === "text-to-speech");
        const models = voiceFirst(settings.models, voice);
        const cleanupModel: Cleanup = punctuation
          ? settings.cleanupModel === "off" ? "codex" : settings.cleanupModel
          : "off";
        if (cleanupModel !== settings.cleanupModel || voice !== first)
          await onSave({ models, cleanupModel });
      }
      setNotice({ error: false, text: "Saved" });
    } catch {
      setNotice({ error: true, text: "Could not save read aloud settings." });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="nx-read-aloud" data-testid="nexus-read-aloud">
      <PageHeader
        before={
          <Button variant="outline" onClick={onBack}>
            <ArrowLeft size={14} aria-hidden="true" />
            Voice settings
          </Button>
        }
        title="Read aloud"
        subtitle="Choose which voice reads messages on this device."
      />
      <Panel title="Playback">
        <div className="nx-formset">
          <FormField className="nx-field" label="Voice model">
            <Select
              value={String(voice)}
              disabled={saving || !settings || voices.length < 2}
              onChange={(e) => setVoice(Number(e.currentTarget.value))}
            >
              {voices.length ? (
                voices.map(({ m, index }) => (
                  <option key={index} value={index}>
                    {voiceModelTitle(m.name)}
                  </option>
                ))
              ) : (
                <option value="-1">No voice model</option>
              )}
            </Select>
          </FormField>
          <FormField className="nx-field" label="Read messages">
            <Select value={mode} disabled={saving} onChange={(e) => setMode(e.currentTarget.value as ReadAloudMode)}>
              <option value="request">On request</option>
              <option value="headphones">When using headphones</option>
              <option value="always">Always</option>
            </Select>
          </FormField>
          <label className="nx-check">
            <input type="checkbox" checked={skipCode} disabled={saving} onChange={(e) => setSkipCode(e.currentTarget.checked)} />
            Skip code blocks
          </label>
          <label className="nx-check">
            <input type="checkbox" checked={linkTitles} disabled={saving} onChange={(e) => setLinkTitles(e.currentTarget.checked)} />
            Read link titles instead of addresses
          </label>
        </div>
      </Panel>
      <Panel title="Transcription">
        <div className="nx-formset">
          <label className="nx-check">
            <input
              type="checkbox"
              checked={punctuation}
              disabled={saving || !settings}
              onChange={(e) => setPunctuation(e.currentTarget.checked)}
            />
            Clean up punctuation
          </label>
          <label className="nx-check">
            <input type="checkbox" checked={keepOriginal} disabled={saving} onChange={(e) => setKeepOriginal(e.currentTarget.checked)} />
            Keep the original transcript
          </label>
        </div>
        <div className="nx-page-actions nx-read-aloud-actions">
          {notice ? (
            <span className="nx-panel-note" role={notice.error ? "alert" : "status"}>
              {notice.text}
            </span>
          ) : null}
          <Button variant="outline" onClick={onManage}>
            Manage models
          </Button>
          <Button variant="primary" disabled={saving} onClick={() => void save()}>
            <Check size={14} aria-hidden="true" />
            Save
          </Button>
        </div>
      </Panel>
    </div>
  );
}
