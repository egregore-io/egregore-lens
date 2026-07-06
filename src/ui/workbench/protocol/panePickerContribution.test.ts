import { beforeEach, describe, expect, it } from "vitest";
import type { ChatPaneBinding } from "./chatPaneBinding";
import {
  clearPanePickerContributionsForTest,
  listPanePickerContributions,
  panePickerOpenInput,
  registerPanePickerContribution,
} from "./panePickerContribution";

describe("pane picker contributions", () => {
  beforeEach(() => clearPanePickerContributionsForTest());

  it("registers and lists durable pane picker contributions", () => {
    registerPanePickerContribution({
      id: "core.files",
      owner: "core",
      title: "Files",
      description: "Browse project files",
      icon: "FileDiff",
      category: "core",
      open: { surfaceId: "explorer", defaultRegion: "right" },
    });

    expect(listPanePickerContributions()).toEqual([
      expect.objectContaining({
        id: "core.files",
        owner: "core",
        title: "Files",
      }),
    ]);
  });

  it("fails loud on duplicate contribution ids", () => {
    registerPanePickerContribution({
      id: "core.files",
      owner: "core",
      title: "Files",
      open: { surfaceId: "explorer" },
    });

    expect(() =>
      registerPanePickerContribution({
        id: "core.files",
        owner: "core",
        title: "Files again",
        open: { surfaceId: "explorer" },
      }),
    ).toThrow(/already registered/i);
  });

  it("converts contribution open specs to SurfaceOpenInput", () => {
    const contribution = registerPanePickerContribution({
      id: "core.side-chat",
      owner: "core",
      title: "Side chat",
      open: {
        surfaceId: "chat",
        defaultRegion: "right",
        defaultPlacement: "tab",
        params: { source: "picker" },
      },
    });

    expect(panePickerOpenInput(contribution)).toMatchObject({
      kind: "chat",
      title: "Side chat",
      regionAffinity: "right",
      placement: "tab",
      params: { source: "picker" },
    });
  });

  it("converts plugin-owned contributions to extension surface open inputs", () => {
    const contribution = registerPanePickerContribution({
      id: "plugin:lens.testnexus:pane",
      owner: "plugin:lens.testnexus",
      title: "Plugin pane",
      open: {
        surfaceId: "pane",
        defaultRegion: "right",
        defaultPlacement: "tab",
        params: { source: "plugin" },
      },
    });

    expect(panePickerOpenInput(contribution)).toMatchObject({
      kind: "extension",
      extensionId: "lens.testnexus",
      extensionSurfaceId: "pane",
      title: "Plugin pane",
      regionAffinity: "right",
      placement: "tab",
      params: { source: "plugin" },
    });
  });

  it("rejects non-durable params and chat bindings before registration", () => {
    expect(() =>
      registerPanePickerContribution({
        id: "core.bad-params",
        owner: "core",
        title: "Bad params",
        open: {
          surfaceId: "chat",
          params: { when: new Date() },
        },
      }),
    ).toThrow(/durable/i);

    const badBinding = {
      resolverId: "egregore.session",
      target: { sessionId: "s_1", dropped: undefined },
    } as unknown as ChatPaneBinding;

    expect(() =>
      registerPanePickerContribution({
        id: "core.bad-binding",
        owner: "core",
        title: "Bad binding",
        open: {
          surfaceId: "chat",
          chatBinding: badBinding,
        },
      }),
    ).toThrow(/chatBinding/i);
  });
});
