import type { HarnessKind } from "./model";
import { harnessKind } from "./model";

/** Pickable catalog per harness. NO default model exists anywhere: a model is
 * either reported live by the wire, or explicitly selected by the operator —
 * otherwise it is "not reported". */
export type HarnessDescriptor = {
  id: HarnessKind;
  name: string;
  models: readonly string[];
};

export const HARNESS_DESCRIPTORS: readonly HarnessDescriptor[] = [
  {
    id: "claude",
    name: "Claude",
    models: ["claude-opus-4.8", "claude-sonnet-4.8", "claude-haiku-4.5"],
  },
  {
    id: "codex",
    name: "Codex",
    models: ["gpt-5-codex", "gpt-5.1", "o4-mini"],
  },
  {
    id: "opencode",
    name: "opencode",
    models: ["qwen3-coder-480b", "deepseek-v3.2", "kimi-k2"],
  },
  {
    id: "hermes",
    name: "Hermes",
    models: ["hermes-4-70b"],
  },
];

export function harnessDescriptor(
  kind: string | null | undefined,
): HarnessDescriptor | null {
  const resolved = harnessKind(kind);
  return (
    HARNESS_DESCRIPTORS.find((descriptor) => descriptor.id === resolved) ?? null
  );
}

export function modelCatalogForHarness(
  kind: string | null | undefined,
): readonly string[] {
  // Unknown harness → empty catalog. Never invent a ["default"] entry.
  return harnessDescriptor(kind)?.models ?? [];
}

/** Mid-turn steer support (mirror of lens_nexus/harnesses policy). Claude
 * uses pty injection; Codex uses Nexus WebStream → native turn/steer. */
export function supportsSteer(kind: string | null | undefined): boolean {
  const resolved = harnessKind(kind);
  return resolved === "claude" || resolved === "codex";
}
