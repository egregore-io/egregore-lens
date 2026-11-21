import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    command,
    args,
  }));
  return {
    hasBackendBridge: vi.fn(() => true),
    hasElectronBridge: vi.fn(() => false),
    isTauriRuntime: vi.fn(() => false),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";
import {
  clearProjectManager,
  getProjectManager,
  initialiseProjectManager,
  removeProjectRuntimeLink,
  removeScopedProjectRuntimeLink,
  resetProjectManagerToAuto,
  setProjectManager,
  type ProjectManagerCandidate,
  type ProjectManagerExpected,
  type ProjectManagerScopedExpected,
  type ProjectManagerState,
} from "./tauriDomains";

const GW = "http://127.0.0.1:8765";

// Fixture scope: a trusted-host PM-eligibility assertion, never derived here.
const expected: ProjectManagerScopedExpected = {
  designation_revision: 3,
  link_set: ["link-1", "link-2"],
  eligible_kinds: ["example.agent"],
};

const unscoped: ProjectManagerExpected = {
  designation_revision: 3,
  link_set: ["link-1", "link-2"],
};

const candidate: ProjectManagerCandidate = {
  link_row_id: "link-2",
  kind: "example.agent",
  source: GW,
  target_id: "trisha",
  evidence: { observed_at: 1_700_000_000_000, source: GW },
};

const state: ProjectManagerState = {
  project_id: "project-1",
  policy: "explicit",
  revision: 4,
  status: "set",
  link: { link_row_id: "link-2", kind: "example.agent", source: GW, target_id: "trisha" },
  evidence: { observed_at: 1_700_000_000_000, source: GW },
  promoted_from_row_id: null,
  promoted_at: null,
  updated_at: 1_700_000_000_500,
  vacated_from_row_id: null,
  vacated_at: null,
  initialisable: false,
  reset_required: false,
  link_set: ["link-1", "link-2"],
};

describe("project manager runtime domain", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockReset();
    vi.mocked(invokeBackend).mockResolvedValue({ status: "committed", state });
  });

  it("sends each verb to its wire with exact snake_case arguments", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce(state);
    const smuggled = {
      ...candidate,
      provider_id: "lens.example",
      evidence: { ...candidate.evidence, alive: true },
    } as ProjectManagerCandidate;

    await getProjectManager("project-1");
    await initialiseProjectManager("project-1", expected, candidate);
    await initialiseProjectManager("project-1", expected);
    await setProjectManager(
      "project-1",
      { ...expected, extra: 1 } as ProjectManagerScopedExpected,
      smuggled,
    );
    // clear and reset take no scope: a supplied one is not sent.
    await clearProjectManager("project-1", expected);
    await resetProjectManagerToAuto("project-1", unscoped);

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.project_manager_get", { project_id: "project-1" }],
      [
        "projects.project_manager_initialise",
        { project_id: "project-1", expected, candidate },
      ],
      ["projects.project_manager_initialise", { project_id: "project-1", expected }],
      ["projects.project_manager_set", { project_id: "project-1", expected, candidate }],
      ["projects.project_manager_clear", { project_id: "project-1", expected: unscoped }],
      ["projects.project_manager_reset_to_auto", { project_id: "project-1", expected: unscoped }],
    ]);
  });

  it("sends promotion evidence only on the trusted remove, and only when given", async () => {
    vi.mocked(invokeBackend).mockResolvedValue({});
    const owner = { provider_id: "lens.example", integration_id: "agents" };

    await removeProjectRuntimeLink("project-1", "link-1");
    await removeProjectRuntimeLink("project-1", "link-1", {});
    await removeProjectRuntimeLink("project-1", "link-1", {
      promotion: { expected, candidate },
    });
    await removeScopedProjectRuntimeLink("project-1", owner, "link-1");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.remove_project_runtime_link", { project_id: "project-1", link_id: "link-1" }],
      ["projects.remove_project_runtime_link", { project_id: "project-1", link_id: "link-1" }],
      [
        "projects.remove_project_runtime_link",
        { project_id: "project-1", link_id: "link-1", promotion: { expected, candidate } },
      ],
      [
        "projects.remove_scoped_project_runtime_link",
        { project_id: "project-1", owner, link_id: "link-1" },
      ],
    ]);
  });

  it("normalises the stored state, filling absent optional fields", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce(state);
    await expect(getProjectManager("project-1")).resolves.toStrictEqual(state);

    vi.mocked(invokeBackend).mockResolvedValueOnce({
      project_id: "project-1",
      policy: "auto",
      revision: 0,
      status: "unset",
      initialisable: true,
      reset_required: false,
    });
    await expect(getProjectManager("project-1")).resolves.toStrictEqual({
      project_id: "project-1",
      policy: "auto",
      revision: 0,
      status: "unset",
      link: null,
      evidence: null,
      promoted_from_row_id: null,
      promoted_at: null,
      updated_at: null,
      vacated_from_row_id: null,
      vacated_at: null,
      initialisable: true,
      reset_required: false,
      link_set: [],
    });

    // An upgraded auto row with unknown removal history: reset required.
    const legacy = { ...state, policy: "auto", status: "unset", link: null, evidence: null,
      initialisable: false, reset_required: true };
    vi.mocked(invokeBackend).mockResolvedValueOnce(legacy);
    await expect(getProjectManager("project-1")).resolves.toStrictEqual(legacy);

    const vacated = {
      ...state,
      policy: "auto",
      status: "unset",
      link: null,
      evidence: null,
      vacated_from_row_id: "link-0",
      vacated_at: 1_700_000_000_900,
      initialisable: false,
    };
    vi.mocked(invokeBackend).mockResolvedValueOnce(vacated);
    await expect(getProjectManager("project-1")).resolves.toStrictEqual(vacated);
  });

  it("normalises every write result, including the conflict with the current state", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce({
      status: "committed",
      code: null,
      message: "",
      state,
    });
    await expect(setProjectManager("project-1", expected, candidate)).resolves.toStrictEqual({
      status: "committed",
      state,
    });

    vi.mocked(invokeBackend).mockResolvedValueOnce({
      status: "conflict",
      code: "stale_revision",
      message: "the project manager designation is at revision 4, not 3",
      state,
    });
    await expect(clearProjectManager("project-1", expected)).resolves.toStrictEqual({
      status: "conflict",
      code: "stale_revision",
      message: "the project manager designation is at revision 4, not 3",
      state,
    });

    for (const [status, code] of [
      ["conflict", "stale_link_set"],
      ["conflict", "candidate_mismatch"],
      ["unchanged", "already_current"],
      ["unchanged", "not_initialisable"],
      ["unavailable", "no_candidate"],
      ["unavailable", "not_first_link"],
    ] as const) {
      vi.mocked(invokeBackend).mockResolvedValueOnce({ status, code, state });
      await expect(initialiseProjectManager("project-1", expected)).resolves.toStrictEqual({
        status,
        code,
        message: "",
        state,
      });
    }
  });

  it("refuses a result outside the contract instead of guessing", async () => {
    for (const raw of [
      null,
      { status: "maybe", state },
      { status: "conflict", code: "who_knows", state },
      { status: "unavailable", code: "stale_revision", state },
      { status: "committed", state: { ...state, policy: "manual" } },
      { status: "committed", state: { ...state, status: "live" } },
      { status: "committed", state: { ...state, revision: -1 } },
      { status: "committed", state: { ...state, initialisable: "yes" } },
      { status: "committed", state: { ...state, initialisable: undefined } },
      { status: "committed", state: { ...state, reset_required: 1 } },
      { status: "committed", state: { ...state, reset_required: undefined } },
      { status: "committed" },
    ]) {
      vi.mocked(invokeBackend).mockResolvedValueOnce(raw);
      await expect(setProjectManager("project-1", expected, candidate)).rejects.toThrow(
        /project manager/,
      );
    }
  });

  it("routes the projects runtime contract's manager methods to the wires", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce(state);
    const runtime = createTauriPythonRuntime();

    await runtime.projects.getManager("project-1");
    await runtime.projects.initialiseManager("project-1", expected, candidate);
    await runtime.projects.setManager("project-1", expected, candidate);
    await runtime.projects.clearManager("project-1", expected);
    await runtime.projects.resetManagerToAuto("project-1", expected);
    await runtime.projects.removeRuntimeLink("project-1", "link-1", {
      promotion: { expected, candidate },
    });

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.project_manager_get",
      "projects.project_manager_initialise",
      "projects.project_manager_set",
      "projects.project_manager_clear",
      "projects.project_manager_reset_to_auto",
      "projects.remove_project_runtime_link",
    ]);
  });
});
