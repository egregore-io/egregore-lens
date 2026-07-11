import { describe, expect, it, vi } from "vitest";
import type {
  ProjectIntegrationContribution,
  RegisteredExtension,
} from "@/ports";
import {
  resolveProjectDependency,
  type OwnedProjectIntegration,
} from "./projectDependencyState";
import * as dependencyState from "./projectDependencyState";

function integration(
  overrides: Partial<ProjectIntegrationContribution> = {},
): ProjectIntegrationContribution {
  return {
    id: "action-board",
    contract: "lens.project-action-board",
    version: 1,
    title: "Action Board",
    goToLabel: "Go to Action Board",
    Render: () => null,
    open: () => ({
      extensionId: "lens.action-board",
      surfaceId: "action-board",
      params: {},
    }),
    ...overrides,
  };
}

function owned(
  extensionId: string,
  contribution: ProjectIntegrationContribution = integration(),
): OwnedProjectIntegration {
  return {
    extension: { id: extensionId } as RegisteredExtension,
    integration: contribution,
  };
}

describe("resolveProjectDependency", () => {
  it("reports an absent official plugin as missing", () => {
    expect(resolveProjectDependency([], "action-board")).toEqual({
      status: "missing",
      pluginId: "lens.action-board",
    });
  });

  it("rejects a matching contract from a third-party owner", () => {
    expect(
      resolveProjectDependency([owned("other.board")], "action-board"),
    ).toEqual({
      status: "missing",
      pluginId: "lens.action-board",
    });
  });

  it("selects lifecycle only from the official contribution owner", () => {
    const officialProjectIntegration = (
      dependencyState as unknown as Record<string, unknown>
    ).officialProjectIntegration;
    expect(typeof officialProjectIntegration).toBe("function");
    if (typeof officialProjectIntegration !== "function") return;
    const thirdParty = owned("other.board");
    const official = owned("lens.action-board");

    expect(officialProjectIntegration([thirdParty, official], "action-board")).toBe(
      official,
    );
  });

  it("reports the official plugin's incompatible contract", () => {
    expect(
      resolveProjectDependency(
        [owned("lens.action-board", integration({ contract: "lens.project-nexus" }))],
        "action-board",
      ),
    ).toMatchObject({
      status: "incompatible",
      pluginId: "lens.action-board",
      expected: "lens.project-action-board@1",
      actual: "lens.project-nexus@1",
    });
  });

  it("reports a newer official contract version as incompatible", () => {
    expect(
      resolveProjectDependency(
        [owned("lens.action-board", integration({ version: 2 }))],
        "action-board",
      ),
    ).toMatchObject({
      status: "incompatible",
      expected: "lens.project-action-board@1",
      actual: "lens.project-action-board@2",
    });
  });

  it.each([
    ["disabled", "disabled"],
    ["idle", "activating"],
    ["loading", "activating"],
  ] as const)("maps lifecycle %s to %s", (lifecycleStatus, expectedStatus) => {
    expect(
      resolveProjectDependency(
        [owned("lens.action-board")],
        "action-board",
        { status: lifecycleStatus },
      ),
    ).toMatchObject({
      status: expectedStatus,
      pluginId: "lens.action-board",
    });
  });

  it("surfaces activation errors with retry", () => {
    const retry = vi.fn();
    const state = resolveProjectDependency(
      [owned("lens.action-board")],
      "action-board",
      { status: "error", message: "Activation failed", retry },
    );

    expect(state).toMatchObject({
      status: "error",
      pluginId: "lens.action-board",
      message: "Activation failed",
    });
    if (state.status === "error") state.retry();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("returns the official compatible contribution when ready", () => {
    const contribution = integration();
    expect(
      resolveProjectDependency(
        [owned("lens.action-board", contribution)],
        "action-board",
        { status: "ready" },
      ),
    ).toEqual({
      status: "ready",
      pluginId: "lens.action-board",
      version: "1",
      contract: contribution,
    });
  });
});
