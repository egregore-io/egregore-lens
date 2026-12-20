/**
 * Dedicated Web Worker for off-main-thread JSON serialization of phone IndexedDB
 * cache payloads (T-1909). Keeps `JSON.stringify` of large session/board/fleet
 * objects completely off the renderer main thread.
 */

type SerializeRequest =
  | {
      id: number;
      op?: "serialize";
      value: unknown;
    }
  | {
      id: number;
      op: "replica";
      revision: string;
      value: unknown;
    };

type SerializeResponse = {
  id: number;
  bytes?: Uint8Array;
  ok?: boolean;
  match?: boolean;
};

const encoder = new TextEncoder();

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<SerializeRequest>) => void) | null;
  postMessage: (msg: SerializeResponse, transfer?: Transferable[]) => void;
};

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

scope.onmessage = async (event: MessageEvent<SerializeRequest>) => {
  const req = event.data;
  if (req.op === "replica") {
    try {
      const json = JSON.stringify(req.value);
      if (json === undefined) {
        scope.postMessage({ id: req.id, ok: true, match: false });
        return;
      }
      const digest = await sha256Hex(encoder.encode(json));
      if (digest !== req.revision) {
        scope.postMessage({ id: req.id, ok: true, match: false });
        return;
      }
      const rowBytes = encoder.encode(`{"revision":${JSON.stringify(req.revision)},"value":${json}}`);
      scope.postMessage({ id: req.id, ok: true, match: true, bytes: rowBytes }, [rowBytes.buffer]);
    } catch {
      scope.postMessage({ id: req.id, ok: false });
    }
    return;
  }
  const { id, value } = req;
  let bytes: Uint8Array | undefined;
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) {
      bytes = encoder.encode(json);
    }
  } catch {
    bytes = undefined;
  }
  if (bytes) {
    scope.postMessage({ id, bytes }, [bytes.buffer]);
  } else {
    scope.postMessage({ id, bytes: undefined });
  }
};
