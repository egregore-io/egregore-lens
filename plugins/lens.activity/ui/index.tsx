import { useEffect, useState, type ComponentProps } from "react";
import type { LensPlugin, Params } from "@lens/plugin";
import { projectsDashboardViewRef, useNavigationOptional, useProjectsListReader } from "@/ui/extensions/host";
import { registerChangeOpener } from "@/plugin/changeOpenDoor";
import { ActivityTab } from "./ActivityTab";
import { CardStrip, RunningMark } from "./CardStrip";
import { ChangeDetailView } from "./ChangeDetailView";
import { ChangeDiffView } from "./ChangeDiffView";
import { createChangeRows } from "./changeRows";
import { ChangesTab } from "./ChangesTab";
import { ChangesWindow } from "./ChangesWindow";
import { CommitWindow, type CommitWindowEntry } from "./CommitWindow";
import { orderedFilesByDir } from "./changeDiffBridge";
import { createChangesStore } from "./changesStore";
import { createActivityStore } from "./store";
import "./activity.css";
import "./changes.css";
import "./changeDetail.css";
import "./commitWindow.css";

/** The place on the ticket gives which ticket it is, and a way to open a file or a Lens link. */
function placeOf(params: Params) {
  const { itemId, projectId, open } = params;
  return typeof itemId === "string" && itemId ? {
    itemId,
    projectId: typeof projectId === "string" ? projectId : null,
    open: typeof open === "function" ? open as (target: string, from?: Element | null) => boolean : null,
  } : null;
}

/** The name of a project, null until it is known. */
function useProjectName(projectId: string): string | null {
  const read = useProjectsListReader();
  const [known, setKnown] = useState<Readonly<{ id: string; name: string }> | null>(null);
  useEffect(() => {
    let shown = true;
    read?.().then(({ projects }) => {
      const project = projects.find(({ id }) => id === projectId);
      if (shown && project) setKnown({ id: projectId, name: project.name });
    }, () => {
      // The way back works without the name.
    });
    return () => { shown = false; };
  }, [projectId, read]);
  return known?.id === projectId ? known.name : null;
}

/** A change in a tab of its own. "Changes" leads to the list in the project's Control Center, wherever the tab was opened from. */
function ChangeDetailTab({ close, ...view }: Omit<ComponentProps<typeof ChangeDetailView>, "onBack"> & { close?: () => void }) {
  const navigation = useNavigationOptional();
  const toChanges = () => navigation?.to(projectsDashboardViewRef(view.projectId, { tab: "integration:lens.activity:changes", page: null }));
  const name = useProjectName(view.projectId);
  const above = navigation ? [
    { label: "Projects", open: () => navigation.to(projectsDashboardViewRef(null)) },
    { label: name ?? "Project", open: () => navigation.to(projectsDashboardViewRef(view.projectId)) },
  ] : undefined;
  return <ChangeDetailView {...view} above={above} onBack={navigation ? toChanges : close} />;
}

let unregisterChangeOpener: (() => void) | null = null;

const plugin: LensPlugin = {
  activate(ctx) {
    const store = createActivityStore(ctx);
    const changesStore = createChangesStore(ctx);
    const openChangeDetail = (projectId: string, change: { kind?: string; repoId: string; merged: boolean; oid: string; branch: string | null; title: string }) => {
      const isBranch = change.branch && (change.kind === "branch" || !change.merged);
      ctx.nav.openSurface(
        "change-detail",
        {
          projectId,
          repoId: change.repoId,
          ...(isBranch ? { branch: change.branch ?? "" } : { oid: change.oid }),
        },
        { title: change.title, asTab: true },
      );
    };
    unregisterChangeOpener?.();
    unregisterChangeOpener = registerChangeOpener((target) => {
      ctx.nav.openSurface(
        "change-detail",
        {
          projectId: target.projectId,
          repoId: target.repoId,
          ...(target.kind === "branch" ? { branch: target.target } : { oid: target.target }),
        },
        {
          title: target.kind === "branch" ? target.target : target.target.slice(0, 8),
          asTab: true,
        },
      );
      return true;
    });
    const openChangeDiff = (target: {
      projectId: string;
      repoId: string;
      oid: string | null;
      branch: string | null;
      filePath: string;
      changeKey: string;
      title: string;
    }) => {
      ctx.nav.openSurface(
        "change-diff",
        {
          projectId: target.projectId,
          repoId: target.repoId,
          ...(target.oid ? { oid: target.oid } : {}),
          ...(target.branch ? { branch: target.branch } : {}),
          filePath: target.filePath,
          changeKey: target.changeKey,
        },
        {
          title: target.title,
          regionAffinity: "right",
          placement: "tab",
        },
      );
    };
    ctx.surfaces.bind("ticket-activity", ({ params }) => {
      const place = placeOf(params);
      return (
        place && (
          <ActivityTab
            key={place.itemId}
            store={store}
            changesStore={changesStore}
            onOpenChange={(change, targetProjectId) => openChangeDetail(targetProjectId, change)}
            {...place}
          />
        )
      );
    });
    ctx.surfaces.bind("ticket-activity-mark", ({ params }) => {
      const place = placeOf(params);
      return place && <RunningMark store={store} itemId={place.itemId} />;
    });
    ctx.surfaces.bind("ticket-activity-card", ({ params }) => {
      const place = placeOf(params);
      return place && <CardStrip store={store} itemId={place.itemId} />;
    });
    ctx.surfaces.bind("commit-window", ({ params }) => {
      const projectId = typeof params.projectId === "string" ? params.projectId : "";
      const rawTarget = params.target as { sha?: unknown; repo?: unknown; projectId?: unknown } | undefined;
      const sha = typeof rawTarget?.sha === "string" ? rawTarget.sha : "";
      const rawCommits = Array.isArray(params.commits) ? (params.commits as CommitWindowEntry[]) : undefined;
      if (!sha && (!rawCommits || rawCommits.length === 0)) return null;
      const closeFn =
        typeof params.close === "function"
          ? (params.close as (options?: { restoreFocus?: boolean }) => void)
          : () => {};
      const openFn =
        typeof params.open === "function"
          ? (params.open as (target: string, from?: Element | null) => boolean)
          : null;
      return (
        <CommitWindow
          store={changesStore}
          projectId={projectId}
          target={{
            sha: sha || rawCommits?.[0]?.oid || "",
            repo: typeof rawTarget?.repo === "string" ? rawTarget.repo : null,
            projectId: typeof rawTarget?.projectId === "string" ? rawTarget.projectId : projectId || null,
          }}
          commits={rawCommits}
          overlayId={typeof params.overlayId === "string" ? params.overlayId : undefined}
          close={closeFn}
          open={openFn}
          onOpenChange={(targetProjectId, partOf) => openChangeDetail(targetProjectId, partOf)}
          onOpenDiff={(commit) => {
            const [first] = orderedFilesByDir(commit.files);
            if (!first) return;
            openChangeDiff({
              projectId: commit.projectId || projectId, repoId: commit.repoId, oid: commit.oid, branch: null,
              filePath: first.path, changeKey: `${commit.repoId}:commit:${commit.oid}`, title: first.name,
            });
          }}
        />
      );
    });
    ctx.surfaces.bind("change-detail", ({ params, updateParams, close }) => {
      const projectId = typeof params.projectId === "string" ? params.projectId : "";
      const repoId = typeof params.repoId === "string" ? params.repoId : "";
      const oid = typeof params.oid === "string" && params.oid ? params.oid : null;
      const branch = typeof params.branch === "string" && params.branch ? params.branch : null;
      const childOid = typeof params.childOid === "string" && params.childOid ? params.childOid : null;
      if (!projectId || !repoId || (!oid && !branch)) return null;
      return (
        <ChangeDetailTab
          key={`${projectId}:${repoId}:${oid ?? branch}`}
          store={changesStore}
          projectId={projectId}
          repoId={repoId}
          oid={oid}
          branch={branch}
          initialChildOid={childOid}
          close={close}
          onOpenDiff={openChangeDiff}
          onStateChange={(patch) => {
            updateParams({
              ...params,
              ...(patch.childOid !== undefined ? { childOid: patch.childOid ?? undefined } : {}),
            });
          }}
        />
      );
    });
    ctx.surfaces.bind("change-diff", ({ params, updateParams, close }) => {
      const projectId = typeof params.projectId === "string" ? params.projectId : "";
      const repoId = typeof params.repoId === "string" ? params.repoId : "";
      const oid = typeof params.oid === "string" && params.oid ? params.oid : null;
      const branch = typeof params.branch === "string" && params.branch ? params.branch : null;
      const filePath = typeof params.filePath === "string" ? params.filePath : "";
      const changeKey = typeof params.changeKey === "string" && params.changeKey ? params.changeKey : null;
      if (!projectId || !repoId || (!oid && !branch) || !filePath) return null;
      return (
        <ChangeDiffView
          key={`${projectId}:${repoId}:${oid ?? branch}`}
          store={changesStore}
          projectId={projectId}
          repoId={repoId}
          oid={oid}
          branch={branch}
          filePath={filePath}
          changeKey={changeKey}
          onClose={close}
          onFileChange={(nextPath, nextTitle) => {
            updateParams(
              {
                ...params,
                filePath: nextPath,
              },
              { title: nextTitle },
            );
          }}
        />
      );
    });
    ctx.surfaces.bind("changes", ({ params, updateParams }) => (
      <ChangesWindow
        store={changesStore}
        projectId={typeof params.projectId === "string" ? params.projectId : ""}
        changeKey={typeof params.changeKey === "string" ? params.changeKey : ""}
        onChoose={(projectId) => updateParams({ ...params, projectId })}
      />
    ));
    ctx.panePicker?.bind("changes", createChangeRows(changesStore));
    ctx.projectIntegrations.bind("changes", {
      Render: ({ projectId }) => (
        <ChangesTab
          key={projectId}
          store={changesStore}
          projectId={projectId}
          onOpenChange={(change) => {
            ctx.nav.openSurface(
              "change-detail",
              {
                projectId,
                repoId: change.repoId,
                ...(change.kind === "branch" && change.branch
                  ? { branch: change.branch }
                  : { oid: change.oid }),
              },
              { title: change.title, asTab: true },
            );
          }}
        />
      ),
      projectTabBadge: {
        getCount: (projectId) => changesStore.getWaitingForYouCount(projectId),
        subscribe: (projectId, listener) => changesStore.subscribe(projectId, listener),
      },
      open: () => ({ extensionId: "lens.activity", surfaceId: "change-detail", params: {} }),
    });
  },
  deactivate() {
    unregisterChangeOpener?.();
    unregisterChangeOpener = null;
  },
};
export default plugin;
