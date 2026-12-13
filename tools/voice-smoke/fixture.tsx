import { createRoot } from "react-dom/client";
import { MessageVoice } from "../../plugins/lens.nexus/ui/components/MessageVoice";
import { useMessageAccessory } from "../../src/ui/features/chat/rows/ChatMessageItem";
import type { NexusUi } from "../../plugins/lens.nexus/ui/runtime";

// Fixed synthetic paragraph. Never collect request arguments, audio, or transcripts.
const paragraph = "Welcome to Lens. This is a short test of read aloud.";
const status = document.querySelector("output")!;
const results: Record<string, string | number> = {};
function report(key: string, value: string | number) {
  results[key] = value;
  status.textContent = Object.entries(results).map(([k, v]) => k + ": " + v).join("\n");
}
const verbs = ["model_registry", "model_ready", "model_speak", "model_pull", "model_cancel"];
const ui = { ctx: { backend: {
  async invoke(verb: string, args: Record<string, unknown> = {}) {
    if (!verbs.includes(verb)) throw Error("Unsupported smoke request");
    const prewarm = verb === "model_ready" && args.prewarm === true;
    if (prewarm) report("prewarm", "requested");
    const response = await fetch("/voice", {
      method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verb, args }),
    });
    if (!response.ok) {
      report("failed", verb + " " + response.status);
      throw Error("Voice smoke request failed");
    }
    const value = await response.json();
    if (prewarm) report("prewarm", value.warming ? "warming" : "acknowledged");
    if (verb === "model_pull" && value.audioBase64 && !results.firstFrameMs)
      report("firstFrameMs", Math.round(performance.now() - tappedAt));
    return value;
  },
} } } as unknown as NexusUi;

let tappedAt = 0;
let sequence = 0;
document.addEventListener("click", event => {
  if (!(event.target instanceof Element) || !event.isTrusted ||
      !event.target.closest('button[aria-label^="Play"]')) return;
  tappedAt = performance.now();
  sequence++;
  for (const key of ["firstAudioMs", "firstFrameMs", "failed"]) delete results[key];
  report("play", sequence);
}, true);

// A parallel analyser observes the running Web Audio graph without replacing
// the destination. A successful fetch or a scheduled silent buffer isn't proof.
const start = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function (...args: Parameters<typeof start>) {
  const context = this.context as AudioContext;
  const id = sequence;
  const observe = id > 0 && results.firstAudioMs === undefined;
  const meter = observe ? context.createAnalyser() : null;
  if (meter) {
    meter.fftSize = 4096;
    this.connect(meter);
  }
  start.apply(this, args);
  if (!meter) return;
  const samples = new Float32Array(meter.fftSize);
  const timer = setInterval(() => {
    if (id !== sequence || context.state === "closed" || results.firstAudioMs !== undefined ||
        performance.now() - tappedAt > 60_000) {
      clearInterval(timer);
      return;
    }
    if (context.state !== "running" || context.currentTime <= 0) return;
    meter.getFloatTimeDomainData(samples);
    if (samples.some(sample => Math.abs(sample) > 0.01)) {
      report("firstAudioMs", Math.round(performance.now() - tappedAt));
      clearInterval(timer);
    }
  }, 10);
};

function AssistantRow() {
  const accessory = useMessageAccessory(paragraph, true, "assistant", "agent")!;
  const Paragraph = accessory.paragraphs!.p!;
  return <>
    <Paragraph node={{ type: "element", tagName: "p", properties: {},
      children: [{ type: "text", value: paragraph }] }}>{paragraph}</Paragraph>
    {accessory.action}
  </>;
}

report("width", innerWidth);
createRoot(document.querySelector("main")!).render(<MessageVoice ui={ui}>
  <AssistantRow />
</MessageVoice>);
