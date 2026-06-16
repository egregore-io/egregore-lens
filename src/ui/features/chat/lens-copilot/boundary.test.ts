import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve("src/ui/features/chat/lens-copilot");
const ALLOWED_DOC_SEGMENTS = [
  `${path.sep}upstream${path.sep}`,
  "THIRD_PARTY_NOTICES.md",
  "README.md",
];
const BANNED = [
  "@copilot" + "kit/",
  "useCopilot" + "Kit",
  "use" + "Agent",
  "Copilot" + "KitProvider",
  "Abstract" + "Agent",
  "Run" + "Handler",
  "runtime" + "Url",
  "selfManaged" + "Agents",
  "useRender" + "ToolCall",
  "useRender" + "CustomMessages",
  "useRender" + "ActivityMessage",
  "useCopilot" + "MessagesContext",
  "useCopilot" + "ChatConfiguration",
  "Copilot" + "MessagesContext",
];

function files(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return [full];
  });
}

function isAllowedDoc(file: string): boolean {
  return ALLOWED_DOC_SEGMENTS.some((segment) => file.includes(segment));
}

describe("lens-copilot boundary", () => {
  it("does not ship CopilotKit provider/runtime imports", () => {
    const offenders = files(ROOT)
      .filter((file) => /\.(ts|tsx|css|md)$/.test(file))
      .filter((file) => !isAllowedDoc(file))
      .flatMap((file) => {
        const text = fs.readFileSync(file, "utf8");
        return BANNED
          .filter((pattern) => text.includes(pattern))
          .map((pattern) => `${path.relative(ROOT, file)} contains ${pattern}`);
      });

    expect(offenders).toEqual([]);
  });
});
