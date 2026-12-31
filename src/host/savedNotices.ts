// Nexus tells on its local socket that a plugin has saved something: one connection for as long as somebody listens. A notice
// only says that there is something new. Nobody asks by the clock, and nothing of this passes through the Gateway.
import { connect, type Socket } from "node:net";
import { nexusEndpoint, object, requestFrame } from "./nexusSocket";
import type { Subscribe } from "./pluginEvents";

const PLUGIN = "lens";
const MAX_NOTICE = 1024 * 1024;
/** So long after a lost connection, less and less often. A new start of Nexus begins another visit, with a listener of its own. */
const AGAIN_MS = [250, 1000, 5000, 15_000, 60_000];

export function savedNotices(home: string): Subscribe {
  return onPosition => {
    let socket: Socket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let left = false;
    let lost = 0;

    async function listen() {
      const endpoint = await nexusEndpoint(home);
      if (left) return;
      const { requestId, frame } = await requestFrame(endpoint, { mode: "query", method: "events.subscribe", params: { events: ["data.saved"] } });
      if (left) return;
      await new Promise<void>((resolve, reject) => {
        const own = socket = connect({ path: endpoint.path });
        let bytes = Buffer.alloc(0);
        const fail = () => { own.destroy(); reject(new Error("Nexus does not tell any more")); };
        own.once("error", fail);
        own.once("close", () => (left ? resolve() : fail()));
        own.once("connect", () => own.write(frame));
        own.on("data", (chunk: Buffer) => {
          bytes = Buffer.concat([bytes, chunk]);
          while (bytes.length >= 4) {
            const size = bytes.readUInt32BE();
            if (!size || size > MAX_NOTICE) return fail();
            if (bytes.length < 4 + size) return;
            let told: unknown;
            try { told = JSON.parse(bytes.subarray(4, 4 + size).toString("utf8")); } catch { return fail(); }
            bytes = bytes.subarray(4 + size);
            if (!object(told)) return fail();
            if (told.requestId === requestId) {
              if (told.error) return fail();
              // It listens now. What was saved before that is not told.
              lost = 0;
              onPosition(null);
            } else if (told.event === "data.saved" && object(told.data) && Array.isArray(told.data.changed)) {
              for (const part of told.data.changed) {
                if (object(part) && part.plugin === PLUGIN) onPosition(Number.isSafeInteger(part.savedPosition) ? part.savedPosition as number : null);
              }
            }
          }
        });
      });
    }
    function begin() {
      listen().catch(() => {
        if (left) return;
        onPosition(null);
        timer = setTimeout(begin, AGAIN_MS[Math.min(lost++, AGAIN_MS.length - 1)]);
        (timer as { unref?(): void }).unref?.();
      });
    }
    begin();
    return () => { left = true; clearTimeout(timer); socket?.destroy(); };
  };
}
