import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isPanePickerEligible,
  panePickerOpenInput,
  type PanePickerContribution,
} from "@/ui/workbench/protocol/panePickerContribution";

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL("../lens-plugin.json", import.meta.url)), "utf8"),
) as { contributes: { panePicker?: Array<Record<string, unknown>> } };

describe("nexus manifest New-Pane chooser entry", () => {
  const entry = manifest.contributes.panePicker?.find((p) => p.id === "nexus-context");

  it("declares a plain Nexus chooser entry, not a contextual provenance affordance", () => {
    expect(entry).toBeDefined();
    expect(entry!.surfaceId).toBe("nexus-context");
    expect(entry!.title).toBe("Nexus");
    expect(entry!.description).toBe("Choose a thread or agent");
    expect(entry!.requiresContext).toBeUndefined();
    expect(entry!.paneContext).toBeUndefined();
  });

  it("is always eligible and opens the chooser without fabricating chat identity", () => {
    const contribution = {
      id: "plugin:lens.nexus:nexus-context",
      owner: "plugin:lens.nexus",
      title: "Nexus",
      open: {
        surfaceId: "nexus-context",
        defaultRegion: "right",
      },
    } as unknown as PanePickerContribution;

    expect(isPanePickerEligible(contribution, { sourcePaneId: "picker" })).toBe(true);
    const input = panePickerOpenInput(contribution);
    expect(input).toEqual(
      expect.objectContaining({
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-context",
      }),
    );
    expect(input).not.toHaveProperty("chatBinding");
    expect(input).not.toHaveProperty("paneContextBinding");
  });
});
