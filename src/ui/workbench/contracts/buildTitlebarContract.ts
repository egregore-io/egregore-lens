import {
  isAppPaneContributionId,
  type PaneContribution,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";

export type TitlebarPrimaryChip =
  | {
      kind: "session";
      label: string;
      cycle: number | null;
      action: {
        kind: "open-context-explorer";
        disabled: boolean;
        reason?: string;
      };
    }
  | {
      kind: "surface";
      label: string;
      surfaceId: string;
      contributionId: string | null;
      labelSource: "surface-title" | "contribution-title" | "pretty-kind";
      action: {
        kind: "open-context-explorer";
        disabled: boolean;
        reason?: string;
      };
    };

export type TitlebarFileMenuItem =
  | { kind: "context-explorer"; enabled: boolean; reason?: string }
  | { kind: "context-explorer-window"; enabled: boolean; reason?: string }
  | { kind: "logs"; enabled: true }
  | { kind: "main-window"; enabled: true }
  | {
      kind: "rail-toggle";
      targetOpen: boolean;
      label: "Show sidebar" | "Hide sidebar";
      disabled?: boolean;
    };

export type TitlebarContract = {
  dragRegion: {
    enabled: true;
    seamless: boolean;
  };
  fileMenu: {
    items: readonly TitlebarFileMenuItem[];
  };
  breadcrumbs: {
    profile: { label: string } | null;
    primary: TitlebarPrimaryChip;
    cwd: { label: string; title: string } | null;
  };
  windowControls: readonly ["minimize", "maximize", "close"];
};

export type BuildTitlebarContractInput = {
  activeContribution?: PaneContribution | null;
  activeProfileName?: string | null;
  activeSurface?: SurfaceInstance | null;
  cwd?: string | null;
  leftOpen: boolean;
  leftLocked?: boolean;
  popout?: boolean;
  rightOpen: boolean;
  session: {
    cycle: number | null;
    title: string | null;
  };
};

export function buildTitlebarContract({
  activeContribution = null,
  activeProfileName = null,
  activeSurface = null,
  cwd = null,
  leftOpen,
  leftLocked = false,
  popout = false,
  rightOpen,
  session,
}: BuildTitlebarContractInput): TitlebarContract {
  const contextExplorerDisabled = isAppPaneContributionId(
    activeContribution?.id,
  );
  const action = {
    kind: "open-context-explorer" as const,
    disabled: contextExplorerDisabled,
    ...(contextExplorerDisabled ? { reason: "app-page" as const } : {}),
  };

  return {
    dragRegion: {
      enabled: true,
      seamless: !leftOpen && !rightOpen,
    },
    fileMenu: {
      items: [
        {
          kind: "context-explorer",
          enabled: !contextExplorerDisabled,
          ...(contextExplorerDisabled ? { reason: "app-page" } : {}),
        },
        {
          kind: "context-explorer-window",
          enabled: !contextExplorerDisabled,
          ...(contextExplorerDisabled ? { reason: "app-page" } : {}),
        },
        { kind: "logs", enabled: true },
        ...(popout
          ? ([{ kind: "main-window", enabled: true }] as const)
          : ([
              {
                kind: "rail-toggle",
                targetOpen: !leftOpen,
                label: leftOpen ? "Hide sidebar" : "Show sidebar",
                ...(leftLocked ? { disabled: true } : {}),
              },
            ] as const)),
      ],
    },
    breadcrumbs: {
      profile: trimmed(activeProfileName)
        ? { label: trimmed(activeProfileName)! }
        : null,
      primary: primaryChip({
        activeContribution,
        activeSurface,
        action,
        session,
      }),
      cwd: trimmed(cwd) ? { label: shortenCwd(cwd!), title: cwd! } : null,
    },
    windowControls: ["minimize", "maximize", "close"],
  };
}

function primaryChip({
  activeContribution,
  activeSurface,
  action,
  session,
}: {
  activeContribution: PaneContribution | null;
  activeSurface: SurfaceInstance | null;
  action: TitlebarPrimaryChip["action"];
  session: BuildTitlebarContractInput["session"];
}): TitlebarPrimaryChip {
  const sessionLabel = trimmed(session.title) || "New conversation";
  if (!activeSurface || activeSurface.kind === "chat") {
    return {
      kind: "session",
      label: sessionLabel,
      cycle: session.cycle,
      action,
    };
  }

  const surfaceTitle = trimmed(activeSurface.title);
  if (surfaceTitle) {
    return {
      kind: "surface",
      label: surfaceTitle,
      surfaceId: activeSurface.id,
      contributionId: activeContribution?.id ?? null,
      labelSource: "surface-title",
      action,
    };
  }

  const contributionTitle = trimmed(activeContribution?.title);
  if (contributionTitle) {
    return {
      kind: "surface",
      label: contributionTitle,
      surfaceId: activeSurface.id,
      contributionId: activeContribution?.id ?? null,
      labelSource: "contribution-title",
      action,
    };
  }

  return {
    kind: "surface",
    label: prettySurfaceKind(activeSurface.kind),
    surfaceId: activeSurface.id,
    contributionId: activeContribution?.id ?? null,
    labelSource: "pretty-kind",
    action,
  };
}

function trimmed(value: string | null | undefined): string | null {
  const next = value?.trim();
  return next || null;
}

function prettySurfaceKind(kind: SurfaceInstance["kind"]): string {
  const special: Partial<Record<SurfaceInstance["kind"], string>> = {
    "token-timeline": "Token Timeline",
    "tool-detail": "Tool Detail",
  };
  if (special[kind]) {
    return special[kind]!;
  }
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

export function shortenTitlebarCwd(cwd: string): string {
  return shortenCwd(cwd);
}

function shortenCwd(cwd: string): string {
  const m = cwd.match(/^\/home\/[^/]+|^\/Users\/[^/]+/);
  return m ? cwd.replace(m[0], "~") : cwd;
}
