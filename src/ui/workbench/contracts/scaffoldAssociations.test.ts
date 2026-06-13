import { describe, expect, it } from "vitest";
import {
  mergeSurfaceAssociations,
  primaryScaffoldAssociation,
  scaffoldAssociationRole,
} from "./scaffoldAssociations";
import type { SurfaceAssociation } from "../protocol/panes";

describe("scaffold associations", () => {
  it("maps scaffold directions to stable association roles", () => {
    expect(scaffoldAssociationRole("state")).toBe("projector");
    expect(scaffoldAssociationRole("control")).toBe("controller");
    expect(scaffoldAssociationRole("bidirectional")).toBe("context");
  });

  it("dedupes associations while preserving multiple scaffold relationships", () => {
    const associations: SurfaceAssociation[] = [
      {
        type: "scaffold",
        scaffoldKey: "file_manager",
        role: "context",
        direction: "bidirectional",
      },
      {
        type: "scaffold",
        scaffoldKey: "file_manager",
        role: "context",
        direction: "bidirectional",
      },
      {
        type: "scaffold",
        scaffoldKey: "shell",
        role: "projector",
        direction: "state",
      },
    ];

    expect(mergeSurfaceAssociations(associations)).toEqual([
      associations[0],
      associations[2],
    ]);
  });

  it("resolves the preferred scaffold association with an active-session fallback", () => {
    expect(
      primaryScaffoldAssociation(
        [
          {
            type: "scaffold",
            scaffoldKey: "file_manager",
            role: "context",
            direction: "bidirectional",
          },
          {
            type: "scaffold",
            scaffoldKey: "shell",
            role: "projector",
            direction: "state",
            sessionId: "session-shell",
          },
        ],
        { fallbackSessionId: "session-active", scaffoldKey: "file_manager" },
      ),
    ).toEqual({
      type: "scaffold",
      scaffoldKey: "file_manager",
      role: "context",
      direction: "bidirectional",
      sessionId: "session-active",
    });
  });
});
