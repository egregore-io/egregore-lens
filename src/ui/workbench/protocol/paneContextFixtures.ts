import type { PaneContextBinding, PaneContextRef } from "./paneContextBinding";

/** Minimal durable-binding builder for tests and review fixtures. */
export function buildPaneContext(
  subject: PaneContextRef,
  over: Partial<PaneContextBinding> = {},
): PaneContextBinding {
  return { subject, ...over };
}

/**
 * Fixtures that are STRUCTURALLY durable (they pass the I11 validator,
 * `isPaneContextBinding`) but are semantically forbidden by I12 — durable-looking
 * transient/authority payloads. They exist so review fixtures can assert the
 * human/review gate, NOT the generic validator. Their presence proves I11 != I12:
 * a generic JSON validator cannot tell a legitimate durable id from a smuggled
 * raw pane id, window bound, transcript fragment, or capability list.
 *
 * See docs/contracts/pane-context-persistence-review.md for the reviewer checklist.
 */
export const TRANSIENT_SMELL_FIXTURES: ReadonlyArray<{
  why: string;
  value: PaneContextBinding;
}> = [
  {
    why: "raw surface instance id smuggled as a subject id",
    value: buildPaneContext({ kind: "lens.pane", id: "surface-instance-7f0260a" }),
  },
  {
    why: "window bounds in metadata",
    value: buildPaneContext(
      { kind: "lens.thread", id: "t1" },
      { metadata: { x: 12, y: 40, w: 800, h: 600 } },
    ),
  },
  {
    why: "transcript fragment / message body in metadata",
    value: buildPaneContext(
      { kind: "lens.thread", id: "t1" },
      { metadata: { lastMessage: "hello world…" } },
    ),
  },
  {
    // A3 (authority: capability) — capabilities are owned by registered
    // contracts, never by pane context. JSON-durable, so review must catch it.
    why: "capability list smuggled into context metadata (A3)",
    value: buildPaneContext(
      { kind: "lens.thread", id: "t1" },
      { metadata: { capabilities: ["image", "detach"] } },
    ),
  },
];

/** Clean, contract-legitimate contexts — the positive fixtures. */
export const VALID_PANE_CONTEXTS: readonly PaneContextBinding[] = [
  buildPaneContext({ kind: "lens.thread", id: "t1", label: "#thread" }),
  buildPaneContext(
    { kind: "lens.settings.section", id: "appearance" },
    {
      purpose: "lens.settings",
      scope: { kind: "lens.profile", id: "default" },
    },
  ),
];
