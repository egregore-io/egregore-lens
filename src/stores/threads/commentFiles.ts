import type { AttachmentRef, AttachmentState, AttachmentStore } from "@/ports/attachments/AttachmentStore";

export type CommentFilesBridge = NonNullable<NonNullable<Window["lensElectron"]>["commentFiles"]>;

const PIECE = 1024 * 1024;
const SMALL = 480;
/** What the worker says about a file it could not take, for the person. */
const REASONS: Readonly<Record<string, string>> = {
  source_missing: "The file is not there any more",
  source_busy: "Another program has the file open",
  source_changed: "The file changed while it was copied",
  too_large: "The file is too large",
  no_space: "There is no space left on this computer",
  interrupted: "It was interrupted",
};

const dataAddress = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

async function smaller(blob: Blob): Promise<Blob> {
  if (typeof createImageBitmap !== "function") return blob;
  const image = await createImageBitmap(blob);
  try {
    const scale = SMALL / Math.max(image.width, image.height);
    if (scale >= 1) return blob;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => canvas.toBlob((small) => resolve(small ?? blob), "image/webp", 0.85));
  } finally {
    image.close();
  }
}

/** The files of comments, which the main process keeps on this computer. */
export function commentFiles(bridge: CommentFilesBridge, sourceOf: (file: File) => string | null): AttachmentStore {
  const states = new Map<string, AttachmentState>();
  const asked = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  /** What was added here: a pasted picture shows at once, and has nowhere else to come from until it is stored. */
  const held = new Map<string, File>();
  const types = new Map<string, string>();

  const put = (id: string, state: AttachmentState) => {
    states.set(id, state.status === "failed" ? { ...state, reason: REASONS[state.reason ?? ""] ?? "It could not be stored" } : state);
    if (state.status === "ready") held.delete(id);
    for (const listener of [...listeners.get(id) ?? []]) listener();
  };
  bridge.onState((id, state) => put(id, state));

  async function store(id: string, file: File) {
    const source = sourceOf(file) ?? undefined;
    try {
      await bridge.call("create", [{ id, name: file.name, type: file.type, size: file.size, ...(source ? { source } : {}) }]);
      for (let at = 0; !source && at < file.size && held.has(id); at += PIECE) {
        const bytes = new Uint8Array(await file.slice(at, at + PIECE).arrayBuffer());
        await bridge.call("write", [id, at, bytes]);
      }
    } catch {
      if (held.has(id)) put(id, { status: "failed", retry: false });
    }
  }

  return {
    limits: bridge.limits,
    add(file) {
      const ref: AttachmentRef = { id: crypto.randomUUID().replaceAll("-", ""), name: file.name, type: file.type, size: file.size };
      asked.add(ref.id);
      held.set(ref.id, file);
      types.set(ref.id, file.type);
      states.set(ref.id, { status: "waiting" });
      void store(ref.id, file);
      return ref;
    },
    state: (id) => states.get(id) ?? null,
    subscribe(id, listener) {
      const all = listeners.get(id) ?? new Set();
      listeners.set(id, all.add(listener));
      if (!asked.has(id)) {
        asked.add(id);
        void bridge.call("state", [id]).then((state) => put(id, (state as AttachmentState | null) ?? { status: "missing" }),
          () => { asked.delete(id); });
      }
      return () => {
        all.delete(listener);
        if (!all.size) listeners.delete(id);
      };
    },
    retry: (id) => void bridge.call("retry", [id]).catch(() => {}),
    remove(id) {
      held.delete(id);
      states.delete(id);
      void bridge.call("remove", [id]).catch(() => {});
    },
    async picture(id, size) {
      const bytes = held.get(id) ?? await bridge.call("read", [id]) as Uint8Array | null;
      if (!bytes) return null;
      const whole = bytes instanceof Blob ? bytes : new Blob([bytes], { type: types.get(id) ?? pictureType(bytes) });
      return dataAddress(size === "small" ? await smaller(whole) : whole);
    },
    locate: async (id) => await bridge.call("locate", [id]) as string | null,
  };
}

/** By what the file begins with. Its name and what a comment says of it are not asked. */
function pictureType(bytes: Uint8Array): string {
  const begins = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (begins(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (begins(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (begins(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (begins(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45) return "image/webp";
  return "application/octet-stream";
}
