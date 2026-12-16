import { Mic, Square, X } from "lucide-react";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "@/ui/design/primitives/controls";
import { PhoneDraftActionActive, PhoneDraftActionFallback, type CaptureDraftSelection } from "@/ui/features/chat/composer/ComposerInput";
import type { PluginContext } from "../plugin-api";
import { dictate } from "../modelHub";
import { subscribeRegistry } from "../modelRegistry";
import { voiceReady } from "../voiceReady";
import { recognizePhone } from "../phoneSpeech";
import { useDictationSource } from "../phoneDictation";
import "./voiceInput.css";

type Props = {
  capture: CaptureDraftSelection;
  recent?: () => string;
  backend: PluginContext["backend"];
};

export function VoiceInput({ capture, backend, recent }: Props) {
  const fallback = useContext(PhoneDraftActionFallback);
  const setPhoneActive = useContext(PhoneDraftActionActive);
  const setPhoneActiveRef = useRef(setPhoneActive);
  setPhoneActiveRef.current = setPhoneActive;
  const phone = !!fallback;
  const source = useDictationSource();
  const phoneSpeech = phone && source === "phone";
  const [configured, setConfigured] = useState(false);
  useEffect(() => {
    if (!phone || phoneSpeech) return;
    return subscribeRegistry(backend, result => {
      setConfigured(!!result.models.find(entry => entry.type === "speech-to-text")?.enabled);
    });
  }, [phone, phoneSpeech, backend]);
  const operation = useRef<AbortController | null>(null);
  const [finish, setFinish] = useState<(() => void) | null>(null);
  const [status, setStatus] = useState("");
  const busy = !!operation.current;

  function cancel() {
    operation.current?.abort();
    operation.current = null;
    setPhoneActiveRef.current?.(false);
    setFinish(null);
    setStatus("");
  }
  useLayoutEffect(() => () => {
    operation.current?.abort();
    operation.current = null;
    setPhoneActiveRef.current?.(false);
  }, []);
  useEffect(() => {
    if (!busy) {
      if (!status || status === "Interrupted · Tap mic to retry") return;
      const timer = setTimeout(() => setStatus(""), 5000);
      return () => clearTimeout(timer);
    }
    const interrupt = () => {
      if (!operation.current) return;
      cancel();
      setStatus("Interrupted · Tap mic to retry");
    };
    const background = () => { if (document.hidden) interrupt(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") cancel(); };
    window.addEventListener("pagehide", interrupt);
    document.addEventListener("visibilitychange", background);
    background();
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pagehide", interrupt);
      document.removeEventListener("visibilitychange", background);
      document.removeEventListener("keydown", escape);
    };
  }, [busy, status]);

  async function start() {
    if (operation.current) return;
    const edit = capture();
    if (!edit) return setStatus("Draft unavailable · Tap mic to retry");
    const controller = new AbortController();
    const id = crypto.randomUUID().replaceAll("-", "");
    const trace = (stage: string) => {
      const detail = {id, stage, at: Date.now()};
      try {
        console.info("lens-voice", detail);
        if (phone) window.dispatchEvent(new CustomEvent("lens-voice-stage", {detail}));
      } catch { /* best effort only */ }
    };
    trace(phoneSpeech ? "phone.tap" : "whisper.tap");
    controller.signal.addEventListener("abort", () => {
      edit.preview?.("");
      trace("cancel");
    }, {once: true});
    operation.current = controller;
    setPhoneActiveRef.current?.(true);
    setStatus("Opening microphone…");
    try {
      const context = {
        before: edit.before.slice(-1024).replace(/^[\uDC00-\uDFFF]/, ""),
        selection: (edit.selection ?? "").slice(0, 1024).replace(/[\uD800-\uDBFF]$/, ""),
        after: edit.after.slice(0, 1024).replace(/[\uD800-\uDBFF]$/, ""),
      };
      const finishing = () => {
        setFinish(null);
        setStatus("Transcribing…");
      };
      const recording = (stop: () => void) => {
        trace("recording");
        setFinish(() => () => { trace("stop"); finishing(); stop(); });
        setStatus("Recording");
      };
      let text: string;
      let interrupted = false;
      if (phoneSpeech) {
        let first = true;
        const preview = (value: string) => {
          if (controller.signal.aborted || !edit.current()) return;
          if (first) trace("preview");
          first = false;
          edit.preview?.(Array.from(value).slice(-36).join(""));
        };
        text = (await recognizePhone(controller.signal, recording, preview, () => { interrupted = true; })).trim();
        if (controller.signal.aborted) return;
      } else {
        const binding = await voiceReady(backend, "speech-to-text", controller.signal,
          () => setStatus("Voice starting…"));
        if (controller.signal.aborted) return;
        if (!edit.current()) return setStatus("Draft changed");
        setStatus("Opening microphone…");
        trace("bound");
        text = await dictate(backend, binding, controller.signal, recording, finishing, () => edit.current(), {
          ...context,
          recent: (recent?.() ?? "").slice(-800).replace(/^[\uDC00-\uDFFF]/, ""),
        }, trace);
      }
      if (controller.signal.aborted) return;
      if (!edit.current()) return setStatus("Draft changed");
      if (!text) { trace("empty"); return setStatus("No speech detected"); }
      // Add a boundary beside a word, not inside a word or a selection.
      const { before, after, collapsed } = edit;
      const left = collapsed && /[\w.!?,;:]$/.test(before) && !/^\S/.test(after) && /^\w/.test(text);
      const right = collapsed && /^\w/.test(after) && !/\S$/.test(before) && /\w$/.test(text);
      const inserted = edit.replace((left ? " " : "") + text + (right ? " " : ""), {...context, cue:"sorry"});
      trace(inserted ? "inserted" : "changed");
      setStatus(!inserted ? "Draft changed" : interrupted ? "Interrupted · Kept confirmed words" : "");
    } catch (error) {
      if (!controller.signal.aborted) trace("error");
      if (!controller.signal.aborted) setStatus(!edit.current() ? "Draft changed"
        : error instanceof DOMException && error.name === "NotAllowedError" ? "Allow microphone access"
        : error instanceof DOMException && error.name === "NotFoundError" ? "Microphone unavailable"
        : error instanceof DOMException && error.name === "NotSupportedError" ? "Try High quality in Voice settings"
        : error instanceof DOMException && error.name === "NetworkError" ? "Speech service offline"
        : error instanceof DOMException && error.name === "TimeoutError" ? "Voice timed out · Tap to retry"
        : "Voice unavailable");
    } finally {
      if (operation.current === controller) {
        edit.preview?.("");
        operation.current = null;
        setPhoneActiveRef.current?.(false);
        setFinish(null);
      }
    }
  }

  if (fallback && !phoneSpeech && !configured && !busy) return fallback;
  const action = finish ? "Finish voice input" : "Start voice input";
  return <span className="nx-voice-input">
    {status && <span className="nx-voice-status" role="status">{status}</span>}
    {busy && <IconButton variant="ghost" size="icon-sm" title="Cancel voice input" aria-label="Cancel voice input"
      onClick={cancel}><X aria-hidden="true" /></IconButton>}
    {(phone || !busy || finish) && <IconButton variant={phone ? "primary" : finish ? "secondary" : "ghost"} size="icon-sm"
      disabled={busy && !finish}
      className={phone ? "lens-composer-action lens-composer-send" : undefined}
      aria-label={action} title={action} onClick={finish ?? start}
      onMouseDown={event => event.preventDefault()}>
      {finish ? <Square aria-hidden="true" fill="currentColor" /> : <Mic aria-hidden="true" />}
    </IconButton>}
  </span>;
}
