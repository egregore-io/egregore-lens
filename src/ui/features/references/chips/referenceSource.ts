// The destination named by the chip menu and its peek.
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import type { LensRuntimeContract } from "@/runtime";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import {
  scopedReferenceStyle,
  openScopedReference,
  type Reference,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import type { DiscussionReference } from "./discussionReference";
import { openDiscussionReference } from "../openDiscussionReference";
import { readReferenceData } from "./referenceData";
import { aliasKey, aliasLoader, type AliasTarget } from "./referenceLoaders";
import { mockupEntryPath } from "@/ui/features/mockups/mockupPaths";
import { openMockupInPane } from "@/ui/workbench/routing/openMockup";

export type SourceTarget =
  | { kind: "discussion"; written: string; expected?: DiscussionReference }
  | { kind: "ticket"; alias: string }
  | { kind: "decision"; alias: string }
  | { kind: "scoped"; reference: Reference; entry: ScopedReferenceEntry; scope: ReferenceScope | null }
  | { kind: "file"; path: string; line?: number; fromChat?: boolean; sourceAgent?: string | null };

type Navigator = { to(ref: ReturnType<typeof projectsDashboardViewRef>): void };
export type SourceContext = Readonly<{
  layout?: LayoutPort;
  navigation?: Navigator;
  runtime?: LensRuntimeContract | null;
}>;

let landing = 0;

/**
 * The menu or peek that asked is still closing: it hands focus back to the
 * chip, inside the surface it was clicked in (an agent's lane in the centre),
 * and that pane takes the centre back. Navigating before that settles moved
 * only the left sidebar on the first try (hand check 2026-11-25). Wait one
 * frame and a task, then go.
 */
function afterClosing(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== "function") {
      setTimeout(resolve, 0);
      return;
    }
    requestAnimationFrame(() => setTimeout(resolve, 0));
  });
}

function findExistingFilesSurfaceId(state: LayoutPort["state"]): string | undefined {
  const floatingFiles = state.floating.find(
    (overlay) => state.surfaces[overlay.ref.surfaceId]?.kind === "files",
  );
  if (floatingFiles) return floatingFiles.ref.surfaceId;
  for (const regionId of ["right", "main", "bottom"] as const) {
    const region = state.regions[regionId];
    if (region.mode !== "open" || !region.tree) continue;
    const filesId = surfaceIdsInTree(region.tree).find(
      (id) => state.surfaces[id]?.kind === "files",
    );
    if (filesId) return filesId;
  }
  const rightPrev = state.regions.right.previousTree;
  if (rightPrev) {
    const filesId = surfaceIdsInTree(rightPrev).find(
      (id) => state.surfaces[id]?.kind === "files",
    );
    if (filesId) return filesId;
  }
  return undefined;
}

/** Files, revealed through canonical pane activation, at that file. */
export function openFileInApp(path: string, layout?: Pick<LayoutPort, "state"> | null): void {
  // A mock-up opens in the Mock-ups pane, never as a page in a browser (C47).
  const mockup = mockupEntryPath(path);
  if (mockup) {
    openMockupInPane(mockup);
    return;
  }
  const activatedSurfaceId = requestPaneActivation(FILES_SURFACE_ID, { reveal: true, filesMode: "edit" });
  const targetSurfaceId =
    activatedSurfaceId ??
    (layout ? findExistingFilesSurfaceId(layout.state) : undefined);
  if (targetSurfaceId) {
    requestExplorerFileOpen(path, { targetSurfaceId });
  } else {
    requestExplorerFileOpen(path);
  }
}

export function sourceLabel(target: SourceTarget): string {
  if (target.kind === "discussion") return "Open discussion";
  if (target.kind === "file") return "Open file";
  if (target.kind !== "scoped") return "Go to board";
  const style = scopedReferenceStyle(target.reference.kind);
  return style === "agent" ? "Open chat" : style === "channel" ? "Open channel" : "Go to conversation";
}

async function boardRecord(
  alias: string,
  kind: "task" | "decision",
  runtime?: LensRuntimeContract | null,
): Promise<AliasTarget | null> {
  const key = aliasKey(alias);
  const known = readReferenceData<AliasTarget>(key);
  if (known?.status === "ready") return known.data;
  const state = await aliasLoader(alias, kind, runtime ?? null)(new AbortController().signal);
  return state.status === "ready" ? state.data : null;
}

export async function goToSource(target: SourceTarget, context: SourceContext): Promise<boolean> {
  await afterClosing();
  if (target.kind === "discussion") {
    return context.layout
      ? openDiscussionReference(target.written, context.layout, target.expected, context.runtime)
      : false;
  }
  if (target.kind === "file") {
    if (target.fromChat) return openChatFileInRail(target.path, { sourceAgent: target.sourceAgent });
    openFileInApp(target.path, context.layout);
    return true;
  }
  if (target.kind === "scoped") return openScopedReference(target.reference, target.entry, target.scope);
  const record = await boardRecord(target.alias, target.kind === "ticket" ? "task" : "decision", context.runtime);
  if (!record || !context.navigation) return false;
  const task = record.kind === "task" && target.kind === "ticket" && record.task.ref === target.alias ? record.task : null;
  const decision = record.kind === "decision" && target.kind === "decision" && record.decision.ref === target.alias ? record.decision : null;
  const projectId = task?.egregoreProjectId || decision?.project_id;
  if (projectId) {
    const view = projectsDashboardViewRef(projectId);
    if (view.kind !== "extension-surface") return false;
    context.navigation.to({
      ...view,
      params: { ...view.params, tab: "action-board", ...(decision ? { decisionRef: target.alias } : !context.layout && task ? { taskId: task.id } : {}), landing: ++landing },
    });
    if (task && context.layout) openTaskTab(context.layout, target.alias);
    return true;
  }
  if (!task) return false;
  context.navigation.to({
    kind: "extension-surface",
    extensionId: "lens.action-board",
    extensionSurfaceId: "action-board",
    params: { taskRef: target.alias },
  });
  return true;
}
