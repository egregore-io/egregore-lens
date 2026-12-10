// @vitest-environment jsdom
//
// T-969: the renderer's invokeBackend over the actual Electron preload and
// main's actual lens:invoke answer (electron/invokeErrors.cjs). Only the
// Electron seam is stubbed. The backend's typed refusal reaches the renderer
// as BackendNotAdmittedError through invokeEnvelope; the plain invoke path
// rejects every failure envelope without typed evidence; nothing is ever
// fulfilled as if a failure envelope were a result.
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { BackendNotAdmittedError } from "@/lib/backendNotAdmitted";
import { BackendTimeoutError } from "@/lib/backendTimeout";
import { invokeBackend } from "./nativeBackend";

const require = createRequire(import.meta.url);
const Module = require("node:module") as {
  _load: (request: string, ...rest: unknown[]) => unknown;
};
const invokeErrors = require("../../../electron/invokeErrors.cjs") as {
  answerInvoke(
    invoke: (command: string) => Promise<unknown>,
    command: string,
    args: unknown,
    defaultTimeoutMs: number,
  ): Promise<unknown>;
  errorFromBridgeResponse(message: Record<string, unknown>): Error;
};

type Outcome =
  | { ok: true; result: unknown }
  | { ok: false; error: string; code?: string }
  | { lost: true };

type PreloadApi = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  invokeEnvelope<T>(command: string, args?: Record<string, unknown>): Promise<T>;
};

function loadPreload(outcomes: Record<string, Outcome>): PreloadApi {
  let exposed: PreloadApi | null = null;
  const python = async (command: string) => {
    const outcome = outcomes[command]!;
    if ("lost" in outcome) {
      throw Object.assign(new Error(`${command} timed out after 35000ms`), {
        code: "BACKEND_TIMEOUT",
        label: command,
        timeoutMs: 35_000,
      });
    }
    if (outcome.ok) return outcome.result;
    throw invokeErrors.errorFromBridgeResponse({
      type: "response",
      id: 1,
      ok: false,
      error: `${command}: ${outcome.error}`,
      ...(outcome.code ? { code: outcome.code } : {}),
    });
  };
  const electron = {
    contextBridge: { exposeInMainWorld: (_key: string, api: PreloadApi) => { exposed = api; } },
    ipcRenderer: {
      setMaxListeners() {},
      invoke: (_channel: string, command: string, args: unknown) =>
        invokeErrors.answerInvoke(python, command, args, 35_000),
      on() {},
      removeListener() {},
    },
    webUtils: { getPathForFile: () => "" },
  };
  const load = Module._load;
  Module._load = function (this: unknown, request: string, ...rest: unknown[]) {
    if (request === "electron") return electron;
    return load.call(this, request, ...rest);
  };
  try {
    delete require.cache[require.resolve("../../../electron/preload.cjs")];
    require("../../../electron/preload.cjs");
  } finally {
    Module._load = load;
  }
  return exposed!;
}

const OUTCOMES: Record<string, Outcome> = {
  "sessions.list": { ok: true, result: { sessions: [] } },
  "sessions.send_message": { ok: false, error: "a turn is already in flight", code: "not_admitted" },
  "sessions.inject_message": { ok: false, error: "no live session to inject into", code: "not_admitted" },
  // An ordinary failure whose text reads like a refusal.
  "sessions.get_context": { ok: false, error: "lens.not_admitted NOT_ADMITTED not_admitted" },
  "sessions.continue_session": { lost: true },
};

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection, got a fulfilled value");
}

afterEach(() => {
  delete window.lensElectron;
});

describe("invokeBackend over the real preload and main mapper", () => {
  it("the envelope route types the backend's refusal on both send routes; an ordinary failure stays untyped", async () => {
    window.lensElectron = loadPreload(OUTCOMES) as unknown as Window["lensElectron"];
    expect(await invokeBackend("sessions.list", {})).toEqual({ sessions: [] });
    for (const command of ["sessions.send_message", "sessions.inject_message"] as const) {
      const error = await rejection(invokeBackend(command, {}));
      expect(error).toBeInstanceOf(BackendNotAdmittedError);
    }
    const ordinary = await rejection(invokeBackend("sessions.get_context", {}));
    expect(ordinary).toBeInstanceOf(Error);
    expect(ordinary).not.toBeInstanceOf(BackendNotAdmittedError);
    expect(await rejection(invokeBackend("sessions.continue_session", {}))).toBeInstanceOf(
      BackendTimeoutError,
    );
  });

  it("the plain invoke route (no invokeEnvelope) rejects every failure, untyped, and never fulfils one", async () => {
    const { invoke } = loadPreload(OUTCOMES);
    window.lensElectron = { invoke } as unknown as Window["lensElectron"];
    expect(await invokeBackend("sessions.list", {})).toEqual({ sessions: [] });
    for (const command of [
      "sessions.send_message",
      "sessions.inject_message",
      "sessions.get_context",
      "sessions.continue_session",
    ] as const) {
      const error = await rejection(invokeBackend(command, {}));
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(BackendNotAdmittedError);
    }
  });
});
