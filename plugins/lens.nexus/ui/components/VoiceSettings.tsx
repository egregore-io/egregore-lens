import { useEffect, useState } from "react";
import { chooseDictationSource, useDictationSource } from "../phoneDictation";
import type { NexusUi } from "../runtime";
import { subscribeRegistry, type ModelRegistry } from "../modelRegistry";

type Entry = {
  type: "speech-to-text" | "text-to-speech";
  name: string;
  endpoint: string;
  keyRef?: string | null;
};
type Settings = { models: Entry[]; cleanupModel: "codex" | "claude" | "off" };

function valid(model: Entry) {
  if (!/^[\w./:-]{1,128}$/.test(model.name) ||
      (model.keyRef && !/^secret:\/\/[A-Za-z0-9_.-]{1,100}$/.test(model.keyRef))) return false;
  try {
    const url = new URL(model.endpoint);
    return !/[\\\s?#]/.test(model.endpoint) && !url.username && !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  } catch { return false; }
}

export function VoiceSettings({ ui }: { ui: NexusUi }) {
  if (typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-mobile"))
    return <PhoneVoiceSettings ui={ui} />;
  return <DesktopVoiceSettings ui={ui} />;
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

function PhoneVoiceSettings({ ui }: { ui: NexusUi }) {
  const source = useDictationSource();
  const [registry, setRegistry] = useState<ModelRegistry>({ models: [] });
  useEffect(() => subscribeRegistry(ui.ctx.backend, setRegistry), [ui]);
  return <div className="nx-settings-stack">
    <div className="nx-settings-head"><h2>Voice</h2></div>
    <label className="nx-mem-field">Dictation
      <select className="nx-qbtn" value={source} onChange={e => chooseDictationSource(e.target.value)}>
        <option value="phone">Phone speech recognition</option>
        <option value="whisper">High quality · Whisper</option>
      </select>
    </label>
    <p className="nx-settings-note">Phone recognition may use your device’s online speech service.
      Only Whisper streams audio to Lens. Nexus handles text cleanup when you send.</p>
    {registry.models.map(({ name, type, location }, index) => {
      const details = [humanVoiceModelType(type), humanVoiceModelLocation(location)].filter(Boolean).join(" · ");
      return <section className="nx-settings-panel" key={index}>
        <strong>{name}</strong>
        {details && <p className="nx-settings-note">{details}</p>}
      </section>;
    })}
  </div>;
}

function ReadAloudRoute({ ui }: { ui: NexusUi }) {
  const [registry, setRegistry] = useState<ModelRegistry>({ models: [] });
  useEffect(() => subscribeRegistry(ui.ctx.backend, setRegistry), [ui]);
  const route = registry.models.find(m => m.type === "text-to-speech");
  return route?.name === "Codex realtime"
    ? <p className="nx-settings-note">Read aloud · {route.location === "kokoro" ? "Kokoro" : route.name}</p>
    : null;
}

function DesktopVoiceSettings({ ui }: { ui: NexusUi }) {
  const [models, setModels] = useState<Entry[] | null>(null);
  const [cleanupModel, setCleanup] = useState<Settings["cleanupModel"]>("codex");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    ui.ctx.backend.invoke<Settings>("voice_models").then(
      result => { if (active) { setModels(result.models); setCleanup(result.cleanupModel ?? "codex"); } },
      () => { if (active) setNotice("Voice unavailable"); },
    );
    return () => { active = false; };
  }, [ui]);
  const change = (next: Entry[]) => { setModels(next); setNotice(""); };
  const save = async () => {
    if (!models || saving) return;
    if (!models.every(valid)) {
      setNotice("Check names, HTTPS endpoints and secret:// references.");
      return;
    }
    setSaving(true);
    try {
      const result = await ui.ctx.backend.invoke<Settings>("voice_configure", {
        cleanupModel,
        models: models.map(({ keyRef, ...entry }) => keyRef ? { ...entry, keyRef } : entry),
      });
      setModels(result.models);
      setNotice("Saved");
    } catch { setNotice("Could not save voice settings."); }
    finally { setSaving(false); }
  };
  return <div className="nx-settings-stack">
    <div className="nx-settings-head">
      <h2>Voice</h2>
      <p className="nx-settings-note">Managed Kokoro prefers Codex realtime through your ChatGPT login
        and falls back to Kokoro when unavailable. Only Play sends message text.
        Custom models use the first saved endpoint of each type.</p>
    </div>
    {models?.some(m => m.name === "kokoro" && m.type === "text-to-speech") && <ReadAloudRoute ui={ui} />}
    <p className="nx-settings-note">Managed Whisper uses recent chat excerpts for spelling.
      Nexus handles text cleanup when you send a dictated draft.</p>
    {models?.map((item, index) => {
      const update = (patch: Partial<Entry>) =>
        change(models.map((model, i) => i === index ? { ...model, ...patch } : model));
      return <section className="nx-settings-panel" key={index}>
        <div className="nx-settings-panel-head">
          <select className="nx-qbtn" aria-label="Type" value={item.type} disabled={saving}
            onChange={e => update({ type: e.target.value as Entry["type"] })}>
            <option value="speech-to-text">Speech to text</option>
            <option value="text-to-speech">Text to speech</option>
          </select>
          <button className="nx-qbtn" type="button" disabled={saving}
            onClick={() => change(models.filter((_, i) => index !== i))}>Remove</button>
        </div>
        <label className="nx-mem-field">Name
          <input className="nx-mem-input" value={item.name} disabled={saving} maxLength={128}
            onChange={e => update({ name: e.target.value })} />
        </label>
        <label className="nx-mem-field">Endpoint
          <input type="url" className="nx-mem-input" value={item.endpoint} disabled={saving}
            maxLength={512} placeholder="https://…/v1" onChange={e => update({ endpoint: e.target.value })} />
        </label>
        <label className="nx-mem-field">Key reference
          <input className="nx-mem-input" autoComplete="off" spellCheck={false} value={item.keyRef ?? ""}
            placeholder="Optional · secret://name" disabled={saving} onChange={e => update({ keyRef: e.target.value })} />
        </label>
        {item.keyRef && <p className="nx-settings-note">References require Nexus Secrets. Until available, this model stays off.</p>}
      </section>;
    })}
    <div className="nx-settings-panel-head">
      <button className="nx-qbtn" type="button" disabled={saving || !models || models.length >= 16}
        onClick={() => models && change([...models, { name: "", endpoint: "",
          type: models.some(m => m.type === "speech-to-text") ? "text-to-speech" : "speech-to-text" }])}>Add model</button>
      <span className="nx-settings-note" role="status">{notice}</span>
      <button className="nx-qbtn nx-qbtn-pri" type="button" disabled={saving || !models}
        onClick={() => void save()}>Save</button>
    </div>
  </div>;
}
