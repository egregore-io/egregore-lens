import { keymap, type KeyBinding } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { EDITOR_LIMITS } from "./types";

export type KeyPlatform = "mac" | "linux" | "win";

export function detectKeyPlatform(): KeyPlatform {
  if (typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)) {
    return "mac";
  }
  return "linux";
}

// Only CodeMirror's modifier spellings are accepted (Command- and Option- are refused).
const MODIFIER_MAP: Readonly<Record<string, "Alt" | "Ctrl" | "Meta" | "Shift" | "Mod">> =
  Object.freeze({
    a: "Alt",
    alt: "Alt",
    c: "Ctrl",
    ctrl: "Ctrl",
    control: "Ctrl",
    m: "Meta",
    meta: "Meta",
    cmd: "Meta",
    s: "Shift",
    shift: "Shift",
    mod: "Mod",
  });

// Canonical modifier order: Alt, Ctrl, Meta, Shift
const MODIFIER_ORDER = ["Alt", "Ctrl", "Meta", "Shift"] as const;

function normalizeStroke(rawStroke: string, platform: KeyPlatform): string | null {
  if (!rawStroke || rawStroke.trim() !== rawStroke) return null;
  const parts = rawStroke.split("-");
  if (parts.length === 0) return null;
  const keyPart = parts[parts.length - 1];
  if (!keyPart) return null;

  // Single-letter key must be lowercase (Shift is written explicitly as Shift-).
  if (keyPart.length === 1 && keyPart >= "A" && keyPart <= "Z") {
    return null;
  }

  const mods = new Set<"Alt" | "Ctrl" | "Meta" | "Shift">();
  for (let i = 0; i < parts.length - 1; i += 1) {
    const token = parts[i].toLowerCase();
    const mapped = MODIFIER_MAP[token];
    if (!mapped) return null; // Rejects Command-, Option-, or any unknown modifier.
    const resolved = mapped === "Mod" ? (platform === "mac" ? "Meta" : "Ctrl") : mapped;
    mods.add(resolved);
  }

  const ordered = MODIFIER_ORDER.filter((m) => mods.has(m));
  return ordered.length > 0 ? `${ordered.join("-")}-${keyPart}` : keyPart;
}

/** Normalizes a single- or multi-stroke key binding using CodeMirror's modifier rules. */
export function normalizeKeyBinding(
  spec: string,
  platform: KeyPlatform = detectKeyPlatform(),
): string | null {
  if (typeof spec !== "string") return null;
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const strokes = trimmed.split(/\s+/);
  const normalized: string[] = [];
  for (const stroke of strokes) {
    const norm = normalizeStroke(stroke, platform);
    if (!norm) return null;
    normalized.push(norm);
  }
  return normalized.join(" ");
}

// Reserved core chords in BOTH Ctrl and Meta forms on ALL platforms.
const CORE_RESERVED_STROKES = new Set<string>([
  "Ctrl-s",
  "Meta-s",
  "Ctrl-f",
  "Meta-f",
  "Ctrl-z",
  "Meta-z",
  "Ctrl-y",
  "Meta-y",
  "Ctrl-Shift-z",
  "Meta-Shift-z",
  "Ctrl-a",
  "Meta-a",
]);

function isReservedStroke(normalizedStroke: string): boolean {
  if (CORE_RESERVED_STROKES.has(normalizedStroke)) return true;

  // All 12 command palette `k` strokes: Ctrl or Meta (or both), with or without Alt/Shift.
  const parts = normalizedStroke.split("-");
  const key = parts[parts.length - 1];
  if (key.toLowerCase() === "k") {
    const mods = new Set(parts.slice(0, -1));
    if (mods.has("Ctrl") || mods.has("Meta")) {
      return true;
    }
  }
  return false;
}

/** Returns true if any stroke of a normalized key binding is reserved. */
export function isReservedChord(normalizedKey: string): boolean {
  const strokes = normalizedKey.split(" ");
  return strokes.some((stroke) => isReservedStroke(stroke));
}

export type ValidatedKeyBinding = Readonly<{
  key: string;
  command: string;
}>;

export function validateKeyBindings(
  rawKeys: readonly Readonly<{ key: string; command: string }>[] | undefined,
  platform: KeyPlatform = detectKeyPlatform(),
  reportOnce: (key: string, message: string) => void = () => {},
): readonly ValidatedKeyBinding[] {
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) return [];

  const accepted: ValidatedKeyBinding[] = [];
  const acceptedStrokes: string[][] = [];

  for (const entry of rawKeys) {
    if (accepted.length >= EDITOR_LIMITS.keys) {
      reportOnce("keys:limit", `Ignoring key bindings beyond limit (${EDITOR_LIMITS.keys}).`);
      break;
    }
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.key !== "string" ||
      typeof entry.command !== "string" ||
      !EDITOR_LIMITS.markLayerName.test(entry.command)
    ) {
      reportOnce("keys:invalid", "Ignoring malformed key binding entry.");
      continue;
    }
    const normalized = normalizeKeyBinding(entry.key, platform);
    if (!normalized) {
      reportOnce(`keys:syntax:${entry.key}`, `Refused invalid key binding "${entry.key}".`);
      continue;
    }
    if (isReservedChord(normalized)) {
      reportOnce(`keys:reserved:${normalized}`, `Refused reserved key binding "${entry.key}".`);
      continue;
    }

    const strokes = normalized.split(" ");
    const conflicts = acceptedStrokes.some((existing) => {
      const minLen = Math.min(existing.length, strokes.length);
      for (let i = 0; i < minLen; i += 1) {
        if (existing[i] !== strokes[i]) return false;
      }
      return true; // Duplicate or prefix conflict -> first declaration wins.
    });
    if (conflicts) {
      reportOnce(
        `keys:conflict:${normalized}`,
        `Refused duplicate or prefix-conflicting key binding "${entry.key}".`,
      );
      continue;
    }

    acceptedStrokes.push(strokes);
    accepted.push(Object.freeze({ key: normalized, command: entry.command }));
  }

  return Object.freeze(accepted);
}

export function buildDeclaredKeymap(
  bindings: readonly ValidatedKeyBinding[],
  onTrigger: (command: string) => void,
): Extension {
  if (bindings.length === 0) return [];
  const cmBindings: KeyBinding[] = bindings.map((binding) => ({
    key: binding.key,
    run: () => {
      onTrigger(binding.command);
      return true;
    },
  }));
  return keymap.of(cmBindings);
}
