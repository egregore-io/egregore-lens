import { describe, expect, it } from "vitest";
import {
  mergeSurfaceAssociations,
  primaryScaffoldAssociation,
  scaffoldAssociationForContribution,
  surfaceAssociationsForBinding,
} from "./scaffoldAssociations";
import type { SurfaceAssociation } from "../protocol/panes";

describe("scaffold association adapters", () => {
  it("maps follow-active-session bindings through the fallback session", () => {
    expect(
      surfaceAssociationsForBinding(
        {
          direction: "state",
          mode: "follow-active-session",
          scaffoldKey: "shell",
          surfaceId: "shell-status",
        },
        "session-1",
      ),
    ).toEqual([
      {
        type: "scaffold",
        scaffoldKey: "shell",
        role: "projector",
        direction: "state",
        sessionId: "session-1",
      },
    ]);
  });

  it("keeps pinned-session bindings pinned and rejects unbound pinned inputs", () => {
    expect(
      surfaceAssociationsForBinding(
        {
          direction: "control",
          mode: "pinned-session",
          scaffoldKey: "file_manager",
          sessionId: "session-2",
          surfaceId: "files",
        },
        "fallback",
      ),
    ).toEqual([
      {
        type: "scaffold",
        scaffoldKey: "file_manager",
        role: "controller",
        direction: "control",
        sessionId: "session-2",
      },
    ]);
    expect(
      surfaceAssociationsForBinding(
        {
          direction: "control",
          mode: "pinned-session",
          scaffoldKey: "file_manager",
          surfaceId: "files",
        },
        "fallback",
      ),
    ).toEqual([]);
  });

  it("converts contribution scaffold bindings without turning them into surface identity", () => {
    expect(
      scaffoldAssociationForContribution({
        appspace: "egregore",
        direction: "bidirectional",
        scaffoldKey: "task_list",
      }),
    ).toEqual({
      type: "scaffold",
      scaffoldKey: "task_list",
      role: "context",
      direction: "bidirectional",
      appspace: "egregore",
    });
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
