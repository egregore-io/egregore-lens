import { reportRendererFailure } from "./rendererLog";

function normalizeBase64(input: string, urlSafe: boolean): string {
  let cleaned = input.replace(/\s+/g, "");
  if (urlSafe) {
    cleaned = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  }
  const rem = cleaned.length % 4;
  if (rem === 2 || rem === 3) {
    cleaned += "=".repeat(4 - rem);
  }
  return cleaned;
}

/**
 * Decode standard (or URL-safe) base64 into bytes without throwing an uncaught
 * Window.atob DOMException on whitespace, missing padding, or malformed data
 * (T-1878). Returns null on invalid input after recording a structured failure.
 */
export function tryDecodeBase64Bytes(
  input: string,
  context: string,
  options?: { urlSafe?: boolean },
): Uint8Array | null {
  const urlSafe = Boolean(options?.urlSafe);
  if (typeof input !== "string") {
    reportRendererFailure("base64.decode_failed", "lens.base64", `Expected base64 string (${context})`, {
      details: {
        context,
        urlSafe,
        inputType: typeof input,
      },
    });
    return null;
  }
  const normalized = normalizeBase64(input, urlSafe);
  if (normalized.length % 4 === 1) {
    reportRendererFailure("base64.decode_failed", "lens.base64", `Invalid base64 length (${context})`, {
      details: {
        context,
        urlSafe,
        inputLength: input.length,
      },
    });
    return null;
  }
  try {
    const raw = atob(normalized);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = raw.charCodeAt(i);
    }
    return out;
  } catch (error) {
    reportRendererFailure("base64.decode_failed", "lens.base64", `Failed to decode base64 (${context})`, {
      error,
      details: {
        context,
        urlSafe,
        inputLength: input.length,
      },
    });
    return null;
  }
}

export function decodeBase64BytesOrThrow(
  input: string,
  context: string,
  options?: { urlSafe?: boolean },
): Uint8Array {
  const bytes = tryDecodeBase64Bytes(input, context, options);
  if (bytes === null) {
    throw new Error(`Invalid base64 payload (${context}).`);
  }
  return bytes;
}
