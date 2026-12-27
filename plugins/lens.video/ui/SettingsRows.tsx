import { OneOf, OnOff, RowGroup, SettingLine, type PluginInteropAPI } from "@lens/plugin";
import { useAccess } from "./Handoff";
import { VIDEO_SKILLS } from "./skills";
import type { SpeechModelOption } from "./storage";

/** What a speech model is good for, where its own name says little. */
const CAPTIONS: Readonly<Record<string, string>> = { "openai/whisper-base": "Fast", "openai/whisper-large-v3-turbo": "More exact" };

export function SettingsRows({ loop, onLoop, model, models, onModel, curated, onSkill, disabled, problem, plugins }: {
  loop: boolean;
  onLoop: (on: boolean) => Promise<void>;
  model: string;
  models: readonly SpeechModelOption[];
  onModel: (id: string) => Promise<void>;
  curated: readonly string[];
  onSkill: (id: string, on: boolean) => Promise<void>;
  disabled: boolean;
  problem: string | null;
  plugins?: PluginInteropAPI;
}) {
  const access = useAccess(plugins);
  return <>
    <RowGroup title="Editor">
      <SettingLine label="Repeat the part you select" rowId="video-loop">
        <OnOff label="Repeat the part you select" value={loop} disabled={disabled} onChange={(on) => void onLoop(on)} />
      </SettingLine>
      <SettingLine label="Captions are made with" rowId="video-captions" hint="On this computer, without the internet.">
        <OneOf label="Captions are made with" value={model} disabled={disabled} onChange={(id) => void onModel(id)}
          options={models.map((m) => ({ value: m.id, label: (CAPTIONS[m.id] ?? m.label) + (m.cached ? "" : " (loads first)") }))} />
      </SettingLine>
    </RowGroup>
    <RowGroup title="What agents know about video" rowId="video-skills">
      {VIDEO_SKILLS.map(({ id, plain: [name, says] }) => (
        <SettingLine key={id} label={name} hint={says}>
          {id === "lens-video" ? "Always on" : <OnOff label={name} value={curated.includes(id)} disabled={disabled} onChange={(on) => void onSkill(id, on)} />}
        </SettingLine>
      ))}
    </RowGroup>
    {problem ? <p className="lens-rows-after" role="alert" data-tone="bad">{problem}</p> : null}
    <RowGroup title="Agents" after={access.status || "Films and comments are kept in the project they belong to."}>
      <SettingLine label="Choose a conversation" rowId="video-conversation" hint="The agent you talk to about a clip." onOpen={plugins && (() => void access.request(false))} />
      <SettingLine label="What Video may do" rowId="video-access" hint="Managed with the plugin." onOpen={plugins && (() => void access.request(true))} />
    </RowGroup>
  </>;
}
