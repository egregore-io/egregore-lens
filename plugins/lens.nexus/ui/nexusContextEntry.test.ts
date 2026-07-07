import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isPanePickerEligible,
  type PanePickerContribution,
} from "@/ui/workbench/protocol/panePickerContribution";
import type { PaneContextSnapshot } from "@/ui/workbench/protocol/paneContextBinding";

// The real Nexus manifest — the contextual New-Pane entry must be declared here
// with requiresContext + paneContext:{source:active}, targeting nexus-context.
const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL("../lens-plugin.json", import.meta.url)), "utf8"),
) as { contributes: { panePicker?: Array<Record<string, unknown>> } };

describe("nexus manifest contextual New-Pane entry (Task 5)", () => {
  const entry = manifest.contributes.panePicker?.find((p) => p.id === "nexus-context");

  it("declares a contextual picker entry targeting the read-only nexus-context surface", () => {
    expect(entry).toBeDefined();
    expect(entry!.surfaceId).toBe("nexus-context");
    expect(entry!.paneContext).toEqual({ source: "active" });
    expect(entry!.requiresContext).toEqual({
      subjectKinds: [
        "lens.plugins.nexus.thread",
        "lens.plugins.nexus.dm",
        "lens.plugins.nexus.agent",
      ],
    });
  });

  it("is eligible only when the active snapshot carries a nexus context", () => {
    // Model the registered core contribution shape (owner + requiresContext).
    const contribution = {
      id: "plugin:lens.nexus:nexus-context",
      owner: "plugin:lens.nexus",
      title: "Nexus (from here)",
      requiresContext: entry!.requiresContext,
      open: { surfaceId: "nexus-context", paneContext: entry!.paneContext },
    } as unknown as PanePickerContribution;

    const withThread: PaneContextSnapshot = {
      sourcePaneId: "p1",
      paneContextBinding: { subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens" } },
    };
    const none: PaneContextSnapshot = { sourcePaneId: "p2" };
    const unrelated: PaneContextSnapshot = {
      sourcePaneId: "p3",
      paneContextBinding: { subject: { kind: "lens.file", id: "f1" } },
    };

    expect(isPanePickerEligible(contribution, withThread)).toBe(true);
    expect(isPanePickerEligible(contribution, none)).toBe(false);
    expect(isPanePickerEligible(contribution, unrelated)).toBe(false);
  });
});
