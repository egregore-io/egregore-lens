import type { ComponentType } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ExtensionMeta,
  ProjectIntegrationContribution,
  RegisteredExtension,
} from "@/ports";
import {
  listRegisteredProjectIntegrations,
  registerBundledExtension,
} from "./extensionHost";

const Icon: ComponentType<{ className?: string }> = () => null;

const meta: ExtensionMeta = {
  id: "lens.project-host-test",
  name: "Project host test",
  description: "Project integration host contract test",
  status: "installed",
  Icon,
};

const actionBoardIntegration: ProjectIntegrationContribution = {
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
};

const registered: RegisteredExtension[] = [];

afterEach(async () => {
  while (registered.length > 0) {
    await registered.pop()?.dispose();
  }
});

describe("project integration host", () => {
  it("records contribution ownership and contract version", () => {
    registered.push(
      registerBundledExtension(meta, (host) => {
        host.projectIntegrations.register(actionBoardIntegration);
      }),
    );

    expect(listRegisteredProjectIntegrations()).toMatchObject([
      {
        extension: { id: "lens.project-host-test" },
        integration: {
          id: "action-board",
          contract: "lens.project-action-board",
          version: 1,
        },
      },
    ]);
  });

  it("removes contributions when their extension is disposed", async () => {
    const extension = registerBundledExtension(meta, (host) => {
      host.projectIntegrations.register(actionBoardIntegration);
    });

    expect(listRegisteredProjectIntegrations()).toHaveLength(1);
    await extension.dispose();
    expect(listRegisteredProjectIntegrations()).toEqual([]);
  });
});
