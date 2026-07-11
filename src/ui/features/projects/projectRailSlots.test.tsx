import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentType } from "react";
import type {
  ExtensionRailContribution,
  RegisteredExtension,
} from "@/ports";
import {
  buildRailContract,
  createUnavailableCapabilities,
  DEFAULT_HEADER_CHROME,
} from "@/ui/workbench/contracts";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import {
  extensionRailContractForSlot,
  resolveExtensionRailSlot,
} from "./projectRailSlots";

const Icon: ComponentType<{ className?: string }> = () => null;

describe("project rail extension slots", () => {
  it("wraps extension rails with project and layout capabilities", () => {
    const opened: Array<{
      ownerId: string;
      surfaceId: string;
      params: Record<string, unknown> | undefined;
      placement: unknown;
    }> = [];
    const created: string[] = [];
    const chats: string[] = [];
    const folders: string[] = [];
    const { extension, rail } = extensionWithRail();
    const baseContract = buildRailContract({
      id: "left",
      label: rail.label,
      composition: {
        kind: "single",
        pane: { surfaceId: rail.surfaceId },
        paneChrome: "none",
        backdrop: "full-rail",
      },
      header: DEFAULT_HEADER_CHROME,
      capabilities: createUnavailableCapabilities("test-base"),
    });
    const contract = extensionRailContractForSlot(activePane(), { extension, rail }, {
      contract: baseContract,
      addProjectFolder(project) {
        folders.push(project.id);
      },
      createProject() {
        created.push("created");
      },
      newChatInProject(project) {
        chats.push(project?.id ?? "none");
      },
      openSurface(ownerId, surfaceId, params, placement) {
        opened.push({ ownerId, surfaceId, params, placement });
        return "opened-surface";
      },
      projects: [{ id: "p1", name: "Project One" }],
    });

    expect(contract.capabilities.extension).toMatchObject({
      available: true,
      extensionId: extension.id,
      surfaceId: rail.surfaceId,
    });
    expect(contract.capabilities.project.available).toBe(true);
    if (contract.capabilities.project.available) {
      expect(contract.capabilities.project.projects).toEqual([
        { id: "p1", name: "Project One" },
      ]);
      contract.capabilities.project.createProject?.();
      contract.capabilities.project.addProjectFolder?.({
        id: "p1",
        name: "Project One",
      });
      contract.capabilities.project.newChatInProject?.({
        id: "p1",
        name: "Project One",
      });
    }
    expect(created).toEqual(["created"]);
    expect(folders).toEqual(["p1"]);
    expect(chats).toEqual(["p1"]);

    expect(contract.capabilities.layout.available).toBe(true);
    if (contract.capabilities.layout.available) {
      const result = contract.capabilities.layout.openSurface({
        kind: "extension",
        extensionId: extension.id,
        extensionSurfaceId: "action-board",
        params: { filter: "today" },
        placement: "tab",
        regionAffinity: "main",
        title: "Action Board",
      });
      expect(result).toBe("opened-surface");
    }
    expect(opened).toEqual([
      {
        ownerId: extension.id,
        params: { filter: "today" },
        placement: {
          chrome: "main",
          slot: "main",
          title: "Action Board",
        },
        surfaceId: "action-board",
      },
    ]);
  });

  it("leaves project capability unavailable when a rail has no project input", () => {
    const { extension, rail } = extensionWithRail();
    const baseContract = buildRailContract({
      id: "left",
      label: rail.label,
      composition: {
        kind: "single",
        pane: { surfaceId: rail.surfaceId },
        paneChrome: "none",
        backdrop: "full-rail",
      },
      header: DEFAULT_HEADER_CHROME,
      capabilities: createUnavailableCapabilities("test-base"),
    });
    const contract = extensionRailContractForSlot(
      activePane(),
      { extension, rail },
      { contract: baseContract },
    );

    expect(contract.capabilities.project.available).toBe(false);
    expect(contract.capabilities.layout.available).toBe(false);
  });

  it("renders extension rails with project data on the rail contract", () => {
    const contractRail: ExtensionRailContribution = {
      id: "contract-rail",
      label: "Legacy",
      surfaceId: "action-board",
      Render: ({ contract }) => (
        <div
          data-contract={contract.id}
          data-projects={
            contract.capabilities.project.available
              ? contract.capabilities.project.projects?.length ?? 0
              : 0
          }
        />
      ),
    };
    const extension = registeredExtension(contractRail);
    const slot = resolveExtensionRailSlot(activePane(), [
      { extension, rail: contractRail },
    ]);
    const ContractRender = slot?.Render;
    expect(ContractRender).toBeTruthy();

    const markup = renderToStaticMarkup(
      <>
        {ContractRender ? (
          <ContractRender
            contract={buildRailContract({
              id: "left",
              label: "Rail",
              composition: {
                kind: "single",
                pane: { surfaceId: "action-board" },
                paneChrome: "none",
                backdrop: "full-rail",
              },
              header: DEFAULT_HEADER_CHROME,
              capabilities: createUnavailableCapabilities("test"),
            })}
            projects={[{ id: "p1", name: "Project One" }]}
          />
        ) : null}
      </>,
    );

    expect(markup).toContain('data-contract="left"');
    expect(markup).toContain('data-projects="1"');
  });
});

function extensionWithRail(): {
  extension: RegisteredExtension;
  rail: ExtensionRailContribution;
} {
  const rail: ExtensionRailContribution = {
    id: "action-board-rail",
    label: "Action Board",
    surfaceId: "action-board",
    Render: () => null,
  };
  return { extension: registeredExtension(rail), rail };
}

function registeredExtension(
  rail: ExtensionRailContribution,
): RegisteredExtension {
  return {
    id: "lens.action-board",
    name: "Action Board",
    description: "Test extension",
    status: "installed",
    Icon,
    chips: [],
    commands: [],
    dashboardWidgets: [],
    dockItems: [],
    modals: [],
    projectIntegrations: [],
    rail: [rail],
    surfaces: [
      {
        id: "action-board",
        label: "Action Board",
        description: "Action Board",
        preferredChrome: "main",
        preferredSlot: "main",
        Render: () => null,
      },
    ],
    toasts: [],
    views: [],
    async dispose() {},
  };
}

function activePane(partial: Partial<WorkbenchPane> = {}): WorkbenchPane {
  return {
    ["active"]: true,
    chrome: "rail",
    extensionId: "lens.action-board",
    extensionSurfaceId: "action-board",
    id: "extension:lens.action-board:action-board:left",
    kind: "extension",
    params: { filter: "all" },
    slot: "left",
    surfaceId: "action-board",
    title: "Action Board",
    ...partial,
  };
}

describe("single-rail extension follow (nexus)", () => {
  it("keeps the rail section active for OTHER surfaces of a single-rail extension", () => {
    const rail = {
      id: "nexus-section",
      label: "Nexus",
      surfaceId: "nexus",
      Render: () => null,
    };
    const extension = { id: "lens.nexus" } as never;
    const contributions = [{ extension, rail }] as never;
    const conversationPane = {
      kind: "extension",
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      id: "p1",
    } as never;
    const slot = resolveExtensionRailSlot(conversationPane, contributions);
    expect(slot?.label).toBe("Nexus");
  });

  it("multi-rail extensions still require the exact surface match", () => {
    const mk = (id: string, surfaceId: string) => ({
      id, label: id, surfaceId, Render: () => null,
    });
    const extension = { id: "lens.projects" } as never;
    const contributions = [
      { extension, rail: mk("a", "surf-a") },
      { extension, rail: mk("b", "surf-b") },
    ] as never;
    const otherPane = {
      kind: "extension",
      extensionId: "lens.projects",
      surfaceId: "surf-c",
      id: "p2",
    } as never;
    expect(resolveExtensionRailSlot(otherPane, contributions)).toBeNull();
  });
});
