import { Mic, Square, X } from "lucide-react";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "@/ui/design/primitives/controls";
import { createPortal } from "react-dom";
import { PhoneSign, PhoneWave, type PhoneHold } from "@/ui/design/patterns/phone";
import { PhoneBoxContext, PhoneBoxKey } from "@/ui/features/chat/composer/phoneBox";
import { PhoneDraftActionFallback, type CaptureDraftSelection, type DraftSpanEdit } from "@/ui/features/chat/composer/ComposerInput";
import type { PluginContext } from "../plugin-api";
import { dictate } from "../modelHub";
import { subscribeRegistry } from "../modelRegistry";
import { voiceReady } from "../voiceReady";
import { recognizePhone } from "../phoneSpeech";
import { useDictationSource } from "../phoneDictation";
import { cleanupDictation, dictationCleanupEnabled } from "../dictationCleanup";
import "./voiceInput.css";

type Props = {
  capture: CaptureDraftSelection;
  recent?: () => string;
  backend: PluginContext["backend"];
};

const VOICE_UNAVAILABLE_PREFIX = "Voice unavailable: ";

function safeVoiceUnavailableMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const raw = error.message.trim();
  if (!raw || raw.includes("\n") || raw.includes("\r")) return null;
  const idx = raw.indexOf(VOICE_UNAVAILABLE_PREFIX);
  if (idx < 0) return null;
  const prefix = raw.slice(0, idx);
  if (prefix && !/^(?:(?:Error|ValueError|RuntimeError|PluginCommandError|Command failed)[^:]*:\s*)+$/.test(prefix)) {
    return null;
  }
  const message = raw.slice(idx);
  return message.length <= 240 ? message : null;
}

export function VoiceInput({ capture, backend, recent }: Props) {
  const fallback = useContext(PhoneDraftActionFallback);
  const box = useContext(PhoneBoxContext);
  const boxRef = useRef(box);
  boxRef.current = box;
  const setPhoneActive = box?.speaks ?? null;
  const setPhoneActiveRef = useRef(setPhoneActive);
  setPhoneActiveRef.current = setPhoneActive;
  const phone = !!setPhoneActive || !!fallback;
  const phonePrimarySlot = !!fallback;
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
  // Post-dictation cleanup never owns the composer: Send and typing stay live.
  const cleaning = useRef<AbortController | null>(null);
  const [finish, setFinish] = useState<(() => void) | null>(null);
  const [status, setStatus] = useState("");
  const [heard, setHeard] = useState("");
  const [stream, setStream] = useState<MediaStream | null>(null);
  /** Release finishes dictation in the draft. Pull away to cancel. */
  const [held, setHeld] = useState<"here" | "away" | null>(null);
  /** Only tapping Send during capture submits the finished transcript. */
  const sendAfter = useRef(false);
  const busy = !!operation.current;

  function cancel() {
    operation.current?.abort();
    operation.current = null;
    setPhoneActiveRef.current?.(false);
    setFinish(null);
    setStatus("");
    setHeld(null);
    setStream(null);
  }
  useLayoutEffect(() => () => {
    operation.current?.abort();
    operation.current = null;
    cleaning.current?.abort();
    cleaning.current = null;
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
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) cancel();
    };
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

  /** Swap the dictated span for the Gateway's cleaned text unless Operator has moved on. */
  async function tidy(span: DraftSpanEdit, transcript: string, pad: [string, string],
    context: { before: string; selection: string; after: string }, trace: (stage: string) => void) {
    const controller = new AbortController();
    cleaning.current = controller;
    const stop = () => controller.abort();
    const unwatch = span.watchText(stop);
    setStatus("Cleaning up…");
    trace("cleanup.start");
    try {
      const text = await cleanupDictation(backend, transcript, { ...context, cue: "sorry" }, controller.signal);
      if (controller.signal.aborted || !span.current()) return trace("cleanup.discarded");
      // A skip, error or timeout keeps the raw transcript (and its voice context).
      if (text === null) return trace("cleanup.kept");
      // The cleaned span is no longer the exact dictation, so it carries no voice context.
      if (text !== transcript) span.replace(pad[0] + text + pad[1]);
      trace("cleanup.applied");
    } finally {
      unwatch();
      if (cleaning.current === controller) {
        cleaning.current = null;
        setStatus(current => current === "Cleaning up…" ? "" : current);
      }
    }
  }

  async function start() {
    if (operation.current) return;
    cleaning.current?.abort();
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
    sendAfter.current = false;
    setHeard("");
    setPhoneActiveRef.current?.(true);
    setStatus("Opening microphone…");
    const unwatchText = phone
      ? edit.watchText?.(() => {
          if (operation.current === controller) cancel();
        })
      : undefined;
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
      let firstPreview = true;
      const maxPreviewChars = phone ? 36 : 160;
      const preview = (value: string) => {
        if (controller.signal.aborted || !edit.current()) return;
        const trimmed = value.trim();
        if (!trimmed) return;
        if (firstPreview) trace("preview");
        firstPreview = false;
        if (boxRef.current) return setHeard(trimmed);
        const chars = Array.from(trimmed);
        const visible = chars.length > maxPreviewChars
          ? "…" + chars.slice(-(maxPreviewChars - 1)).join("")
          : trimmed;
        edit.preview?.(visible);
      };
      if (phoneSpeech) {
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
        }, trace, preview, boxRef.current ? setStream : undefined);
      }
      if (controller.signal.aborted) return;
      if (!edit.current()) return setStatus("Draft changed");
      if (!text) { trace("empty"); return setStatus("No speech detected"); }
      // Add a boundary beside a word, not inside a word or a selection.
      const { before, after, collapsed } = edit;
      const left = collapsed && /[\w.!?,;:]$/.test(before) && !/^\S/.test(after) && /^\w/.test(text);
      const right = collapsed && /^\w/.test(after) && !/\S$/.test(before) && /\w$/.test(text);
      unwatchText?.();
      const pad: [string, string] = [left ? " " : "", right ? " " : ""];
      const inserted = edit.replace(pad[0] + text + pad[1], {...context, cue:"sorry"});
      trace(inserted ? "inserted" : "changed");
      setStatus(!inserted ? "Draft changed" : interrupted ? "Interrupted · Kept confirmed words" : "");
      if (inserted && sendAfter.current && !interrupted && boxRef.current) {
        boxRef.current.submit();
        return;
      }
      const span = inserted && !interrupted && dictationCleanupEnabled() ? edit.inserted?.() : null;
      if (span) void tidy(span, text, pad, context, trace);
    } catch (error) {
      if (!controller.signal.aborted) trace("error");
      if (!controller.signal.aborted) {
        const detailed = safeVoiceUnavailableMessage(error);
        setStatus(!edit.current() ? "Draft changed"
          : error instanceof DOMException && error.name === "NotAllowedError" ? "Allow microphone access"
          : error instanceof DOMException && error.name === "NotFoundError" ? "Microphone unavailable"
          : error instanceof DOMException && error.name === "NotSupportedError" ? "Try High quality in Voice settings"
          : error instanceof DOMException && error.name === "NetworkError" ? "Speech service offline"
          : error instanceof DOMException && error.name === "TimeoutError" ? "Voice timed out · Tap to retry"
          : detailed ?? "Voice unavailable");
      }
    } finally {
      unwatchText?.();
      if (operation.current === controller) {
        edit.preview?.("");
        operation.current = null;
        setPhoneActiveRef.current?.(false);
        setFinish(null);
        setHeld(null);
        setStream(null);
      }
    }
  }

  const offered = phoneSpeech || configured || busy;
  if (box) {
    const hold: PhoneHold = {
      start() { setHeld("here"); void start(); },
      move(away) { setHeld(away ? "away" : "here"); },
      end(kept) {
        if (kept && finish) {
          setHeld(null);
          finish();
          return;
        }
        // It may have ended by itself; what it said then stays to be read.
        if (!operation.current) return setHeld(null);
        cancel();
        if (kept) setStatus("Hold until it listens");
      },
    };
    const cue = held === "away" ? "Release to cancel" : held ? "Release to edit, pull away to cancel" : busy ? "" : status;
    const main = held ? { does: "speak" as const, label: "Release to edit", press() {} }
      : busy ? { does: "send" as const, label: "Send what is said", disabled: !finish, press: () => { sendAfter.current = true; finish?.(); } }
      : offered && box.main.empty ? { does: "speak" as const, label: "Start voice input", quiet: true, press: () => void start() }
      : box.main;
    return <>
      {cue && box.cue && createPortal(<span className="lens-phone-cue" role="status" data-away={held === "away" || undefined}>{cue}</span>, box.cue)}
      {busy && <div className="nx-speaking">
        {!held && <PhoneSign bare label="Cancel voice input" onClick={cancel}><X /></PhoneSign>}
        {finish && stream ? <PhoneWave stream={stream} />
          : <span className="nx-speaking-words" role="status" data-heard={finish && heard ? "" : undefined}>{finish ? heard || "Listening…" : status}</span>}
        {!held && <PhoneSign bare label="Finish voice input" disabled={!finish} onClick={finish ?? undefined}><Square fill="currentColor" /></PhoneSign>}
      </div>}
      {!busy && offered && box.main.does === "send" && !box.main.empty &&
        <PhoneSign bare label="Start voice input" onMouseDown={event => event.preventDefault()} onClick={() => void start()}><Mic /></PhoneSign>}
      <PhoneBoxKey main={main} full={box.full} hold={offered && (!busy || held) ? hold : undefined} held={!!held} />
    </>;
  }
  if (phone && !offered) return fallback;
  const action = finish ? "Finish voice input" : "Start voice input";
  return <span className="nx-voice-input">
    {status && <span className="nx-voice-status" role="status">{status}</span>}
    {busy && <IconButton variant="ghost" size="icon-sm" title="Cancel voice input" aria-label="Cancel voice input"
      onClick={cancel}><X aria-hidden="true" /></IconButton>}
    {(phone || !busy || finish) && <IconButton variant={phonePrimarySlot ? "primary" : finish ? "secondary" : "ghost"} size="icon-sm"
      disabled={busy && !finish}
      className={phonePrimarySlot ? "lens-composer-action lens-composer-send" : undefined}
      aria-label={action} title={action} onClick={finish ?? start}
      onMouseDown={event => event.preventDefault()}>
      {finish ? <Square aria-hidden="true" fill="currentColor" /> : <Mic aria-hidden="true" />}
    </IconButton>}
  </span>;
}
