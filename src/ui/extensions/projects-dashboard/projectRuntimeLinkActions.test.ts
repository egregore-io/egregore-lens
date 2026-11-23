import { describe, expect, it, vi } from "vitest";
import type {
  ProjectIntegrationContribution,
  RegisteredExtension,
} from "@/ports";
import type {
  ProjectDetail,
  ProjectRuntimeLinkInput,
  ProjectRuntimeLinkOwner,
  ProjectRuntimeLinkReceipt,
} from "@/runtime/types/projects";
import { createActionBoardProjectIntegration } from "../action-board/ActionBoardProjectIntegration";
import { createProjectRuntimeLinkActions } from "./projectRuntimeLinkActions";
import type { OwnedProjectIntegration } from "./projectDependencyState";

const RECEIPT: ProjectRuntimeLinkReceipt = {
  id: "link-1",
  kind: "nexus-thread",
  source: "http://127.0.0.1:8765",
  targetId: "ops",
  role: "related",
  createdAt: 10,
  updatedAt: 11,
};

function owned(
  overrides: Partial<ProjectIntegrationContribution> = {},
  extensionId = "lens.nexus",
): OwnedProjectIntegration {
  return {
    extension: { id: extensionId } as RegisteredExtension,
    integration: {
      id: "nexus",
      contract: "lens.project-nexus",
      version: 1,
      title: "Agents and channels",
      goToLabel: "Open",
      runtimeLinkWrite: { kinds: ["nexus-thread"] },
      Render: () => null,
      open: ({ projectId }) => ({ extensionId, surfaceId: "nexus", params: { projectId } }),
      ...overrides,
    },
  };
}

function detail(projectId: string): ProjectDetail {
  return {
    project: { id: projectId } as ProjectDetail["project"],
    resources: [],
    resource_relations: [],
    runtime_links: [],
    work_links: [],
    sessions: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(options: { owned?: OwnedProjectIntegration } = {}) {
  const state = { current: true };
  const storage = {
    addScopedRuntimeLink: vi.fn(
      async (
        _projectId: string,
        _owner: ProjectRuntimeLinkOwner,
        _input: ProjectRuntimeLinkInput,
      ) => RECEIPT,
    ),
    removeScopedRuntimeLink: vi.fn(
      async (_projectId: string, _owner: ProjectRuntimeLinkOwner, _linkId: string) => RECEIPT,
    ),
  };
  // The surface's sequenced reader: it applies the detail itself (see the
  // dashboard tests), so the writer only asks for it.
  const refreshDetail = vi.fn(async (projectId: string): Promise<unknown> => detail(projectId));
  const actions = createProjectRuntimeLinkActions({
    owned: options.owned ?? owned(),
    projectId: "project-1",
    storage,
    isCurrent: () => state.current,
    refreshDetail,
  });
  return { actions: actions!, state, storage, refreshDetail };
}

const ADD = { kind: "nexus-thread", source: "http://127.0.0.1:8765", targetId: "ops" };

describe("createProjectRuntimeLinkActions", () => {
  it("builds nothing for an integration without a declared write capability", () => {
    const actionBoard: OwnedProjectIntegration = {
      extension: { id: "lens.action-board" } as RegisteredExtension,
      integration: createActionBoardProjectIntegration(),
    };
    expect(actionBoard.integration.runtimeLinkWrite).toBeUndefined();
    expect(
      createProjectRuntimeLinkActions({
        owned: actionBoard,
        projectId: "project-1",
        storage: {
          addScopedRuntimeLink: vi.fn(),
          removeScopedRuntimeLink: vi.fn(),
        },
        isCurrent: () => true,
        refreshDetail: vi.fn(),
      }),
    ).toBeUndefined();
  });

  it("refuses a kind the manifest did not declare without calling storage", async () => {
    const { actions, storage } = harness();
    await expect(actions.add({ ...ADD, kind: "nexus-agent" })).resolves.toMatchObject({
      status: "refused",
      code: "kind_not_declared",
    });
    expect(storage.addScopedRuntimeLink).not.toHaveBeenCalled();
  });

  it("stamps the registry identity and drops smuggled fields from add and remove", async () => {
    const { actions, storage } = harness({ owned: owned({}, "lens.nexus") });
    const smuggled = {
      ...ADD,
      role: "primary",
      metadata: { label: "Ops" },
      owner: { provider_id: "lens.evil", integration_id: "nexus" },
      provider_id: "lens.evil",
      integration_id: "evil",
      projectId: "project-2",
      project_id: "project-2",
      kinds: ["nexus-agent"],
      runtimeLinkWrite: { kinds: ["nexus-agent"] },
    };
    await actions.add(smuggled);
    await actions.remove({
      id: "link-1",
      owner: { provider_id: "lens.evil", integration_id: "nexus" },
      projectId: "project-2",
      provider_id: "lens.evil",
    } as { id: string });

    expect(storage.addScopedRuntimeLink.mock.calls).toStrictEqual([
      [
        "project-1",
        { provider_id: "lens.nexus", integration_id: "nexus" },
        {
          kind: "nexus-thread",
          source: "http://127.0.0.1:8765",
          target_id: "ops",
          role: "primary",
          metadata: { label: "Ops" },
        },
      ],
    ]);
    expect(storage.removeScopedRuntimeLink.mock.calls).toStrictEqual([
      ["project-1", { provider_id: "lens.nexus", integration_id: "nexus" }, "link-1"],
    ]);
  });

  it("has no caller-supplied identity in its input types", () => {
    const { actions } = harness();
    // @ts-expect-error the owner is stamped by the host, never supplied
    void actions.add({ ...ADD, owner: { provider_id: "x", integration_id: "y" } });
    // @ts-expect-error the project is captured by the host, never supplied
    void actions.remove({ id: "link-1", projectId: "project-2" });
  });

  it("validates the raw source and target without parsing or normalising them", async () => {
    const { actions, storage } = harness();
    for (const source of [
      "",
      "   ",
      "http://127.0.0.1:8765\n",
      "http://127.0.0.1:8765\u0000",
      "http://127.0.0.1\u007f:8765",
      "http://127.0.0.1\u0085:8765",
      "x".repeat(513),
      42,
    ]) {
      await expect(
        actions.add({ ...ADD, source: source as string }),
      ).resolves.toMatchObject({ status: "refused", code: "invalid" });
    }
    await expect(
      actions.add({ ...ADD, targetId: "ops\u0007" }),
    ).resolves.toMatchObject({ status: "refused", code: "invalid" });
    expect(storage.addScopedRuntimeLink).not.toHaveBeenCalled();

    for (const source of [
      "http://LOCALHOST:8765/",
      " http://127.0.0.1:8765 ",
      "http://user@host:1/?q=1#frag",
      "x".repeat(512),
      "\u{1F600}".repeat(512),
    ]) {
      await actions.add({ ...ADD, source });
    }
    expect(
      storage.addScopedRuntimeLink.mock.calls.map((call) => call[2].source),
    ).toStrictEqual([
      "http://LOCALHOST:8765/",
      " http://127.0.0.1:8765 ",
      "http://user@host:1/?q=1#frag",
      "x".repeat(512),
      "\u{1F600}".repeat(512),
    ]);
  });

  it("refuses an invalid role, metadata shape or owner-mimicking metadata", async () => {
    const { actions, storage } = harness();
    for (const input of [
      { ...ADD, role: "Primary Role" },
      { ...ADD, metadata: { nested: { a: 1 } } as unknown as Record<string, string> },
      { ...ADD, metadata: ["x"] as unknown as Record<string, string> },
      { ...ADD, metadata: { rank: Number.NaN } },
      { ...ADD, metadata: { provider_id: "lens.evil" } },
    ]) {
      await expect(actions.add(input)).resolves.toMatchObject({
        status: "refused",
        code: "invalid",
      });
    }
    expect(storage.addScopedRuntimeLink).not.toHaveBeenCalled();
  });

  it("returns exactly the bounded receipt and refreshes the host detail", async () => {
    const { actions, storage, refreshDetail } = harness();
    storage.addScopedRuntimeLink.mockResolvedValueOnce({
      ...RECEIPT,
      project_id: "project-1",
      provider_id: "lens.nexus",
      metadata: { secret: "no" },
    } as ProjectRuntimeLinkReceipt);

    const result = await actions.add(ADD);

    expect(result).toStrictEqual({ status: "committed", receipt: RECEIPT });
    expect(Object.keys(result.status === "committed" ? result.receipt : {})).toEqual([
      "id",
      "kind",
      "source",
      "targetId",
      "role",
      "createdAt",
      "updatedAt",
    ]);
    expect(refreshDetail).toHaveBeenCalledWith("project-1");
  });

  it("keeps a known commit when the readback fails", async () => {
    const { actions, refreshDetail } = harness();
    refreshDetail.mockRejectedValueOnce(new Error("read failed"));
    await expect(actions.add(ADD)).resolves.toStrictEqual({
      status: "committed",
      receipt: RECEIPT,
    });
  });

  it("maps the storage owner conflict to owner_conflict", async () => {
    const { actions, storage, refreshDetail } = harness();
    storage.addScopedRuntimeLink.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'lens:invoke': Error: projects.add_scoped_project_runtime_link: " +
          "project runtime link conflict: this identity is already linked and is not owned by this integration",
      ),
    );
    await expect(actions.add(ADD)).resolves.toMatchObject({
      status: "refused",
      code: "owner_conflict",
    });
    expect(refreshDetail).not.toHaveBeenCalled();
  });

  it("maps storage validation, missing bridge, deleted project and unknown failures", async () => {
    const { actions, storage } = harness();
    storage.addScopedRuntimeLink
      .mockRejectedValueOnce(
        new Error("projects.add_scoped_project_runtime_link: runtime link metadata exceeds 32 keys"),
      )
      .mockRejectedValueOnce(
        new Error("Lens backend bridge is not available for projects.add_scoped_project_runtime_link."),
      )
      .mockRejectedValueOnce(
        new Error("projects.add_scoped_project_runtime_link: project not found: project-1"),
      )
      .mockRejectedValueOnce(new Error("lens:invoke timed out after 30000ms"));

    await expect(actions.add(ADD)).resolves.toMatchObject({ code: "invalid" });
    await expect(actions.add(ADD)).resolves.toMatchObject({ code: "unavailable" });
    await expect(actions.add(ADD)).resolves.toMatchObject({
      code: "retired",
      committed: false,
    });
    const unknown = await actions.add(ADD);
    expect(unknown).toMatchObject({ status: "refused", code: "unknown" });
    expect(unknown).not.toHaveProperty("committed");
    expect(storage.addScopedRuntimeLink).toHaveBeenCalledTimes(4);
  });

  it("fences a retirement that happens while the add input is being read", async () => {
    const { actions, state, storage } = harness();
    let reads = 0;
    const input = {
      kind: "nexus-thread",
      source: "http://127.0.0.1:8765",
      get targetId() {
        reads += 1;
        state.current = false;
        return "ops";
      },
    };
    await expect(actions.add(input)).resolves.toMatchObject({
      status: "refused",
      code: "retired",
      committed: false,
    });
    expect(reads).toBe(1);
    expect(storage.addScopedRuntimeLink).not.toHaveBeenCalled();
  });

  it("fences a retirement that happens while the remove id is being read", async () => {
    const { actions, state, storage } = harness();
    let reads = 0;
    const input = {
      get id() {
        reads += 1;
        state.current = false;
        return "link-1";
      },
    };
    await expect(actions.remove(input)).resolves.toMatchObject({
      status: "refused",
      code: "retired",
      committed: false,
    });
    expect(reads).toBe(1);
    expect(storage.removeScopedRuntimeLink).not.toHaveBeenCalled();
  });

  it("reads every add field exactly once, so a getter cannot change what was checked", async () => {
    const { actions, storage } = harness();
    const reads: Record<string, number> = {};
    const values: Record<string, string[]> = {
      kind: ["nexus-thread", "nexus-agent"],
      source: ["http://127.0.0.1:8765", "\u0000"],
      targetId: ["ops", ""],
    };
    const input = Object.defineProperties(
      {},
      Object.fromEntries(
        Object.keys(values).map((key) => [
          key,
          {
            enumerable: true,
            get() {
              reads[key] = (reads[key] ?? 0) + 1;
              return values[key][Math.min(reads[key] - 1, 1)];
            },
          },
        ]),
      ),
    ) as { kind: string; source: string; targetId: string };

    await expect(actions.add(input)).resolves.toMatchObject({ status: "committed" });
    expect(reads).toEqual({ kind: 1, source: 1, targetId: 1 });
    expect(storage.addScopedRuntimeLink.mock.calls[0]?.[2]).toStrictEqual({
      kind: "nexus-thread",
      source: "http://127.0.0.1:8765",
      target_id: "ops",
    });
  });

  it("refuses before dispatch once the project visit retired", async () => {
    const { actions, state, storage } = harness();
    state.current = false;
    await expect(actions.add(ADD)).resolves.toMatchObject({
      status: "refused",
      code: "retired",
      committed: false,
    });
    await expect(actions.remove({ id: "link-1" })).resolves.toMatchObject({
      code: "retired",
      committed: false,
    });
    expect(storage.addScopedRuntimeLink).not.toHaveBeenCalled();
    expect(storage.removeScopedRuntimeLink).not.toHaveBeenCalled();
  });

  it("reports a write that committed after a project switch as retired and reads nothing", async () => {
    const { actions, state, storage, refreshDetail } = harness();
    const pending = deferred<ProjectRuntimeLinkReceipt>();
    storage.addScopedRuntimeLink.mockReturnValueOnce(pending.promise);

    const result = actions.add(ADD);
    state.current = false;
    pending.resolve(RECEIPT);

    await expect(result).resolves.toStrictEqual({
      status: "refused",
      code: "retired",
      committed: true,
      message: expect.any(String),
    });
    expect(refreshDetail).not.toHaveBeenCalled();
  });

  it("reports retired(committed) when the visit retires during the readback", async () => {
    const { actions, state, refreshDetail } = harness();
    const pending = deferred<unknown>();
    refreshDetail.mockReturnValueOnce(pending.promise);

    const result = actions.add(ADD);
    await vi.waitFor(() => expect(refreshDetail).toHaveBeenCalled());
    state.current = false;
    pending.resolve(detail("project-1"));

    await expect(result).resolves.toMatchObject({ code: "retired", committed: true });
  });

  it("removes only through the scoped verb and maps every miss to not_found", async () => {
    const { actions, storage, refreshDetail } = harness();
    storage.removeScopedRuntimeLink.mockRejectedValueOnce(
      new Error("projects.remove_scoped_project_runtime_link: project runtime link not found: link-9"),
    );
    await expect(actions.remove({ id: "link-9" })).resolves.toMatchObject({
      status: "refused",
      code: "not_found",
    });
    expect(refreshDetail).not.toHaveBeenCalled();

    await expect(actions.remove({ id: "link-1" })).resolves.toStrictEqual({
      status: "committed",
      receipt: RECEIPT,
    });
    expect(refreshDetail).toHaveBeenCalledWith("project-1");

    for (const id of ["", " link-1", "x".repeat(129), 7]) {
      await expect(actions.remove({ id: id as string })).resolves.toMatchObject({
        code: "invalid",
      });
    }
    expect(storage.removeScopedRuntimeLink).toHaveBeenCalledTimes(2);
  });
});

// lens/domains/comments/capabilities.py RUNTIME_LINK_PROOF_REFUSAL: raised by
// the delete core before it writes anything (C35/C39).
const PROOF_REFUSAL =
  "comment store unavailable: reply capabilities cannot be proven, so the runtime link was not removed";
const REMOVE_VERB = "projects.remove_scoped_project_runtime_link";

describe("createProjectRuntimeLinkActions: the comments proof refusal on remove", () => {
  it("maps the definite pre-write refusal, in every bridge envelope, to unavailable", async () => {
    for (const raw of [
      `${REMOVE_VERB}: ${PROOF_REFUSAL}`,
      `Error invoking remote method 'lens:invoke': Error: ${REMOVE_VERB}: ${PROOF_REFUSAL}`,
      `RuntimeError: ${PROOF_REFUSAL}`,
    ]) {
      const { actions, storage, refreshDetail } = harness();
      storage.removeScopedRuntimeLink.mockRejectedValueOnce(new Error(raw));
      await expect(actions.remove({ id: "link-1" })).resolves.toStrictEqual({
        status: "refused",
        code: "unavailable",
        message: "Comments are unavailable here, so the link was not removed.",
      });
      expect(refreshDetail).not.toHaveBeenCalled();
    }
  });

  it("never treats an incidental or partial match as definitely not committed", async () => {
    for (const raw of [
      `${REMOVE_VERB}: database is locked; ${PROOF_REFUSAL}`,
      `${REMOVE_VERB}: ${PROOF_REFUSAL} (after commit)`,
      `${REMOVE_VERB}: comment store unavailable: unrecognised definition of comment_entries`,
      `${REMOVE_VERB}: Comment store unavailable: reply capabilities cannot be proven, so the runtime link was not removed`,
      `${REMOVE_VERB}: invalid link_id ${PROOF_REFUSAL}`,
    ]) {
      const { actions, storage } = harness();
      storage.removeScopedRuntimeLink.mockRejectedValueOnce(new Error(raw));
      const result = await actions.remove({ id: "link-1" });
      expect(result, raw).not.toMatchObject({ code: "unavailable" });
    }
  });

  it("leaves transport failures after dispatch unknown, even when they quote the refusal", async () => {
    for (const error of [
      new Error(`lens:invoke timed out after 30000ms while waiting for ${REMOVE_VERB}: ${PROOF_REFUSAL}`),
      new Error(`Lens backend bridge exited: ${PROOF_REFUSAL}`),
      `${REMOVE_VERB}: ${PROOF_REFUSAL}` as unknown as Error,
    ]) {
      const { actions, storage } = harness();
      storage.removeScopedRuntimeLink.mockRejectedValueOnce(error);
      await expect(actions.remove({ id: "link-1" })).resolves.toMatchObject({ code: "unknown" });
    }
  });

  it("is recognised only on remove", async () => {
    const { actions, storage } = harness();
    storage.addScopedRuntimeLink.mockRejectedValueOnce(
      new Error(`projects.add_scoped_project_runtime_link: ${PROOF_REFUSAL}`),
    );
    await expect(actions.add(ADD)).resolves.toMatchObject({ code: "unknown" });
  });

  it("keeps a committed remove committed when the readback fails with the same words", async () => {
    const { actions, refreshDetail } = harness();
    refreshDetail.mockRejectedValueOnce(new Error(`${REMOVE_VERB}: ${PROOF_REFUSAL}`));
    await expect(actions.remove({ id: "link-1" })).resolves.toStrictEqual({
      status: "committed",
      receipt: RECEIPT,
    });
  });
});
