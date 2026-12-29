import { Square, Volume2 } from "lucide-react";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { ChatMessageAccessoryContext } from "@/ui/features/chat/rows/ChatMessageItem";
import type { NexusUi } from "../runtime";
import { speakSentence } from "../modelHub";
import { voiceReady } from "../voiceReady";
import { getRegistry } from "../modelRegistry";
import "./messageVoice.css";

export function MessageVoice({ ui, active = true, epoch, children }: {
  ui: NexusUi; active?: boolean; epoch?: number; children: ReactNode;
}) {
  const render = useCallback((text: string, role: string, authorKind?: string) => {
    // Other humans can also appear on the assistant side of a channel.
    if (role !== "assistant" || (authorKind !== undefined && authorKind !== "agent")) return;
    return { action: <PlayMessage key={epoch} ui={ui} text={text} /> };
  }, [epoch, ui]);
  return <ChatMessageAccessoryContext.Provider value={active ? render : null}>
    {children}
  </ChatMessageAccessoryContext.Provider>;
}

// Derive audio only from the source. The DOM supplies highlight targets, never speech.
type Part = HTMLElement;

function words(node: Nodes): string {
  switch (node.type) {
    case "text": case "inlineCode": return node.value;
    case "code": return node.value;
    case "table": return node.children.map(words).join("\n");
    case "tableRow": return node.children.map(words).join(", ");
    case "break": return "\n";
    case "image": case "imageReference": return node.alt ?? "";
    default: return "children" in node
      ? node.children.map(words).filter(Boolean).join(["root", "list", "listItem", "blockquote"].includes(node.type) ? "\n" : "")
      : "";
  }
}

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

function* voiceChunks(text: string, part?: Part) {
  for (const { segment } of sentences.segment(text)) {
    // Some transcripts have long runs without punctuation. Prefer a word
    // boundary but don't lose text or split a surrogate pair.
    for (let start = 0; start < segment.length;) {
      let end = Math.min(start + 240, segment.length);
      if (end < segment.length) {
        const space = segment.lastIndexOf(" ", end - 1);
        if (space > start + 120) end = space + 1;
        else if (/[\uD800-\uDBFF]/.test(segment[end - 1])) end--;
      }
      const chunk = segment.slice(start, end).trim();
      if (chunk) yield { text: chunk, part };
      start = end;
    }
  }
}

// Include headings and list items even when they don't have a <p> control.
function* blocks(node: Nodes): Generator<Nodes> {
  if (node.type === "root" || node.type === "list" || node.type === "listItem" || node.type === "blockquote") {
    for (const child of node.children) yield* blocks(child);
  } else {
    yield node;
  }
}

function* clips(button: HTMLElement | null, body: string, realtime: boolean) {
  const root = button?.closest(".lens-chat-item")?.querySelector(".lens-chat-assistant-bounds, .nxw-markdown");
  const elements = Array.from(root?.querySelectorAll<HTMLElement>("p,li,h1,h2,h3,h4,h5,h6,pre,table") ?? [])
    .filter(el => !el.parentElement?.closest("table,pre") && !(el.matches("li") && el.querySelector(":scope > p")));
  let index = 0;
  const tree = fromMarkdown(body, { extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()] });
  for (const block of blocks(tree)) {
    const selector = block.type === "heading" ? "h" + block.depth :
      block.type === "table" ? "table" : block.type === "code" ? "pre" : "p,li";
    const pos = elements.findIndex((el, i) => i >= index && el.matches(selector));
    if (pos >= 0) index = pos + 1;
    let pending;
    for (const chunk of voiceChunks(words(block).trim(), elements[pos])) {
      if (realtime && pending && pending.text.length + chunk.text.length < 240) {
        pending.text += " " + chunk.text;
      } else {
        if (pending) yield pending;
        pending = chunk;
      }
    }
    if (pending) yield pending;
  }
}

// One voice per renderer, including split panes. The owning row alone can
// retire its request; switching rows makes late synthesis and decode inert.
let stopCurrent: (() => void) | undefined;

const warmed = new WeakMap<object, number>();

function PlayMessage({ ui, text }: { ui: NexusUi; text: string }) {
  const playButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = playButton.current;
    if (!button || typeof IntersectionObserver === "undefined") return;
    const backend = ui.ctx.backend;
    const observer = new IntersectionObserver(entries => {
      if (document.hidden || !entries.some(e => e.isIntersecting)) return;
      if ((warmed.get(backend) ?? 0) > Date.now()) return;
      warmed.set(backend, Date.now() + 15000);
      void getRegistry(backend).then(({models}) => {
        const entry = models.find(m => m.type === "text-to-speech");
        if (!entry?.enabled || entry.name !== "Codex realtime" || !button.isConnected) return;
        const {name, type, revision} = entry;
        return backend.invoke("model_ready", {name, type, revision, prewarm: true});
      }).catch(() => {});
    });
    observer.observe(button);
    return () => observer.disconnect();
  }, [ui]);
  const [phase, setPhase] = useState<"idle" | "playing" | "error" | "warming">("idle");
  const stop = useRef<() => void>();
  const current = useRef<Part>();
  useEffect(() => {
    setPhase("idle");
    return () => stop.current?.();
  }, [ui, text]);
  useEffect(() => {
    const host = playButton.current?.closest(".lens-chat-action-row, .nxw-actions");
    if (!host) return;
    if (phase === "idle") {
      host.removeAttribute("data-voice-active");
      return;
    }
    host.setAttribute("data-voice-active", "");
    return () => host.removeAttribute("data-voice-active");
  }, [phase]);
  useEffect(() => {
    if (phase !== "error") return;
    const timer = window.setTimeout(() => setPhase("idle"), 3500);
    return () => window.clearTimeout(timer);
  }, [phase]);

  async function toggle() {
    if (stop.current) return stop.current();
    stopCurrent?.();
    let audio: AudioContext | undefined;
    const scheduled = new Map<AudioBufferSourceNode, Part | undefined>();
    let resume: (() => void) | undefined;
    let exhausted = false;
    let tail = 0;
    let watchdog: number | undefined;
    function guardProgress(ms: number) {
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => finish(true), ms);
    }
    function highlight(part?: Part) {
      if (current.current === part) return;
      current.current?.removeAttribute("data-speaking");
      current.current = part;
      part?.setAttribute("data-speaking", "");
    }
    const controller = new AbortController();
    function finish(failed = false) {
      if (stopCurrent !== cancel) return;
      controller.abort();
      window.clearTimeout(watchdog);
      stopCurrent = stop.current = undefined;
      window.removeEventListener("pagehide", cancel);
      for (const source of scheduled.keys()) {
        source.onended = null;
        source.stop();
        source.disconnect();
      }
      scheduled.clear();
      resume?.();
      void audio?.close();
      highlight();
      setPhase(failed ? "error" : "idle");
    }
    const cancel = () => finish();
    stopCurrent = stop.current = cancel;
    window.addEventListener("pagehide", cancel);
    setPhase("playing");
    try {
      // Unlock audio inside the phone tap, before awaiting the backend.
      audio = new AudioContext();
      guardProgress(5000);
      await audio.resume();
      if (stopCurrent !== cancel) return;
      window.clearTimeout(watchdog);
      const binding = await voiceReady(ui.ctx.backend, "text-to-speech", controller.signal,
        () => setPhase("warming"));
      if (controller.signal.aborted) return;
      setPhase("playing");
      guardProgress(30000);
      const chunks = clips(playButton.current, text, JSON.parse(binding).name === "Codex realtime");
      let next = chunks.next();
      function prepare() {
        if (next.done) return;
        const chunk = next.value;
        next = chunks.next();
        const stream = speakSentence(ui.ctx.backend, binding, chunk.text, controller.signal, !next.done, () => {
          if (controller.signal.aborted) return;
          if (!scheduled.size) setPhase("warming");
          guardProgress(30000);
        });
        // Begin exactly one successor. Observe rejection immediately, surface it in order.
        const first = stream.next();
        void first.catch(() => {});
        return { chunk, stream, first };
      }
      let pending = prepare();
      while (pending) {
        const {chunk, stream, first} = pending;
        let frame = await first;
        if (controller.signal.aborted) return;
        if (frame.done) return finish(true);
        setPhase("playing");
        pending = prepare();
        for (; !frame.done; frame = await stream.next()) {
          if (controller.signal.aborted) return;
          const wav = frame.value;
          const buffer = await audio.decodeAudioData(wav.slice().buffer);
          if (controller.signal.aborted) return;
          const source = audio.createBufferSource();
          source.buffer = buffer;
          source.connect(audio.destination);
          scheduled.set(source, chunk.part);
          source.onended = () => {
            if (!scheduled.delete(source)) return;
            source.disconnect();
            highlight(scheduled.values().next().value);
            resume?.();
            resume = undefined;
            if (exhausted && !scheduled.size) finish();
          };
          // Schedule against the audio clock. onended can run late on
          // mobile; it releases capacity but never starts the next buffer.
          const when = Math.max(tail, audio.currentTime);
          source.start(when);
          tail = when + buffer.duration;
          guardProgress(30000 + (tail - audio.currentTime) * 1000);
          if (scheduled.size === 1) highlight(chunk.part);
          // Four 85 ms WebRTC packets cannot cover peer retirement. Buffer
          // about a second for tiny frames, still cap larger clips at four.
          while (!controller.signal.aborted && scheduled.size >= 4 &&
              (scheduled.size >= 14 || tail - audio.currentTime >= 1)) {
            await new Promise<void>(resolve => { resume = resolve; });
          }
          if (controller.signal.aborted) return;
        }
        if (controller.signal.aborted) return;
      }
      exhausted = true;
      if (!scheduled.size) finish();
    } catch {
      finish(true);
    }
  }

  const playing = phase === "playing" || phase === "warming";
  const label = playing ? "Stop playback" : "Play message";
  return <span className="nx-message-voice">
    <button ref={playButton} type="button" data-state={phase}
      data-chat-play-message="" aria-label={label} title={label} onClick={() => void toggle()}>
      {playing ? <Square size={13} fill="currentColor" /> : <Volume2 size={15} />}
    </button>
    {phase === "error" && <span role="status" className="nx-voice-error">Voice unavailable</span>}
    {phase === "warming" && <span role="status" className="nx-voice-error">Voice starting…</span>}
  </span>;
}
