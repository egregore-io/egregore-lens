// Private, disposable WebRTC audio sink. Never expose a provider connection,
// SDP, data channel or browser profile to the Lens renderer.
// Keep Chromium under this dedicated helper's process group. Playwright
// otherwise detaches it, defeating the parent watchdog if Node hangs.
const children = require("node:child_process");
const spawn = children.spawn;
children.spawn = function (file, args, options) {
  if (file === process.argv[2]) options = { ...options, detached: false };
  return spawn.call(this, file, args, options);
};
const { chromium } = require("playwright-core");
const { createInterface } = require("node:readline");
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const emit = data => process.stdout.write(JSON.stringify(data) + "\n");
let launching;
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  try {
    const browser = await launching;
    await browser?.close();
  } finally {
    process.exit();
  }
}
process.stdin.on("end", close);
process.once("SIGTERM", close);
setTimeout(close, 110000).unref();

async function main() {
  launching = chromium.launch({
    executablePath: process.argv[2], chromiumSandbox: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const browser = await launching;
  if (closing) return;
  const page = await browser.newPage({ permissions: [] });
  await page.route("**/*", route => route.abort());
  await page.exposeFunction("audioFrame", data => emit({ pcm: data }));
  const offer = await page.evaluate(async () => {
    const pc = window.peer = new RTCPeerConnection({ iceServers: [] });
    const events = pc.createDataChannel("oai-events");
    window.ready = new Promise(resolve => {
      events.onmessage = event => {
        if (JSON.parse(event.data).type === "session.started") resolve();
      };
    });
    const context = new AudioContext({ sampleRate: 24000 });
    window.context = context;
    // Negotiate audio without opening a microphone.
    const silence = context.createMediaStreamDestination();
    const zero = context.createConstantSource();
    zero.offset.value = 0;
    zero.connect(silence);
    zero.start();
    pc.addTrack(silence.stream.getAudioTracks()[0], silence.stream);
    pc.ontrack = ({ track }) => {
      const stream = new MediaStream([track]);
      // Chromium requires a consuming media element for incoming WebRTC.
      const sink = window.sink = new Audio();
      sink.srcObject = stream;
      sink.muted = true;
      void sink.play();
      const node = context.createScriptProcessor(2048, 1, 1);
      context.createMediaStreamSource(stream).connect(node);
      node.connect(context.destination);
      let started = false;
      node.onaudioprocess = e => {
        if (!window.armed) return;
        const data = e.inputBuffer.getChannelData(0);
        if (!started && !data.some(x => Math.abs(x) > 0.002)) return;
        started = true;
        const pcm = Int16Array.from(data, x => Math.max(-32768, Math.min(32767, x * 32768)));
        void window.audioFrame(btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))));
      };
    };
    await pc.setLocalDescription(await pc.createOffer());
    return pc.localDescription.sdp;
  });
  emit({ offer });
  const answer = JSON.parse((await input.next()).value);
  await page.evaluate(async sdp => {
    await window.peer.setRemoteDescription({ type: "answer", sdp });
    await window.ready;
  }, answer);
  emit({ ready: true });
  if ((await input.next()).value !== "play") return close();
  await page.evaluate(() => { window.armed = true; });
  emit({ armed: true });
}
main().catch(close);
