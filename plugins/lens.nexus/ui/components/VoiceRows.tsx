// Settings, Voice, as rows: every choice counts at once.
import { useEffect, useRef, useState } from "react";
import { Mic, Play, Plus, Square, Volume2 } from "lucide-react";
import { PageComing } from "@/ui/design/patterns/layout/PageComing";
import { OneOf, OnOff, RowButton, RowGroup, SettingLine, StateWord } from "@/ui/design/patterns/settingRows";
import { chooseDictationSource, useDictationSource } from "../phoneDictation";
import { saveDictationCleanup, useDictationCleanup } from "../dictationCleanup";
import { saveReadAloudPrefs, useReadAloudPrefs, type ReadAloudMode } from "../readAloudPrefs";

type Model = { name: string; type: string; keyRef?: string | null; enabled?: boolean };
export type CleanupModel = "codex" | "claude" | "off";

const CLEANUP = [{ value: "codex", label: "Codex" }, { value: "claude", label: "Claude" }, { value: "off", label: "Nobody" }] as const;
const SOURCES = [{ value: "whisper", label: "High quality" }, { value: "phone", label: "The phone’s own" }] as const;
const MOMENTS: readonly { value: ReadAloudMode; label: string }[] = [
  { value: "request", label: "When you ask" }, { value: "headphones", label: "With headphones" }, { value: "always", label: "Always" },
];
const HERE = "On this device.";

export function VoiceRows({ models, nameOf, cleanup, stateOf, failed, loaded, onCleanup, onVoice, onListen, onRetry, onOpen, onAdd }: {
  models: readonly Model[];
  nameOf: (name: string) => string;
  /** Null where this device can not choose it. */
  cleanup: CleanupModel | null;
  stateOf: (model: Model, index: number) => { tone?: "good" | "warn"; label: string };
  failed: boolean;
  loaded: boolean;
  onCleanup: (next: CleanupModel) => Promise<void>;
  onVoice?: (index: number) => Promise<void>;
  /** Plays a sentence until it ends or the signal stops it. */
  onListen: (signal: AbortSignal) => Promise<void>;
  onRetry: () => void;
  onOpen?: (index: number) => void;
  onAdd?: () => void;
}) {
  const source = useDictationSource();
  const tidy = useDictationCleanup();
  const prefs = useReadAloudPrefs();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);
  const save = async (run: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await run();
    } catch {
      setProblem("Could not save this. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const listen = async () => {
    if (stop.current) {
      stop.current.abort();
      return;
    }
    const controller = stop.current = new AbortController();
    setPlaying(true);
    setProblem(null);
    try {
      await onListen(controller.signal);
    } catch {
      if (!controller.signal.aborted) setProblem("The voice does not answer right now.");
    } finally {
      stop.current = null;
      setPlaying(false);
    }
  };
  const voices = models.flatMap((model, index) => (model.type === "text-to-speech" ? [{ value: String(index), label: nameOf(model.name) }] : []));
  return (
    <div data-testid="nexus-settings-voice">
      <RowGroup title="Speaking to Lens">
        <SettingLine label="Speech recognition" rowId="dictation" hint={HERE} stacked>
          <OneOf label="What you say becomes text" value={source === "phone" ? "phone" : "whisper"} options={SOURCES} onChange={chooseDictationSource} />
        </SettingLine>
        {cleanup ? (
          <SettingLine label="Tidied by" hint="Punctuation, and words you took back.">
            <OneOf label="Tidied by" value={cleanup} options={CLEANUP} disabled={busy} onChange={(next) => void save(() => onCleanup(next))} />
          </SettingLine>
        ) : null}
        <SettingLine label="Tidy your words in the message box" rowId="dictation-cleanup" hint={HERE}>
          <OnOff label="Tidy your words in the message box" value={tidy} onChange={saveDictationCleanup} />
        </SettingLine>
        <SettingLine label="Keep what you first said" hint={HERE}>
          <OnOff label="Keep what you first said" value={prefs.keepOriginal} onChange={(keepOriginal) => saveReadAloudPrefs({ ...prefs, keepOriginal })} />
        </SettingLine>
      </RowGroup>
      <RowGroup title="Reading aloud">
        <SettingLine label="Read messages aloud" rowId="read-aloud" hint={HERE} stacked>
          <OneOf label="Read messages aloud" value={prefs.mode} options={MOMENTS} onChange={(mode) => saveReadAloudPrefs({ ...prefs, mode })} />
        </SettingLine>
        <SettingLine label="Voice" stacked>
          {voices.length === 1 ? voices[0].label : voices.length ? <OneOf label="Voice" value={voices[0].value} options={voices} disabled={busy || !onVoice}
            onChange={(index) => { if (onVoice) void save(() => onVoice(Number(index))); }} /> : loaded ? "None" : null}
          <RowButton kind="quiet" aria-pressed={playing} aria-label={playing ? "Stop the voice" : "Listen to the voice"} disabled={!voices.length} onClick={() => void listen()}>
            {playing ? <Square aria-hidden="true" /> : <Play aria-hidden="true" />}{playing ? "Stop" : "Listen"}
          </RowButton>
        </SettingLine>
        <SettingLine label="Skip code">
          <OnOff label="Skip code" value={prefs.skipCode} onChange={(skipCode) => saveReadAloudPrefs({ ...prefs, skipCode })} />
        </SettingLine>
        <SettingLine label="Say the name of a link, not its address">
          <OnOff label="Say the name of a link, not its address" value={prefs.linkTitles} onChange={(linkTitles) => saveReadAloudPrefs({ ...prefs, linkTitles })} />
        </SettingLine>
      </RowGroup>
      {problem ? <p className="lens-rows-after" role="alert" data-tone="bad">{problem}</p> : null}
      <RowGroup title="Voice models" rowId="models" action={onAdd ? <RowButton aria-label="Add a voice model" onClick={onAdd}><Plus aria-hidden="true" />Add</RowButton> : undefined}>
        {failed ? <SettingLine label="The voice models do not answer."><RowButton onClick={onRetry}>Try again</RowButton></SettingLine>
          : !loaded ? <PageComing shape="rows" label="Loading voice models…" />
          : models.map((model, index) => {
            const state = stateOf(model, index);
            return (
              <SettingLine key={`${index}:${model.name}`} label={nameOf(model.name)} lead={model.type === "text-to-speech" ? <Volume2 /> : <Mic />}
                hint={model.type === "text-to-speech" ? "Reads text aloud." : "Turns speech into text."} onOpen={onOpen && (() => onOpen(index))}>
                <StateWord tone={state.tone}>{state.label}</StateWord>
              </SettingLine>
            );
          })}
        {loaded && !failed && !models.length ? <p className="lens-rows-none">No voice models, so voice is off.</p> : null}
      </RowGroup>
    </div>
  );
}
