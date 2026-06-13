import { describe, expect, it } from "vitest";
import { createMemoryCompositionBus } from "@/ui/workbench/contracts";
import {
  CODING_FILE_OPEN_EVENT,
  CODING_GIT_REFRESH_EVENT,
  dispatchCodingEvent,
  listenCodingEvent,
  type CodingFileOpenPayload,
} from "./projectCodingEvents";

describe("project coding composition events", () => {
  it("delivers file opens through the scoped composition bus", () => {
    const bus = createMemoryCompositionBus("coding-test");
    const received: CodingFileOpenPayload[] = [];
    const stop = listenCodingEvent<CodingFileOpenPayload>(
      CODING_FILE_OPEN_EVENT,
      (payload) => received.push(payload),
      {
        bus,
        compositionId: "project-coding:p1:s1",
        projectId: "p1",
        resourceId: "repo-1",
        sessionId: "s1",
      },
    );

    dispatchCodingEvent(
      CODING_FILE_OPEN_EVENT,
      {
        path: "/repo/src/app.ts",
        projectId: "p1",
        resourceId: "repo-1",
        sessionId: "s1",
      },
      {
        bus,
        compositionId: "project-coding:p1:s1",
        projectId: "p1",
        resourceId: "repo-1",
        sessionId: "s1",
      },
    );
    stop();

    expect(received).toEqual([
      {
        path: "/repo/src/app.ts",
        projectId: "p1",
        resourceId: "repo-1",
        sessionId: "s1",
      },
    ]);
  });

  it("ignores git refresh events outside the active coding scope", () => {
    const bus = createMemoryCompositionBus("coding-test");
    let refreshCount = 0;
    const stop = listenCodingEvent<{ sessionId?: string }>(
      CODING_GIT_REFRESH_EVENT,
      () => {
        refreshCount += 1;
      },
      {
        bus,
        compositionId: "project-coding:p1:s1",
        projectId: "p1",
        resourceId: "repo-1",
        sessionId: "s1",
      },
    );

    dispatchCodingEvent(
      CODING_GIT_REFRESH_EVENT,
      { projectId: "p1", resourceId: "repo-2", sessionId: "s1" },
      {
        bus,
        compositionId: "project-coding:p1:s1",
        projectId: "p1",
        resourceId: "repo-2",
        sessionId: "s1",
      },
    );
    dispatchCodingEvent(
      CODING_GIT_REFRESH_EVENT,
      { projectId: "p1", resourceId: "repo-1", sessionId: "s2" },
      {
        bus,
        compositionId: "project-coding:p1:s2",
        projectId: "p1",
        resourceId: "repo-1",
        sessionId: "s2",
      },
    );
    dispatchCodingEvent(
      CODING_GIT_REFRESH_EVENT,
      { projectId: "p1", resourceId: "repo-1", sessionId: "s1" },
      {
        bus,
        compositionId: "project-coding:p1:s1",
        projectId: "p1",
        resourceId: "repo-1",
        sessionId: "s1",
      },
    );
    stop();

    expect(refreshCount).toBe(1);
  });
});
