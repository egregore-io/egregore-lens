import { describe, expect, it } from "vitest";
import {
  resolveScaffoldInvocationTarget,
  scaffoldPanelDataForRecords,
} from "./scaffoldPortAdapter";

describe("scaffold port association routing", () => {
  it("routes an invocation to the matching resolved scaffold association", () => {
    expect(
      resolveScaffoldInvocationTarget({
        invocation: { scaffoldType: "shell" },
        resolvedAssociations: [
          {
            type: "scaffold",
            scaffoldKey: "file_manager",
            role: "context",
            direction: "bidirectional",
            sessionId: "session-1",
          },
          {
            type: "scaffold",
            scaffoldKey: "shell",
            role: "projector",
            direction: "state",
            sessionId: "session-shell",
          },
        ],
      }),
    ).toEqual({
      scaffoldKey: "shell",
      sessionId: "session-shell",
    });
  });

  it("uses the preferred scaffold when the invocation type is generic", () => {
    expect(
      resolveScaffoldInvocationTarget({
        invocation: { scaffoldType: "task_list" },
        preferredScaffoldKey: "shell",
        resolvedAssociations: [
          {
            type: "scaffold",
            scaffoldKey: "shell",
            role: "projector",
            direction: "state",
            sessionId: "session-shell",
          },
        ],
      }),
    ).toEqual({
      scaffoldKey: "shell",
      sessionId: "session-shell",
    });
  });

  it("falls back to the active session and requested scaffold type", () => {
    expect(
      resolveScaffoldInvocationTarget({
        fallbackSessionId: "active-session",
        invocation: { scaffoldType: "internal_notes" },
        resolvedAssociations: [],
      }),
    ).toEqual({
      scaffoldKey: "internal_notes",
      sessionId: "active-session",
    });
  });

  it("selects scaffold state records by resolved associations", () => {
    expect(
      scaffoldPanelDataForRecords(
        {
          files: {
            sessionId: "session-1",
            scaffoldKey: "file_manager",
            state: { tree: { name: "root" } },
            status: "ready",
          },
          shell: {
            sessionId: "session-1",
            scaffoldKey: "shell",
            state: { cwd: "/repo" },
            status: "ready",
          },
          other: {
            sessionId: "session-2",
            scaffoldKey: "file_manager",
            state: { tree: null },
            status: "ready",
          },
        },
        {
          resolvedAssociations: [
            {
              type: "scaffold",
              scaffoldKey: "file_manager",
              role: "context",
              direction: "bidirectional",
              sessionId: "session-1",
            },
          ],
          sessionIds: ["session-1"],
        },
      ),
    ).toEqual([
      {
        id: "file_manager",
        type: "file_manager",
        coord: "egregore:session-1:file_manager",
        summary: "ready",
        status: "ready",
        state: { tree: { name: "root" } },
      },
    ]);
  });

  it("includes status in scaffold panel data", () => {
    const result = scaffoldPanelDataForRecords(
      {
        notes: {
          sessionId: "session-1",
          scaffoldKey: "internal_notes",
          state: { notes: [] },
          status: "loading",
        },
      },
      {
        resolvedAssociations: [],
        sessionIds: ["session-1"],
      },
    );
    expect(result[0]?.status).toBe("loading");
  });
});
