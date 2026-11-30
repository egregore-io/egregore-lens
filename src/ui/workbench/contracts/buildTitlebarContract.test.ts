import { describe, expect, it } from "vitest";
import type { PaneContribution, SurfaceInstance } from "@/ui/workbench/protocol";
import { buildTitlebarContract } from "./buildTitlebarContract";

describe("buildTitlebarContract", () => {
  it("uses session identity only when no surface is active", () => {
    const contract = build({
      activeSurface: null,
      sessionTitle: "  Owner session  ",
      sessionCycle: 11,
    });

    expect(contract.breadcrumbs.primary).toEqual({
      kind: "session",
      label: "Owner session",
      cycle: 11,
      action: {
        kind: "open-context-explorer",
        disabled: false,
      },
    });
  });

  it("uses chat surfaces as session identity with New conversation fallback", () => {
    const contract = build({
      activeSurface: surface({ kind: "chat", title: "Ignored chat surface" }),
      sessionTitle: "  ",
      sessionCycle: null,
    });

    expect(contract.breadcrumbs.primary).toEqual({
      kind: "session",
      label: "New conversation",
      cycle: null,
      action: {
        kind: "open-context-explorer",
        disabled: false,
      },
    });
  });

  it("never leaks stale session labels onto non-chat surfaces", () => {
    const contract = build({
      activeSurface: surface({
        kind: "extension",
        title: "Action Board",
      }),
      sessionTitle: "Stale chat",
    });

    expect(contract.breadcrumbs.primary).toEqual({
      kind: "surface",
      label: "Action Board",
      surfaceId: "surface-1",
      contributionId: null,
      labelSource: "surface-title",
      action: {
        kind: "open-context-explorer",
        disabled: false,
      },
    });
  });

  it("uses contribution title before pretty-kind fallback for untitled non-chat surfaces", () => {
    const contract = build({
      activeSurface: surface({
        kind: "extension",
        title: " ",
      }),
      activeContribution: contribution({
        id: "lens.nexus:conversation",
        title: "Nexus",
      }),
      sessionTitle: "Stale chat",
    });

    expect(contract.breadcrumbs.primary).toEqual({
      kind: "surface",
      label: "Nexus",
      surfaceId: "surface-1",
      contributionId: "lens.nexus:conversation",
      labelSource: "contribution-title",
      action: {
        kind: "open-context-explorer",
        disabled: false,
      },
    });
  });

  it("falls back to pretty surface kind only when surface and contribution titles are empty", () => {
    const contract = build({
      activeSurface: surface({
        kind: "tool-detail",
        title: "",
      }),
      activeContribution: contribution({
        id: "tool-detail",
        title: " ",
      }),
      sessionTitle: "Stale chat",
    });

    expect(contract.breadcrumbs.primary).toMatchObject({
      kind: "surface",
      label: "Tool Detail",
      labelSource: "pretty-kind",
    });
  });

  it("derives titlebar menu state and disables context explorer on app pages", () => {
    const contract = build({
      activeContribution: contribution({ id: "profiles", title: "Profiles" }),
      leftOpen: true,
      rightOpen: false,
    });

    expect(contract.dragRegion).toEqual({
      enabled: true,
      seamless: false,
    });
    expect(contract.fileMenu.items).toEqual([
      {
        kind: "context-explorer",
        enabled: false,
        reason: "app-page",
      },
      {
        kind: "context-explorer-window",
        enabled: false,
        reason: "app-page",
      },
      { kind: "logs", enabled: true },
      {
        kind: "rail-toggle",
        targetOpen: false,
        label: "Hide sidebar",
      },
    ]);
  });

  it("derives optional profile and cwd breadcrumbs plus fixed window control order", () => {
    const contract = build({
      activeProfileName: "Haiku test",
      cwd: "/home/developer/Projects/egregore-lens",
      leftOpen: false,
      rightOpen: false,
    });

    expect(contract.dragRegion.seamless).toBe(true);
    expect(contract.breadcrumbs.profile).toEqual({ label: "Haiku test" });
    expect(contract.breadcrumbs.cwd).toEqual({
      label: "~/Projects/egregore-lens",
      title: "/home/developer/Projects/egregore-lens",
    });
    expect(contract.windowControls).toEqual(["minimize", "maximize", "close"]);
  });

  it("marks rail-toggle disabled when left rail is locked by a takeover view", () => {
    const contract = buildTitlebarContract({
      activeContribution: contribution({ id: "settings", title: "Settings" }),
      activeProfileName: null,
      activeSurface: surface({ kind: "extension", title: "Settings" }),
      cwd: null,
      leftOpen: true,
      leftLocked: true,
      rightOpen: false,
      session: { cycle: null, title: "New conversation" },
    });

    expect(contract.fileMenu.items.at(-1)).toEqual({
      kind: "rail-toggle",
      targetOpen: false,
      label: "Hide sidebar",
      disabled: true,
    });
  });
});

function build({
  activeContribution = null,
  activeProfileName = null,
  activeSurface = surface({ kind: "chat" }),
  cwd = null,
  leftOpen = false,
  rightOpen = false,
  sessionCycle = null,
  sessionTitle = "New conversation",
}: {
  activeContribution?: PaneContribution | null;
  activeProfileName?: string | null;
  activeSurface?: SurfaceInstance | null;
  cwd?: string | null;
  leftOpen?: boolean;
  rightOpen?: boolean;
  sessionCycle?: number | null;
  sessionTitle?: string | null;
}) {
  return buildTitlebarContract({
    activeContribution,
    activeProfileName,
    activeSurface,
    cwd,
    leftOpen,
    rightOpen,
    session: {
      cycle: sessionCycle,
      title: sessionTitle,
    },
  });
}

function surface(over: Partial<SurfaceInstance> = {}): SurfaceInstance {
  return {
    id: "surface-1",
    kind: "chat",
    title: "Chat",
    closePolicy: "replace-with-empty-chat",
    regionAffinity: "main",
    ...over,
  };
}

function contribution(
  over: Partial<PaneContribution> & Pick<PaneContribution, "id" | "title">,
): PaneContribution {
  return {
    kind: "native",
    Render: () => null,
    ...over,
  };
}
