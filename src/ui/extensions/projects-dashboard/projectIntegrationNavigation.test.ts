import { describe, expect, it } from "vitest";
import {
  PROJECT_INTEGRATION_TITLE_MAX,
  projectIntegrationTitle,
  projectIntegrationViewRef,
} from "./projectIntegrationNavigation";

const target = { extensionId: "lens.nexus", surfaceId: "nexus-conversation", params: { mode: "session" } };

describe("project integration open navigation", () => {
  it("passes a provider title through as plain, bounded text", () => {
    expect(projectIntegrationViewRef({ ...target, title: "trisha" })).toEqual({
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "session" },
      title: "trisha",
    });
    expect(projectIntegrationTitle(" tri\u0007sha\n\tagent ")).toBe("tri sha agent");
    const long = projectIntegrationTitle("x".repeat(500))!;
    expect(Array.from(long)).toHaveLength(PROJECT_INTEGRATION_TITLE_MAX);
    expect(Array.from(projectIntegrationTitle("\u{1F600}".repeat(200))!)).toHaveLength(
      PROJECT_INTEGRATION_TITLE_MAX,
    );
  });

  it.each([undefined, "", "   ", "\u0000\u001f", 42 as unknown as string])(
    "keeps the existing behaviour (no title) for %j",
    (title) => {
      const ref = projectIntegrationViewRef({ ...target, ...(title === undefined ? {} : { title }) });
      expect(ref).not.toHaveProperty("title");
      expect(ref).toEqual({
        kind: "extension-surface",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        params: { mode: "session" },
      });
    },
  );
});
