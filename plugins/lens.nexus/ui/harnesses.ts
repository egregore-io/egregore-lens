import type { HarnessKind } from "./model";
import { harnessKind } from "./model";

/** Harness identity only. NO model catalogs live here: a model is either
 * reported live by the wire or it is "not reported" — hardcoded pick lists
 * were fabricated data with no runtime backing. */
export type HarnessDescriptor = {
  id: HarnessKind;
  name: string;
};

export const HARNESS_DESCRIPTORS: readonly HarnessDescriptor[] = [
  { id: "claude", name: "Claude" },
  { id: "codex", name: "Codex" },
  { id: "opencode", name: "opencode" },
  { id: "hermes", name: "Hermes" },
];

export function harnessDescriptor(
  kind: string | null | undefined,
): HarnessDescriptor | null {
  const resolved = harnessKind(kind);
  return (
    HARNESS_DESCRIPTORS.find((descriptor) => descriptor.id === resolved) ?? null
  );
}

/** Mid-turn steer support (mirror of lens_nexus/harnesses policy). Claude
 * uses pty injection; Codex uses Nexus WebStream → native turn/steer. */
export function supportsSteer(kind: string | null | undefined): boolean {
  const resolved = harnessKind(kind);
  return resolved === "claude" || resolved === "codex";
}

/** Harnesses known not to report live compaction start/end signals.
 * - opencode: no live compaction start/end lifecycle signal
 * - hermes: emits session:compress source retirement only, not live compaction start/end
 * - pi: no compaction signal */
export const NO_COMPACTION_SIGNAL_HARNESSES: ReadonlySet<string> = new Set([
  "opencode",
  "hermes",
  "pi",
]);
