// Between the workbench and the left rail: which pages there are, and which half the open window brings.
import { useCallback, useMemo, useRef, type ComponentType, type ReactNode } from "react";
import { BookOpen, FileSearch, FolderOpen, Globe, Layers, MessageSquare, Puzzle, RefreshCw, Settings, Users } from "lucide-react";
import { noRailPageFacts, useRailPageFacts } from "@/plugin/railPageDoor";
import { useWorkspaceAgentsCount } from "@/plugin/workspaceSectionDoor";
import { getExtensionSurface } from "@/stores/extensions";
import { activeConversation } from "@/ui/features/projects/rail/WorkspaceRail";
import { BundledMark } from "@/ui/features/app-pages/frame/BundledMark";
import type { PluginBlockEntry } from "@/ui/features/projects/rail/PluginBlock";
import type { ProjectRailSurfaceEntry } from "@/ui/features/projects/projectRailSlots";
import { CompanionTarget, useRailCompanion } from "@/ui/workbench/RailCompanion";
import {
  WholeScreenLeftTarget,
  useSurfaceLeftTabs,
} from "@/ui/workbench/wholeScreen";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import { LeftRail, type LeftRailProps, type WindowHalf } from "./LeftRail";
import { PAGE } from "./leftRailPreferences";
import type { RailPage } from "./railPages";
import type { ChatsEntry } from "./WorkspaceHalf";

/** What the workbench knows of a page of Lens itself. Left out: it is not there now. */
export type OwnPage = Readonly<{ count?: number | null; waiting?: boolean; current: boolean; open(): void; folded?: RailPage["folded"] }>;
export type OwnPages = Readonly<Partial<Record<keyof typeof PAGE, OwnPage>>>;

const BoardMark = () => <BundledMark id="lens.action-board" />;
const ProjectsMark = () => <BundledMark id="lens.projects" />;

const LOOK: Readonly<Record<keyof typeof PAGE, { label: string; Icon: ComponentType<{ className?: string }> }>> = {
  agents: { label: "Agents", Icon: Users },
  jobs: { label: "Jobs", Icon: RefreshCw },
  board: { label: "Action Board", Icon: BoardMark },
  projects: { label: "Projects", Icon: ProjectsMark },
  files: { label: "Files", Icon: FileSearch },
  browser: { label: "Browser", Icon: Globe },
  plugins: { label: "Plugins", Icon: Puzzle },
  libraries: { label: "Libraries", Icon: BookOpen },
  chat: { label: "Chat", Icon: MessageSquare },
};

type Props = Pick<LeftRailProps, "folded" | "toggle" | "search" | "newSession" | "limits"> & {
  surface: SurfaceInstance | null;
  /** True when the rail owner is currently expanded into whole-screen mode. */
  wholeScreen?: boolean;
  /** The open window is a conversation: everything about it is in the Workspace. */
  conversation: boolean;
  own: OwnPages;
  surfaces: readonly ProjectRailSurfaceEntry[];
  openSurface(ownerId: string, surfaceId: string): void;
  openSettings(): void;
  /** What plugins put into the rail while a window of theirs is open. */
  plugins: ReadonlyMap<string, { label: string; content: ReactNode }>;
  /** The project whose list the open window brings. */
  project: Readonly<{ id: string; name: string }> | null;
  pluginsPage: boolean;
  chats: ChatsEntry | null;
  blocks: readonly PluginBlockEntry[];
  projects: readonly Readonly<{ id: string; name: string }>[];
  projectsLoading: boolean;
  openProject(id: string): void;
  createProject(): void;
};

/** Windows that brought a list before. Theirs has its place at once, also while the page is still coming. */
const bringing = new Map<string, string>([["files", "Files"], ["settings", "Settings"]]);

const kindOf = (surface: SurfaceInstance) => (surface.extensionId ? `${surface.extensionId}/${surface.extensionSurfaceId}` : surface.kind);

function useStable<T extends (...args: never[]) => void>(run: T): T {
  const latest = useRef(run);
  latest.current = run;
  return useCallback(((...args: never[]) => latest.current(...args)) as T, []);
}

export function LeftRailHost({
  surface, wholeScreen = false, conversation, own, surfaces, openSurface, openSettings, plugins, project, pluginsPage, chats, blocks, projects, projectsLoading,
  openProject, createProject, ...rail
}: Props) {
  const facts = useRailPageFacts();
  const agents = useWorkspaceAgentsCount();
  const companion = useRailCompanion(surface?.id ?? null);
  const declaredLeftTabs = useSurfaceLeftTabs(surface?.id ?? null);

  const latest = useRef({ own, openSurface });
  latest.current = { own, openSurface };
  const owned = JSON.stringify(Object.entries(own).map(([name, page]) => [name, page.count ?? null, !!page.waiting, page.current, page.folded?.kept ?? null]));
  const openKey = surface?.extensionId ? `extension:${surface.extensionId}:${surface.extensionSurfaceId}` : null;
  const pages = useMemo<RailPage[]>(() => {
    const mine = (JSON.parse(owned) as [keyof typeof PAGE, number | null, boolean, boolean, boolean | null][]).map(([name, count, waiting, current, kept]): RailPage => {
      const fact = facts.get(PAGE[name]) ?? noRailPageFacts;
      return { id: PAGE[name], ...LOOK[name], count: count ?? fact.count, waiting: waiting || fact.waiting, current, open: () => latest.current.own[name]?.open(),
        ...(kept !== null && { folded: { kept, toggle: () => latest.current.own[name]?.folded?.toggle() } }) };
    });
    const taken = new Set<string>([...Object.values(PAGE), ...(chats ? [`extension:${chats.extension.id}:${chats.rail.surfaceId}`] : [])]);
    return [...mine, ...surfaces.filter((entry) => !taken.has(entry.id)).map((entry): RailPage => {
      const fact = facts.get(entry.id) ?? noRailPageFacts;
      return { id: entry.id, label: entry.label, Icon: entry.Icon, count: fact.count, waiting: fact.waiting, current: openKey === entry.id,
        open: () => latest.current.openSurface(entry.ownerId, entry.surfaceId) };
    })];
  }, [owned, facts, surfaces, openKey, chats]);

  const settingsOpen = surface?.kind === "settings";
  const halves = ((): readonly WindowHalf[] => {
    if (!surface || conversation) return [];
    const page = pages.find((entry) => entry.current);
    const kind = kindOf(surface);
    const owner = surface.extensionId;
    const FallbackIcon = settingsOpen
      ? Settings
      : project
        ? Layers
        : page?.Icon ??
          (owner
            ? getExtensionSurface(owner, surface.extensionSurfaceId ?? "")
                ?.extension.Icon
            : undefined) ??
          FolderOpen;
    if (declaredLeftTabs.length > 0) {
      return declaredLeftTabs.map((tab) => ({
        id: `${surface.id}/${tab.id}`,
        label: tab.label,
        Icon: tab.Icon ?? FallbackIcon,
        content: (
          <WholeScreenLeftTarget
            key={`${surface.id}/${tab.id}`}
            owner={surface.id}
            tabId={tab.id}
          />
        ),
      }));
    }
    if (companion) {
      const label = companion.kind === "files" ? "Files" : settingsOpen ? "Settings" : page && companion.kind === "lists" ? page.label : surface.title || "Contents";
      if (companion.kind === "lists") bringing.set(kind, label);
      return [{ id: `${surface.id}/${companion.kind}`, label, Icon: companion.kind === "contents" ? BookOpen : FallbackIcon,
        content: <CompanionTarget key={surface.id} owner={surface.id} kind={companion.kind} /> }];
    }
    const coming = bringing.get(kind);
    if (coming) return [{ id: `${surface.id}/coming`, label: coming, Icon: FallbackIcon, content: null }];
    if (pluginsPage) return [{ id: "plugins", label: "Plugins", Icon: Puzzle, content: plugins.get("plugins")?.content }];
    // A page with no list of its own shows the project it belongs to.
    const brought = owner && owner !== chats?.extension.id ? plugins.get(owner) ?? (project ? plugins.get("lens.projects") : undefined) : undefined;
    if (!brought) return [];
    return [{ id: project ? `lens.projects/${project.id}` : `${owner}/`, label: project?.name ?? brought.label, Icon: FallbackIcon, content: brought.content }];
  })();

  const spoken = activeConversation(surface ?? undefined);
  const openProjectNow = useStable(openProject);
  const createProjectNow = useStable(createProject);
  return (
    <LeftRail {...rail} pages={pages} half={halves[0] ?? null} halves={halves} wholeScreen={wholeScreen}
      slotOwnerId={surface?.id ?? null}
      windowId={`${surface?.id ?? ""}/${project?.id ?? ""}/${wholeScreen ? "whole" : "norm"}`}
      settings={{ active: settingsOpen, open: openSettings }}
      workspace={{
        chats, agents, blocks, projects, projectsLoading,
        conversation: spoken ? JSON.stringify(spoken) : "",
        tasks: !!own.board, activeProjectId: project?.id ?? null,
        openProject: openProjectNow, createProject: createProjectNow,
      }} />
  );
}
