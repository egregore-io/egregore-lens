import { describe, expect, it } from "vitest";
import {
  resolveChatPaneSessionId,
  resolveClosedRightRailTarget,
  resolveSessionInspectTarget,
} from "./sessionBriefRailTarget";

describe("resolveChatPaneSessionId", () => {
  it("uses the direct pane session id first", () => {
    expect(
      resolveChatPaneSessionId({
        params: { sessionId: "params-session" },
        sessionId: "pane-session",
      }),
    ).toBe("pane-session");
  });

  it("uses params session id when restored surfaces have not copied it onto the pane", () => {
    expect(
      resolveChatPaneSessionId({
        params: { sessionId: "params-session" },
        sessionId: null,
      }),
    ).toBe("params-session");
  });

  it("uses session associations as the final restored-surface identity source", () => {
    expect(
      resolveChatPaneSessionId({
        associations: [
          { type: "project", projectId: "project-1", role: "home" },
          { type: "session", sessionId: "associated-session", role: "primary" },
        ],
        params: {},
        sessionId: null,
      }),
    ).toBe("associated-session");
  });
});

describe("resolveClosedRightRailTarget", () => {
  it("opens the egregore session brief for an existing chat session", () => {
    expect(
      resolveClosedRightRailTarget({
        mainPaneKind: "chat",
        mainPanePresentation: null,
        mainPaneSessionId: "session-1",
        activeSessionId: null,
      }),
    ).toBe("egregore-session-brief");
  });

  it("opens the egregore session brief for store-backed main chat sessions", () => {
    expect(
      resolveClosedRightRailTarget({
        mainPaneKind: "chat",
        mainPanePresentation: null,
        mainPaneSessionId: null,
        activeSessionId: "session-1",
      }),
    ).toBe("egregore-session-brief");
  });

  it("opens the new-pane picker for a draft chat with no session identity", () => {
    expect(
      resolveClosedRightRailTarget({
        mainPaneKind: "chat",
        mainPanePresentation: null,
        mainPaneSessionId: null,
        activeSessionId: null,
      }),
    ).toBe("new-pane");
  });

  it("keeps the default rail behavior for non-chat surfaces", () => {
    expect(
      resolveClosedRightRailTarget({
        mainPaneKind: "extension",
        mainPanePresentation: null,
        mainPaneSessionId: null,
        activeSessionId: "session-1",
      }),
    ).toBe("default");
  });
});

describe("resolveSessionInspectTarget", () => {
  it("keeps the session brief clickable for chat surfaces with params-backed session identity", () => {
    expect(
      resolveSessionInspectTarget({
        activeSessionId: null,
        mainPaneKind: "chat",
        mainPanePresentation: null,
        mainPaneSessionId: "session-from-params",
      }),
    ).toBe("egregore-session-brief");
  });

  it("disables the session brief affordance only for draft chat", () => {
    expect(
      resolveSessionInspectTarget({
        activeSessionId: null,
        mainPaneKind: "chat",
        mainPanePresentation: null,
        mainPaneSessionId: null,
      }),
    ).toBe("new-chat");
  });

  it("keeps extension-owned chat-presentation briefs clickable", () => {
    expect(
      resolveSessionInspectTarget({
        activeSessionId: null,
        mainPaneKind: "extension",
        mainPanePresentation: "chat",
        mainPaneSessionId: null,
      }),
    ).toBe("extension-session-brief");
  });
});
