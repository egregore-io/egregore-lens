import { FolderTree } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ScaffoldAssociation } from "@/ports";
import type { FileTreeNode } from "@/lib/types";
import {
  createExtensionStorage,
  FileTreePane,
  getProject,
  readWorkspaceTree,
  type ExtensionSurfaceRenderProps,
  type ProjectDetail,
  type ProjectResource,
  type WorkspaceTreeResult,
  useExplorerSurfaceState,
} from "@/ui/extensions/host";
import {
  codingPathWithinResource,
  codingRepoResources,
  codingResourceIsReadOnly,
  codingResourcePath,
  defaultCodingRepoResource,
} from "./projectCodingModel";
import {
  CODING_FILE_OPEN_EVENT,
  codingEventScopeFromContract,
  dispatchCodingEvent,
} from "./projectCodingEvents";

const codingStorage = createExtensionStorage("project-coding");
const repoChoiceKey = (sessionId: string) => `repo-choice:v1:${sessionId}`;

export function ProjectCodingFilesSurface({
  contract,
  pane,
}: ExtensionSurfaceRenderProps) {
  const surfaceParams = contract.params ?? pane.params ?? {};
  const projectId =
    (contract.capabilities.project.available
      ? stringParam(contract.capabilities.project.projectId)
      : undefined) ?? stringParam(surfaceParams.projectId);
  const sessionId =
    (contract.capabilities.session.available
      ? stringParam(contract.capabilities.session.sessionId)
      : undefined) ?? stringParam(surfaceParams.sessionId);
  const [projectDetail, setProjectDetail] = useState<ProjectDetail | null>(null);
  const [selectedResourceId, setSelectedResourceId] = useState(() =>
    sessionId ? codingStorage.readText(repoChoiceKey(sessionId)) ?? "" : "",
  );
  const [resourceTree, setResourceTree] = useState<FileTreeNode | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const readWorkspaceTreeFromContract =
    contract.capabilities.workspace.available
      ? contract.capabilities.workspace.readTree
      : undefined;
  const explorerAssociations = useMemo<readonly ScaffoldAssociation[] | null>(
    () =>
      sessionId
        ? [
            {
              type: "scaffold",
              sessionId,
              scaffoldKey: "file_manager",
              role: "context",
              direction: "bidirectional",
            },
          ]
        : null,
    [sessionId],
  );
  const explorer = useExplorerSurfaceState({
    associations: explorerAssociations,
    preferredScaffoldKey: "file_manager",
  });
  const repoResources = useMemo(
    () => codingRepoResources(projectDetail?.resources ?? []),
    [projectDetail?.resources],
  );
  const selectedResource = useMemo<ProjectResource | null>(
    () => defaultCodingRepoResource(repoResources, selectedResourceId),
    [repoResources, selectedResourceId],
  );
  const selectedResourcePath = codingResourcePath(selectedResource);
  const editorReadOnly = codingResourceIsReadOnly(selectedResource);
  const codingScope = useMemo(
    () =>
      codingEventScopeFromContract(contract, {
        projectId,
        resourceId: selectedResource?.id ?? null,
        sessionId,
      }),
    [contract, projectId, selectedResource?.id, sessionId],
  );

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    getProject(projectId)
      .then((detail) => {
        if (cancelled) return;
        const lastResourceId = sessionId
          ? codingStorage.readText(repoChoiceKey(sessionId))
          : null;
        const initialResourceId =
          defaultCodingRepoResource(detail.resources, lastResourceId)?.id ?? "";
        if (sessionId && initialResourceId) {
          codingStorage.writeText(repoChoiceKey(sessionId), initialResourceId);
        }
        setProjectDetail(detail);
        setSelectedResourceId(initialResourceId);
      })
      .catch((error) => {
        if (!cancelled) setStatus(errorMessage(error, "Could not load project."));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const refresh = () =>
      setSelectedResourceId(codingStorage.readText(repoChoiceKey(sessionId)) ?? "");
    refresh();
    return codingStorage.subscribe(repoChoiceKey(sessionId), refresh);
  }, [sessionId]);

  useEffect(() => {
    if (!selectedResource) {
      setResourceTree(null);
      setTreeLoading(false);
      setTreeError(null);
      return;
    }
    if (!selectedResourcePath) {
      setResourceTree(null);
      setTreeLoading(false);
      setTreeError("Selected repository resource has no local path.");
      return;
    }

    let cancelled = false;
    setTreeLoading(true);
    setTreeError(null);
    const readTree = readWorkspaceTreeFromContract
      ? (readWorkspaceTreeFromContract(selectedResourcePath, {
          maxDepth: 5,
          maxItems: 1500,
        }) as Promise<WorkspaceTreeResult>)
      : readWorkspaceTree(selectedResourcePath, {
          maxDepth: 5,
          maxItems: 1500,
        });
    readTree
      .then((result) => {
        if (cancelled) return;
        setResourceTree(result.root);
      })
      .catch((error) => {
        if (cancelled) return;
        setResourceTree(null);
        setTreeError(errorMessage(error, "Could not load repository tree."));
      })
      .finally(() => {
        if (!cancelled) setTreeLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [readWorkspaceTreeFromContract, selectedResource, selectedResourcePath]);

  const selectResource = useCallback(
    (resourceId: string) => {
      setSelectedResourceId(resourceId);
      setStatus("");
      if (sessionId && resourceId) {
        codingStorage.writeText(repoChoiceKey(sessionId), resourceId);
      }
    },
    [sessionId],
  );

  const openCodingFile = useCallback(
    async (node: FileTreeNode) => {
      if (node.is_dir || !node.path || !sessionId) return;
      if (!codingPathWithinResource(node.path, selectedResourcePath)) {
        setStatus("This file is outside the selected repository resource.");
        return;
      }
      setStatus("");
      await explorer.openFile(node);
      dispatchCodingEvent(CODING_FILE_OPEN_EVENT, {
        path: node.path,
        projectId,
        resourceId: selectedResource?.id ?? null,
        sessionId,
      }, codingScope);
    },
    [codingScope, explorer, projectId, selectedResource?.id, selectedResourcePath, sessionId],
  );

  return (
    <aside className="lens-project-coding-files">
      <PaneTitle
        icon={<FolderTree className="lens-projects-button-icon" />}
        label="Files"
      />
      <div className="lens-project-coding-repo-picker">
        <label className="lens-project-coding-label">
          <span>Repository</span>
          <select
            className="lens-project-coding-select"
            value={selectedResource?.id ?? ""}
            onChange={(event) => selectResource(event.target.value)}
          >
            {repoResources.length ? (
              repoResources.map((resource) => (
                <option key={resource.id} value={resource.id}>
                  {resource.label || resource.path || resource.uri}
                </option>
              ))
            ) : (
              <option value="">No repo resources</option>
            )}
          </select>
        </label>
        {selectedResource ? (
          <div className="lens-project-coding-resource">
            <strong>{selectedResource.label}</strong>
            <span className="lens-project-coding-truncate" title={selectedResourcePath}>
              {selectedResourcePath || "No local path"}
            </span>
            <span data-readonly={editorReadOnly ? "true" : "false"}>
              {editorReadOnly ? "read-only" : selectedResource.trust_level || "trusted"}
            </span>
          </div>
        ) : null}
      </div>
      {status ? (
        <div className="lens-project-coding-empty" data-tone="danger">
          {status}
        </div>
      ) : null}
      <div className="lens-project-coding-tree">
        <FileTreePane
          tree={resourceTree}
          loading={treeLoading}
          error={treeError}
          activePath={explorer.activePath}
          loadingLabel="Loading repository tree..."
          emptyLabel="No repository tree available."
          onOpenFile={(node) => {
            void openCodingFile(node);
          }}
        />
      </div>
    </aside>
  );
}

function PaneTitle({
  icon,
  label,
}: {
  icon: ReactNode;
  label: string;
}) {
  return (
    <div className="lens-project-coding-pane-title">
      {icon}
      <span>{label}</span>
    </div>
  );
}

function stringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
