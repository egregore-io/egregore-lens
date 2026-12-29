import { beforeEach, describe, expect, it, vi } from "vitest";

const { logInteractionMock, toastMock } = vi.hoisted(() => ({
  logInteractionMock: vi.fn(),
  toastMock: vi.fn(),
}));

vi.mock("@/stores/toasts", () => ({
  toast: toastMock,
}));

vi.mock("@/lib/interactionLog", () => ({
  logInteraction: logInteractionMock,
}));

import {
  fireUserAction,
  runTrackedUserAction,
  runUserAction,
  surfaceUserActionError,
} from "./userActionErrors";
import { subscribeUserActions } from "./userActionContract";

describe("user action error surfacing", () => {
  beforeEach(() => {
    toastMock.mockReset();
    logInteractionMock.mockReset();
  });

  it("surfaces rejected user actions through toast, trace, and optional local error", async () => {
    const setError = vi.fn();

    const result = await runUserAction(
      async () => {
        throw new Error("bridge unavailable");
      },
      {
        action: "reload-themes",
        area: "palette",
        message: "Could not reload themes.",
        setError,
      },
    );

    expect(result).toBeUndefined();
    expect(setError).toHaveBeenCalledWith("Could not reload themes. bridge unavailable");
    expect(toastMock).toHaveBeenCalledWith({
      kind: "error",
      message: "Could not reload themes. bridge unavailable",
    });
    expect(logInteractionMock).toHaveBeenCalledWith(
      "palette",
      "reload-themes:error",
      expect.objectContaining({ error: "Error: bridge unavailable" }),
    );
  });

  it("can rethrow after surfacing when callers need control flow", async () => {
    const error = new Error("nope");
    await expect(
      runUserAction(async () => {
        throw error;
      }, {
        action: "respond",
        area: "control",
        message: "Could not answer request.",
        rethrow: true,
      }),
    ).rejects.toBe(error);
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it("fireUserAction intentionally returns void at event boundaries", () => {
    fireUserAction(async () => {
      throw new Error("later");
    }, {
      action: "set-model",
      area: "composer",
      message: (error) => `Could not change model. ${String(error)}`,
    });

    expect(toastMock).not.toHaveBeenCalled();
  });

  it("formats non-error values safely", () => {
    const message = surfaceUserActionError("plain failure", {
      action: "sync-file",
      area: "explorer",
      message: "Could not sync file.",
      toast: false,
    });

    expect(message).toBe("Could not sync file. plain failure");
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("folds structured PAYLOAD errors into toast details with a calm message", () => {
    const raw =
      '[lens:duplicate_ticket_blocked] Possible duplicate of T-12; choose create_distinct. PAYLOAD:{"code":"duplicate_ticket_blocked","matches":[{"ref":"T-12"}]}';
    const message = surfaceUserActionError(new Error(raw), {
      action: "plan-comment.action-sync",
      area: "project-wiki",
      message: "Could not save task.",
    });

    expect(message).toBe("Could not save task. A similar task already exists on the board.");
    expect(message).not.toContain("PAYLOAD");
    expect(message).not.toContain("T-12");
    expect(toastMock).toHaveBeenCalledWith({
      kind: "error",
      message: "Could not save task. A similar task already exists on the board.",
      details: raw,
      durationMs: 8000,
    });
  });

  it("does not turn generic background error handling into human action facts", async () => {
    const facts: unknown[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));

    await runUserAction(async () => "done", {
      action: "refresh-cache",
      area: "runtime",
      message: "Could not refresh.",
    });

    expect(facts).toEqual([]);
    unsubscribe();
  });

  it("emits an explicit tracked lifecycle without leaking the error message", async () => {
    const facts: unknown[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));

    await runTrackedUserAction(
      async () => {
        throw new TypeError("private file contents");
      },
      {
        action: "file.edit",
        actionId: "action-1",
        area: "files",
        message: "Could not save.",
        toast: false,
      },
    );

    expect(facts).toMatchObject([
      { action_id: "action-1", phase: "started" },
      {
        action_id: "action-1",
        phase: "failed",
        details: { error_code: "TypeError" },
      },
    ]);
    expect(JSON.stringify(facts)).not.toContain("private file contents");
    unsubscribe();
  });
});
