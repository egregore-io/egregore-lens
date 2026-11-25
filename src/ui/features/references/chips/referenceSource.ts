// "Go to source" (Earl 2026-11-25: "rightclicking it then go to source
// should go to it"): where each kind lives.
// - ticket: its project's Action Board, the ticket shown in the right rail;
// - decision: its project's Decisions tab at that decision;
// - message: its channel or DM at that message (highlighted on arrival);
// - channel: the channel; agent: its lane (the plugin's own opener);
// - file: Files at that file.
// Never a bottom or side split of the surface it was clicked in.
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import {
  openReference,
  openScopedReference,
  type Reference,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import { readReferenceData } from "./referenceData";
import { aliasKey, aliasLoader, type AliasTarget } from "./referenceLoaders";

export type SourceTarget =
  | { kind: "ticket"; alias: string }
  | { kind: "decision"; alias: string }
  | { kind: "scoped"; reference: Reference; entry: ScopedReferenceEntry; scope: ReferenceScope | null }
  | { kind: "file"; path: string; line?: number };

type Navigator = { to(ref: ReturnType<typeof projectsDashboardViewRef>): void };
export type SourceContext = Readonly<{ layout?: LayoutPort; navigation?: Navigator }>;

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

/** Files, at that file. */
export function openFileInApp(path: string): void {
  requestPaneActivation(FILES_SURFACE_ID, { reveal: true });
  requestExplorerFileOpen(path);
}

/** The ticket's own record (the store's alias lookup, through the shared cache). */
async function ticketOf(alias: string): Promise<AliasTarget | null> {
  const key = aliasKey(alias);
  const known = readReferenceData<AliasTarget>(key);
  if (known?.status === "ready") return known.data;
  const state = await aliasLoader(alias, "task")(new AbortController().signal);
  return state.status === "ready" ? state.data : null;
}

export async function goToSource(target: SourceTarget, context: SourceContext): Promise<boolean> {
  await afterClosing();
  if (target.kind === "file") {
    openFileInApp(target.path);
    return true;
  }
  if (target.kind === "scoped") return openScopedReference(target.reference, target.entry, target.scope);
  if (target.kind === "decision") {
    return openReference({ kind: "decision", text: target.alias, value: target.alias, alias: target.alias }, context);
  }
  // A ticket: its project's Action Board, and the ticket in the right rail.
  const found = await ticketOf(target.alias);
  const projectId = found?.kind === "task" ? found.task.egregoreProjectId || null : null;
  if (projectId && context.navigation) {
    const view = projectsDashboardViewRef(projectId);
    if (view.kind === "extension-surface") {
      landing += 1;
      context.navigation.to({ ...view, params: { ...view.params, tab: "action-board", landing } });
    }
  }
  if (!context.layout) return Boolean(projectId && context.navigation);
  openTaskTab(context.layout, target.alias);
  return true;
}
