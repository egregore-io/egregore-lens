import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(readFileSync(new URL("../lens-plugin.json", import.meta.url), "utf8"));

describe("Nexus chat export declaration", () => {
  it("exports only open with an advisory bounded name and a navigation-request acknowledgment", () => {
    expect(manifest.interop?.exports.filter((x:{contractId:string})=>x.contractId==="lens.nexus.chat")).toEqual([{
      contractId: "lens.nexus.chat", majorVersion: 1, title: "Nexus chat",
      operations: [{
        id: "open", title: "Open Nexus", description: expect.any(String),
        effect: "open", handler: "frontend",
        permission: { title: expect.any(String), description: expect.any(String) },
        inputSchema: { type: "object", properties: { suggestedName: { type: "string", maxLength: 128 } }, additionalProperties: false },
        outputSchema: { type: "object", properties: { status: { type: "string", enum: ["requested"] } }, required: ["status"], additionalProperties: false },
      }],
    }]);
  });
  it("persists the chooser's exact selection separately from its optional advisory hint", () => {
    expect(manifest.contributes.surfaces.find((surface: { id: string }) => surface.id === "nexus-context").restorableParams)
      .toEqual(["mode", "target", "me", "agentId", "sessionId", "gatewayUrl", "node", "suggestedName"]);
  });
});
