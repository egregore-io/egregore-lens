/** Audio stays with Android's recognizer or the browser's speech service.
 * Never forward microphone data to Lens or change providers mid-utterance. */
type Result = { isFinal: boolean; 0: { transcript: string } };
type Recognizer = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onstart: (() => void) | null;
  onresult: ((event: { results: ArrayLike<Result> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
};
type SpeechHost = {
  SpeechRecognition?: new () => Recognizer;
  webkitSpeechRecognition?: new () => Recognizer;
  lensSpeech?: {
    postMessage(data: string): void;
    onmessage: ((event: { data: string }) => void) | null;
  };
};

function errorName(code: string) {
  switch (code) {
    case "not-allowed": case "service-not-allowed": case "NotAllowedError": case "SecurityError": return "NotAllowedError";
    case "network": case "NetworkError": return "NetworkError";
    case "timeout": case "TimeoutError": return "TimeoutError";
    case "aborted": case "AbortError": return "AbortError";
    case "audio-capture": case "busy": case "NotFoundError": return "NotFoundError";
    default: return "NotSupportedError";
  }
}

export function recognizePhone(signal: AbortSignal, onRecording: (stop: () => void) => void,
  onPartial: (text: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const host = window as SpeechHost;
    const port = host.lensSpeech;
    const lang = navigator.language || "en-US";
    let settled = false, listening = false, stopping = false;
    let timer: ReturnType<typeof setTimeout>;
    let dispose = () => {};
    let abort = () => {};
    let stop = () => {};

    function finish(text: string, error?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", cancel);
      signal.removeEventListener("abort", cancel);
      dispose();
      if (error) {
        try { abort(); } catch { /* recognizer already closed */ }
        reject(new DOMException("Speech input interrupted", errorName(error)));
      } else {
        resolve(text.trim());
      }
    }
    const cancel = () => finish("", "aborted");
    const visibility = () => { if (document.hidden) cancel(); };
    const fail = (code: string) => code === "no-speech" ? finish("") : finish("", code || "unavailable");
    const timeout = () => fail("timeout");
    function requestFinal() {
      if (settled || stopping) return;
      stopping = true;
      clearTimeout(timer);
      timer = setTimeout(timeout, 10_000);
      try { stop(); } catch { fail("unavailable"); }
    }
    function ready() {
      if (settled || listening) return;
      listening = true;
      clearTimeout(timer);
      timer = setTimeout(requestFinal, 60_000);
      onRecording(requestFinal);
    }

    if (signal.aborted || document.hidden) return cancel();
    timer = setTimeout(timeout, 20_000);
    signal.addEventListener("abort", cancel, { once: true });
    window.addEventListener("pagehide", cancel);
    document.addEventListener("visibilitychange", visibility);
    // No await before start: speech recognition needs the tap's user activation.
    try {
      if (port) {
        if (port.onmessage) return fail("busy");
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
        const post = (action: string) => port.postMessage(JSON.stringify({ id, action, lang }));
        abort = () => post("cancel");
        stop = () => post("stop");
        dispose = () => { port.onmessage = null; };
        port.onmessage = event => {
          if (settled) return;
          let message;
          try { message = JSON.parse(event.data); } catch { return; }
          if (message?.id !== id) return;
          if (message.type === "ready") ready();
          else if (message.type === "error") fail(message.error);
          else if (typeof message.text === "string") {
            if (message.type === "partial") onPartial(message.text);
            if (message.type === "final") finish(message.text);
          }
        };
        post("start");
        return;
      }
      const Speech = host.SpeechRecognition ?? host.webkitSpeechRecognition;
      if (!Speech) return fail("unavailable");
      const api = new Speech();
      let confirmed = "";
      stop = () => api.stop();
      abort = () => api.abort();
      dispose = () => { api.onstart = api.onerror = api.onresult = api.onend = null; };
      api.lang = lang;
      api.interimResults = true;
      api.continuous = true;
      api.onstart = ready;
      api.onresult = ({ results }) => {
        if (settled) return;
        // The result list is cumulative. Rebuild provisional words, don't append revisions.
        const rows = Array.from(results);
        const words = (r: Result) => r[0].transcript.trim();
        confirmed = rows.filter(r => r.isFinal).map(words).join(" ");
        onPartial(rows.map(words).join(" "));
      };
      api.onerror = event => event.error === "no-speech" ? finish(confirmed) : fail(event.error);
      api.onend = () => finish(confirmed);
      api.start();
    } catch (error) {
      fail(error instanceof Error ? error.name : "unavailable");
    }
  });
}
