import type { HarnessKind } from "./model";
import { harnessKind } from "./model";

export type HarnessDescriptor = {
  id: HarnessKind;
  name: string;
  model: string;
  models: readonly string[];
};

export const HARNESS_DESCRIPTORS: readonly HarnessDescriptor[] = [
  {
    id: "claude",
    name: "Claude",
    model: "claude-opus-4.8",
    models: ["claude-opus-4.8", "claude-sonnet-4.8", "claude-haiku-4.5"],
  },
  {
    id: "codex",
    name: "Codex",
    model: "gpt-5-codex",
    models: ["gpt-5-codex", "gpt-5.1", "o4-mini"],
  },
  {
    id: "opencode",
    name: "opencode",
    model: "qwen3-coder-480b",
    models: ["qwen3-coder-480b", "deepseek-v3.2", "kimi-k2"],
  },
  {
    id: "hermes",
    name: "Hermes",
    model: "hermes-4-70b",
    models: ["hermes-4-70b"],
  },
];

export const COMPOSER_MODEL_DEFAULT = "gpt-5-codex";

export function harnessDescriptor(
  kind: string | null | undefined,
): HarnessDescriptor | null {
  const resolved = harnessKind(kind);
  return (
    HARNESS_DESCRIPTORS.find((descriptor) => descriptor.id === resolved) ?? null
  );
}

export function defaultModelForHarness(
  kind: string | null | undefined,
): string {
  return harnessDescriptor(kind)?.model ?? COMPOSER_MODEL_DEFAULT;
}

export function modelCatalogForHarness(
  kind: string | null | undefined,
): readonly string[] {
  return harnessDescriptor(kind)?.models ?? ["default"];
}

/** Mid-turn steer support (mirror of lens_nexus/harnesses policy): claude's
 * TUI treats mid-turn pty input as steering context; others have no lane
 * yet, so the composer must not offer the control. */
export function steersViaPty(kind: string | null | undefined): boolean {
  return harnessKind(kind) === "claude";
}
