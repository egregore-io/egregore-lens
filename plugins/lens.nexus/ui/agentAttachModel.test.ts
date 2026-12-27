import { describe, expect, it } from "vitest";
import type { GrantsView } from "./agentProfileModel";
import {
  reportedToolCapability,
  selectAttachProjectsList,
  selectAttachSkillsSummary,
  selectAttachToolsSummary,
  TOOL_SUBGROUP_THRESHOLD,
} from "./agentAttachModel";
import type { McpGrantEffectiveResponse } from "./mcpGrantsApi";
import type { Pack } from "./toolShelf/packShelf";

function makeGrantsView(toolCount = 4, withAnnotations = false): GrantsView {
  const tools = Array.from({ length: toolCount }, (_, i) => ({
    name:
      i === 0
        ? "open_page"
        : i === 1
          ? "delete_branch"
          : `create_item_${i}`,
    description:
      i === 0
        ? "Open a page"
        : i === 1
          ? "Delete a git branch"
          : "Create an item",
    allowed: i % 2 === 0,
    globalEnabled: true,
    canGrantForAgent: true,
    blockedBy: null,
    ...(withAnnotations
      ? {
          annotations:
            i === 0
              ? { readOnlyHint: true }
              : i === 1
                ? { destructiveHint: true }
                : { readOnlyHint: false, destructiveHint: false },
        }
      : {}),
  }));
  return {
    skills: [
      {
        name: "nexus-bus",
        description: "Messaging bus",
        source: "plugin",
        locked: true,
        on: true,
        tools: [],
        needs: [],
        missing: [],
      },
      {
        name: "design-review",
        description: "Visual craft audit",
        source: "user",
        locked: false,
        on: true,
        tools: [],
        needs: ["github"],
        missing: [],
      },
      {
        name: "release-notes",
        description: "Draft changelog",
        source: "user",
        locked: false,
        on: false,
        tools: [],
        needs: [],
        missing: [],
      },
    ],
    servers: [
      {
        name: "nexus-bus",
        kind: "nexus",
        locked: true,
        on: true,
        globalEnabled: true,
        blockedBy: null,
        canGrantForAgent: false,
        offTools: new Set(),
        hasAgentOverride: false,
        overriddenTools: new Set(),
        requiredBy: [],
        summary: "Nexus bus",
        tools: [
          {
            name: "dm",
            description: "Send a direct message",
            allowed: true,
            globalEnabled: true,
            canGrantForAgent: false,
            blockedBy: null,
          },
        ],
      },
      {
        name: "github",
        kind: "hub",
        locked: false,
        on: true,
        globalEnabled: true,
        blockedBy: null,
        canGrantForAgent: true,
        offTools: new Set(),
        hasAgentOverride: false,
        overriddenTools: new Set(),
        requiredBy: [],
        summary: "GitHub",
        tools,
      },
    ],
    warnings: 0,
  } as unknown as GrantsView;
}

describe("agentAttachModel", () => {
  it("groups skills by pack, skips locked skills in bulk labels, and searches across all groups", () => {
    const packs: Pack[] = [
      {
        id: "pack-craft",
        program: "claude",
        programName: "Claude",
        name: "craft",
        title: "Design Craft",
        says: "UI craft skills",
        kind: "Skills",
        source: "This computer",
        url: null,
        home: null,
        have: true,
        on: true,
        version: "1.0.0",
        commit: "",
        added: "",
        updated: "",
        here: true,
        listed: true,
        canFetch: false,
        inside: {
          skills: [
            { id: "s1", name: "design-review", says: "", path: "" },
            { id: "s2", name: "release-notes", says: "", path: "" },
          ],
          agents: [],
          commands: [],
          hooks: [],
          servers: [],
          scripts: false,
          also: [],
          unread: [],
        },
      },
    ];

    const summary = selectAttachSkillsSummary({
      grants: makeGrantsView(),
      packs,
      foundSkills: [],
      query: "",
      filter: "all",
      selectedGroupId: null,
    });

    expect(summary.totalCount).toBe(3);
    expect(summary.onCount).toBe(2);
    const craft = summary.groups.find((g) => g.title === "Design Craft");
    expect(craft?.bulkActionLabel).toBe("Give the other 1");
    expect(craft?.bulkActionEnable).toBe(true);
    const builtin = summary.groups.find((g) => g.title === "Built in");
    expect(builtin?.bulkActionLabel).toBeNull();

    const searched = selectAttachSkillsSummary({
      grants: makeGrantsView(),
      packs,
      foundSkills: [],
      query: "messaging",
      filter: "all",
      selectedGroupId: "pack:pack-craft",
    });
    expect(searched.visibleGroups.map((g) => g.title)).toEqual(["Built in"]);
  });

  it("uses toolTitle and serverTitle, never guesses capabilities from names, and reports auth warnings", () => {
    const hubEffective = {
      agentId: "ag-1",
      revision: 1,
      providers: [
        {
          providerId: "github",
          displayName: "GitHub",
          online: false,
          allowed: true,
          effect: "allow" as const,
          reason: "OAuth token expired",
          isOverride: false,
          tools: [],
        },
      ],
    } as unknown as McpGrantEffectiveResponse;

    const summary = selectAttachToolsSummary({
      grants: makeGrantsView(4, false),
      hubEffective,
      query: "",
      filter: "all",
      selectedGroupId: null,
    });

    const nexus = summary.groups.find((g) => g.id === "nexus-bus");
    expect(nexus?.title).toBe("Nexus");
    expect(nexus?.items[0]?.name).toBe("Dm");
    expect(nexus?.items[0]?.capability).toBeNull();

    const gh = summary.groups.find((g) => g.id === "github");
    expect(gh?.title).toBe("GitHub");
    expect(gh?.warning).toBe("Sign in again");
    expect(gh?.items[0]?.name).toBe("Open page");
    expect(gh?.items[0]?.wireName).toBe("github__open_page");
    expect(gh?.items[1]?.capability).toBeNull();
  });

  it("sub-groups tools only when tools explicitly report capability annotations", () => {
    expect(reportedToolCapability({ name: "delete_branch" })).toBeNull();
    expect(
      reportedToolCapability({
        name: "delete_branch",
        annotations: { destructiveHint: true },
      } as never),
    ).toBe("deletes");

    const unreportedLarge = selectAttachToolsSummary({
      grants: makeGrantsView(TOOL_SUBGROUP_THRESHOLD + 2, false),
      query: "",
      filter: "all",
      selectedGroupId: null,
    });
    expect(
      unreportedLarge.visibleGroups.find((g) => g.id === "github")?.subgroups,
    ).toBeNull();

    const annotatedLarge = selectAttachToolsSummary({
      grants: makeGrantsView(TOOL_SUBGROUP_THRESHOLD + 2, true),
      query: "",
      filter: "all",
      selectedGroupId: null,
    });
    const gh = annotatedLarge.visibleGroups.find((g) => g.id === "github")!;
    expect(gh.subgroups?.map((s) => s.bucket)).toEqual([
      "changes",
      "reads",
      "deletes",
    ]);
    expect(gh.subgroups?.find((s) => s.bucket === "deletes")?.warning).toBe(
      "Can delete things",
    );
  });

  it("sorts projects with memberships first and filters by query", () => {
    const list = selectAttachProjectsList({
      allProjects: [
        { id: "p-beta", name: "Beta" },
        { id: "p-lens", name: "Lens" },
      ],
      memberships: [
        {
          projectId: "p-lens",
          name: "Lens",
          roleId: "builder",
          joinedAt: null,
          current: true,
        },
      ],
      query: "",
    });
    expect(list.map((p) => [p.name, p.isMember, p.current])).toEqual([
      ["Lens", true, true],
      ["Beta", false, false],
    ]);
  });
});
