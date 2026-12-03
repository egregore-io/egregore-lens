import type {
  ReviewFile,
  ReviewSuggestion,
  ReviewVersion,
} from "@/runtime/types/reviews";
import type { PdfEditSnapshot, PdfPageItem } from "./pdfDocumentModel";
import { sha256Hex } from "./pdfSha256";

export interface RenditionDescriptor {
  data_url?: string | null;
  blob_path?: string | null;
  hash?: string | null;
}

export type VerifiedDiskVersionResult =
  | { ok: true; version: ReviewVersion }
  | { ok: false; reason: string };

export type VerifiedSuggestionTargetResult =
  | { ok: true; targetPage?: PdfPageItem }
  | { ok: false; reason: string };

export function decodeRenditionDataUrl(dataUrl: string): Uint8Array | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  try {
    const bin = atob(dataUrl.slice(comma + 1));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Central exact-rendition proof shared by Ask, Send, Accept, Restore, and History:
 * returns the latest non-return recorded ReviewVersion whose `source_hash` matches
 * the admitted disk SHA-256.
 */
export function resolveVerifiedDiskVersion(
  reviewFile: ReviewFile | null | undefined,
  diskSha256: string | null,
): VerifiedDiskVersionResult {
  const normalizedSha = diskSha256 ? diskSha256.trim().toLowerCase() : null;
  const visible = (reviewFile?.versions ?? []).filter((v) => v.kind !== "return");
  if (!normalizedSha) {
    return {
      ok: false,
      reason: "Current PDF disk baseline SHA-256 is not available yet.",
    };
  }
  const matched = [...visible]
    .reverse()
    .find((v) => v.source_hash?.trim().toLowerCase() === normalizedSha);
  if (!matched) {
    return {
      ok: false,
      reason:
        "Saved PDF to disk, but version history could not be updated for the current rendition.",
    };
  }
  return { ok: true, version: matched };
}

/**
 * Central suggestion target proof shared by Accept, Accept All, and overlay staleness:
 * binds suggestion `base_hash` to the admitted disk SHA-256 and resolves stable
 * original source-page identity without falling back to page 1.
 */
export function verifySuggestionAgainstDiskRendition(
  suggestion: ReviewSuggestion,
  snapshot: PdfEditSnapshot,
  diskSha256: string | null,
): VerifiedSuggestionTargetResult {
  if (
    diskSha256 &&
    suggestion.base_hash &&
    suggestion.base_hash.trim().toLowerCase() !== diskSha256.trim().toLowerCase()
  ) {
    return {
      ok: false,
      reason: "This suggestion is stale (document version is out of date).",
    };
  }
  if (suggestion.kind === "pdf_patch") {
    return { ok: true };
  }
  const targetPage = snapshot.pages.find(
    (p) => p.origin === "source" && p.sourceIndex === suggestion.page - 1,
  );
  if (!targetPage) {
    return {
      ok: false,
      reason: "This suggestion is stale (target page no longer exists).",
    };
  }
  return { ok: true, targetPage };
}

/**
 * Shared verified rendition byte reader used by both History Restore and `pdf_patch` Accept.
 * Prefers inline `data_url` when unclipped and SHA-verified, falling back to chunked
 * `readBinaryFile(blob_path)` with SHA-256 verification whenever inline bytes are omitted or clipped.
 */
export async function loadVerifiedRenditionBytes(
  rendition: RenditionDescriptor,
  label: string,
  readBinaryFile?: ((path: string) => Promise<Uint8Array>) | null,
): Promise<{ bytes: Uint8Array; sha256: string } | { error: string }> {
  const expectedHash = rendition.hash ? rendition.hash.trim().toLowerCase() : null;
  const rawUrl = rendition.data_url ?? "";
  const inlineLooksClipped = rawUrl.includes("...[truncated");
  if (rawUrl && !inlineLooksClipped) {
    const inlineBytes = decodeRenditionDataUrl(rawUrl);
    if (inlineBytes) {
      const inlineSha = await sha256Hex(inlineBytes);
      if (!expectedHash || inlineSha === expectedHash) {
        return { bytes: inlineBytes, sha256: inlineSha };
      }
    }
  }
  if (rendition.blob_path) {
    if (!readBinaryFile) {
      return {
        error: `${label} requires chunked workspace binary read, which is unavailable.`,
      };
    }
    const chunkedBytes = await readBinaryFile(rendition.blob_path);
    if (!chunkedBytes || chunkedBytes.byteLength === 0) {
      return { error: `Could not read PDF bytes for ${label}.` };
    }
    const chunkedSha = await sha256Hex(chunkedBytes);
    if (expectedHash && chunkedSha !== expectedHash) {
      return { error: `Stored rendition for ${label} failed its integrity check.` };
    }
    return { bytes: chunkedBytes, sha256: chunkedSha };
  }
  if (rawUrl && expectedHash) {
    return { error: `Stored rendition for ${label} failed its integrity check.` };
  }
  return { error: `Could not decode PDF bytes for ${label}.` };
}
