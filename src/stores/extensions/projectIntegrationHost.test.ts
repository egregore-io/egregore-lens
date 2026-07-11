import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExtensionMeta,
  ProjectIntegrationContribution,
  RegisteredExtension,
} from "@/ports";
import {
  listRegisteredProjectIntegrations,
  registerBundledExtension,
} from "./extensionHost";
import * as extensionHost from "./extensionHost";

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

  it("notifies mounted consumers when integration ownership changes", async () => {
    const subscribeRegisteredExtensions = (
      extensionHost as unknown as Record<string, unknown>
    ).subscribeRegisteredExtensions;
    expect(typeof subscribeRegisteredExtensions).toBe("function");
    if (typeof subscribeRegisteredExtensions !== "function") return;
    const listener = vi.fn();
    const unsubscribe = subscribeRegisteredExtensions(listener) as () => void;
    const extension = registerBundledExtension(meta, (host) => {
      host.projectIntegrations.register(actionBoardIntegration);
    });

    expect(listener).toHaveBeenCalledTimes(1);
    await extension.dispose();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("tracks disabled extensions separately from missing extensions", () => {
    const host = extensionHost as unknown as Record<string, unknown>;
    expect(typeof host.setRegisteredExtensionDisabled).toBe("function");
    expect(typeof host.registeredExtensionIsDisabled).toBe("function");
    if (
      typeof host.setRegisteredExtensionDisabled !== "function" ||
      typeof host.registeredExtensionIsDisabled !== "function"
    ) {
      return;
    }

    host.setRegisteredExtensionDisabled("lens.action-board", true);
    expect(host.registeredExtensionIsDisabled("lens.action-board")).toBe(true);
    host.setRegisteredExtensionDisabled("lens.action-board", false);
    expect(host.registeredExtensionIsDisabled("lens.action-board")).toBe(false);
  });
});
