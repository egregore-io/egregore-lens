const MAX_BYTES = 6 * 1024 * 1024;
const FORMATS = ["audio/webm", "audio/ogg", "audio/mp4", "audio/wav"];

/** Stream ordered frames; never finalize an interrupted recording. */
export async function captureVoice(
  signal: AbortSignal,
  onRecording: (finish: () => void) => void,
  upload: (audioBase64: string, mimeType: string) => Promise<void>,
  onStream?: (stream: MediaStream) => void,
): Promise<void> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined")
    throw new DOMException("Microphone unavailable", "NotFoundError");
  const mimeType = FORMATS.find(type => MediaRecorder.isTypeSupported(type));
  if (!mimeType) throw Error("Unsupported recording format");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  let sending = Promise.resolve();
  let failure: unknown;
  try {
    signal.throwIfAborted();
    onStream?.(stream);
    const recorder = new MediaRecorder(stream, { mimeType });
    const format = recorder.mimeType.split(";")[0].trim().toLowerCase();
    if (!FORMATS.includes(format)) throw Error("Unsupported recording format");
    await new Promise<void>((resolve, reject) => {
      let size = 0;
      let finishing = false;
      const finish = () => {
        if (recorder.state !== "recording") return;
        finishing = true;
        recorder.stop();
      };
      const timer = setTimeout(finish, 60_000);
      const dispose = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", fail);
        recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      };
      const fail = () => {
        dispose();
        reject(Error("Recording interrupted"));
        if (recorder.state === "recording") recorder.stop();
      };
      signal.addEventListener("abort", fail);
      recorder.ondataavailable = ({ data }) => {
        size += data.size;
        if (size > MAX_BYTES) return fail();
        if (!data.size) return;
        sending = sending.then(async () => {
          for (let offset = 0; offset < data.size; offset += 65536) {
            if (failure) return;
            signal.throwIfAborted();
            const payload = await new Promise<string>((yes, no) => {
              const reader = new FileReader();
              reader.onerror = () => no(reader.error);
              reader.onload = () => yes(String(reader.result).split(",")[1]);
              reader.readAsDataURL(data.slice(offset, offset + 65536));
            });
            await upload(payload, format);
          }
        }).catch(error => {
          failure = error;
          fail();
        });
      };
      recorder.onerror = fail;
      recorder.onstop = () => {
        if (!finishing || !size) return fail();
        dispose();
        resolve();
      };
      try {
        recorder.start(750);
        onRecording(finish);
      } catch {
        fail();
      }
    });
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
  signal.throwIfAborted();
  await sending;
  if (failure) throw failure;
  signal.throwIfAborted();
}
