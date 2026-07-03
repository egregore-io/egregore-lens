import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "../../../..");

const foldedFiles = [
  "src/ui/features/chat/composer/AuxiliaryChatBar.tsx",
  "src/ui/features/chat/dock/WorkingDockRow.tsx",
  "src/ui/features/chat/rendering/reasoningRenderers.tsx",
];

describe("duration formatter adoption", () => {
  it("keeps elapsed-duration formatting in the shared utility", () => {
    for (const file of foldedFiles) {
      const source = readFileSync(resolve(repoRoot, file), "utf8");

      expect(source, file).not.toMatch(/function formatElapsed\(/);
      expect(source, file).not.toMatch(/function formatReasoningDuration\(/);
      expect(source, file).not.toContain("Math.floor(seconds / 60)");
      expect(source, file).not.toContain("Math.floor(totalSeconds / 60)");
      expect(source, file).not.toContain("`${minutes}m ${seconds}s`");
      expect(source, file).not.toContain("`${m}m ${s}s`");
    }
  });
});
