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
    case "aborted": case "user-aborted": case "AbortError": return "AbortError";
    case "audio-capture": case "busy": case "NotFoundError": return "NotFoundError";
    default: return "NotSupportedError";
  }
}

export function recognizePhone(signal: AbortSignal, onRecording: (stop: () => void) => void,
  onPartial: (text: string) => void, onInterrupted?: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const host = window as SpeechHost;
    const port = host.lensSpeech;
    const Speech = host.SpeechRecognition ?? host.webkitSpeechRecognition;
    const lang = navigator.language || "en-US";
    let settled = false, listening = false, stopping = false;
    let waiting = false, started = false, generation = 0;
    let saved = "", confirmed = "", quiet = 0, transientRetries = 0;
    const MAX_TRANSIENT_RETRIES = 3;
    const betweenAttempts = () => {};
    const join = (words: string) => saved && words ? saved + " " + words : saved || words;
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
        const words = join(confirmed);
        const userCancelled = error === "user-aborted" || signal.aborted || document.hidden;
        if (words && !userCancelled && (errorName(error) !== "AbortError" || listening)) {
          onInterrupted?.();
          resolve(words);
        } else {
          reject(new DOMException("Speech input interrupted", errorName(error)));
        }
      } else {
        resolve(text.trim());
      }
    }
    const cancel = () => finish("", "user-aborted");
    const visibility = () => { if (document.hidden) cancel(); };
    function complete(words: string, transient = false) {
      if (settled || waiting) return;
      saved = join(words.trim());
      confirmed = "";
      if (stopping || !listening) return finish(saved);
      // A pause or transient audio-focus interruption closes one attempt, not the user's recording.
      waiting = true;
      clearTimeout(timer);
      dispose();
      if (transient && !port) {
        try { abort(); } catch { /* recognizer already closed */ }
      }
      if (port) {
        port.onmessage = betweenAttempts;
        dispose = () => { if (port.onmessage === betweenAttempts) port.onmessage = null; };
      }
      abort = () => {};
      onPartial(saved);
      if (transient) {
        timer = setTimeout(begin, 200 * 2 ** Math.max(0, transientRetries - 1));
      } else {
        quiet = words.trim() ? 0 : Math.min(quiet + 1, 5);
        timer = setTimeout(begin, 100 * 2 ** quiet);
      }
    }
    const isTransientInterruption = (code: string) =>
      listening && !stopping && !signal.aborted && !document.hidden &&
      (code === "audio-capture" || code === "busy" || code === "aborted");
    const fail = (code: string) => {
      if (code === "no-speech") return complete(confirmed);
      if (isTransientInterruption(code) && transientRetries < MAX_TRANSIENT_RETRIES) {
        transientRetries++;
        return complete(confirmed, true);
      }
      return finish("", code || "unavailable");
    };
    const timeout = () => fail("timeout");
    function requestFinal() {
      if (settled || stopping) return;
      stopping = true;
      if (waiting) return finish(saved);
      if (!started) {
        try { abort(); } catch { /* attempt already ended */ }
        return finish(saved);
      }
      clearTimeout(timer);
      timer = setTimeout(timeout, 10_000);
      try { stop(); } catch { fail("unavailable"); }
    }
    function ready() {
      if (settled || started || stopping) return;
      started = true;
      transientRetries = 0;
      clearTimeout(timer);
      if (listening) return;
      listening = true;
      onRecording(requestFinal);
    }

    if (signal.aborted || document.hidden) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    window.addEventListener("pagehide", cancel);
    document.addEventListener("visibilitychange", visibility);
    // No await before start: speech recognition needs the tap's user activation.
    begin();
    function begin() {
      if (settled || stopping) return;
      if (document.hidden || signal.aborted) return cancel();
      waiting = started = false;
      timer = setTimeout(timeout, 20_000);
      const attempt = ++generation;
      const stale = () => settled || waiting || attempt !== generation;
      try {
        if (port) {
          if (port.onmessage && port.onmessage !== betweenAttempts) return fail("busy");
          const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
          const post = (action: string) => port.postMessage(JSON.stringify({ id, action, lang }));
          abort = () => post("cancel");
          stop = () => post("stop");
          const receive = (event: {data: string}) => {
            if (stale()) return;
            let message;
            try { message = JSON.parse(event.data); } catch { return; }
            if (message?.id !== id) return;
            if (message.type === "ready") ready();
            else if (message.type === "error") fail(message.error);
            else if (typeof message.text === "string") {
              if (message.type === "partial") onPartial(join(message.text));
              if (message.type === "final") complete(message.text);
            }
          };
          port.onmessage = receive;
          dispose = () => { if (port.onmessage === receive) port.onmessage = null; };
          post("start");
          return;
        }
        if (!Speech) return fail("unavailable");
        const api = new Speech();
        stop = () => api.stop();
        abort = () => api.abort();
        dispose = () => { api.onstart = api.onerror = api.onresult = api.onend = null; };
        api.lang = lang;
        api.interimResults = true;
        api.continuous = true;
        api.onstart = () => { if (!stale()) ready(); };
        api.onresult = ({ results }) => {
          if (stale()) return;
          // The result list is cumulative. Rebuild provisional words, don't append revisions.
          const rows = Array.from(results);
          const words = (r: Result) => r[0].transcript.trim();
          confirmed = rows.filter(r => r.isFinal).map(words).join(" ");
          onPartial(join(rows.map(words).join(" ")));
        };
        api.onerror = event => { if (!stale()) fail(event.error); };
        api.onend = () => { if (!stale()) complete(confirmed); };
        api.start();
      } catch (error) {
        fail(error instanceof Error ? error.name : "unavailable");
      }
    }
  });
}
