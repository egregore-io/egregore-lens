import { afterEach, describe, expect, it, vi } from "vitest";
import * as nativeBackend from "../transports/nativeBackend";
import {
  importLegacyDurableProjectRoles,
  readDurableProjectRoles,
  readGlobalRoleDefaults,
  saveDurableProjectRoles,
  saveGlobalRoleDefaults,
} from "./projectRoles";

describe("durable project roles runtime bridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls namespaced projects.* commands for global defaults, project roles, and legacy import", async () => {
    const spy = vi.spyOn(nativeBackend, "invokeBackend").mockResolvedValue({ ok: true } as never);

    await readGlobalRoleDefaults();
    await saveGlobalRoleDefaults({ pm: { skills: ["board-pm"], jobs: [] } }, 0);
    await readDurableProjectRoles("proj-1");
    await saveDurableProjectRoles(
      "proj-1",
      { baseSkills: ["nexus-bus", "lens-commands"], roles: {}, jobs: [], changes: [] },
      2,
    );
    await importLegacyDurableProjectRoles("proj-1", {
      baseSkills: ["nexus-bus"],
      roles: { pm: { skills: ["board-pm"], jobs: [], hubGrants: { memory: "allow" } } },
      jobs: [],
      changes: [],
    });

    expect(spy.mock.calls).toEqual([
      ["projects.global_role_defaults_read", {}],
      ["projects.global_role_defaults_save", { roles: { pm: { skills: ["board-pm"], jobs: [] } }, expectedRevision: 0 }],
      ["projects.project_roles_read", { projectId: "proj-1" }],
      [
        "projects.project_roles_save",
        {
          projectId: "proj-1",
          baseSkills: ["nexus-bus", "lens-commands"],
          roles: {},
          jobs: [],
          changes: [],
          expectedRevision: 2,
        },
      ],
      [
        "projects.project_roles_import_legacy",
        {
          projectId: "proj-1",
          baseSkills: ["nexus-bus"],
          roles: { pm: { skills: ["board-pm"], jobs: [], hubGrants: { memory: "allow" } } },
          jobs: [],
          changes: [],
        },
      ],
    ]);
  });
});
