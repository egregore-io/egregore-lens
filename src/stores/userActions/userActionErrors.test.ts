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
  runUserAction,
  surfaceUserActionError,
} from "./userActionErrors";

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
});
