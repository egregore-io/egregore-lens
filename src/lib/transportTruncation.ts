/**
 * The Electron bridge shortens long strings for UI transport and appends this
 * note (`lens/json_safety.py`, `transport_truncation_marker`). A buffer that
 * carries it is a shortened preview: written back, it would cut the file's
 * tail (T-517).
 */
const TRANSPORT_TRUNCATION_MARKER =
  /\n\.\.\.\[truncated [0-9,]+ chars for Electron UI transport; backend data unchanged\]/g;

/** How many Electron transport truncation notes `text` carries. */
export function countTransportTruncationMarkers(text: string): number {
  return text.match(TRANSPORT_TRUNCATION_MARKER)?.length ?? 0;
}

/**
 * A buffer to save is a shortened copy when it carries a truncation note its
 * baseline did not or, for a baseline no door verified (a preview, a project
 * document), when the baseline carries one at all. Fails closed: such a text
 * is never sent to a writer.
 */
export function isShortenedText(baseline: string, next: string): boolean {
  return countTransportTruncationMarkers(baseline) > 0 || addsTransportTruncation(baseline, next);
}

/** `next` carries a truncation note its baseline did not: a shortened copy. */
export function addsTransportTruncation(baseline: string, next: string): boolean {
  return countTransportTruncationMarkers(next) > countTransportTruncationMarkers(baseline);
}

const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);

async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The edit baseline that reached the renderer is the whole opened file: its
 * UTF-8 bytes (with the BOM the door keeps outside the text) have the size and
 * SHA-256 the door measured on disk. Anything shorter, or different, is not
 * the file and must never become an editable buffer.
 */
export async function editBaselineIsWhole(opened: {
  text: string | null;
  size_bytes: number | null;
  sha256: string | null;
  bom: boolean;
}): Promise<boolean> {
  if (opened.text == null || opened.size_bytes == null || !opened.sha256) return false;
  const body = new TextEncoder().encode(opened.text);
  const bytes = opened.bom ? new Uint8Array(UTF8_BOM.length + body.length) : body;
  if (opened.bom) {
    bytes.set(UTF8_BOM, 0);
    bytes.set(body, UTF8_BOM.length);
  }
  if (bytes.length !== opened.size_bytes) return false;
  let digest: string | null;
  try {
    digest = await sha256Hex(bytes);
  } catch {
    digest = null;
  }
  // Fails closed: a baseline whose digest cannot be computed is not proven whole.
  return digest !== null && digest === opened.sha256.replace(/^sha256:/, "");
}
