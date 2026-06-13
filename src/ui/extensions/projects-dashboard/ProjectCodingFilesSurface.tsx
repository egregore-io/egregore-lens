import { FolderTree } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { FileTreeNode } from "@/lib/types";
import {
  createExtensionStorage,
  FileTreePane,
  getProject,
  readWorkspaceTree,
  type ExtensionSurfaceRenderProps,
  type ProjectDetail,
  type ProjectResource,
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
  dispatchCodingEvent,
} from "./projectCodingEvents";

const codingStorage = createExtensionStorage("project-coding");
const repoChoiceKey = (sessionId: string) => `repo-choice:v1:${sessionId}`;

export function ProjectCodingFilesSurface({ pane }: ExtensionSurfaceRenderProps) {
  const projectId = stringParam(pane.params?.projectId);
  const sessionId = stringParam(pane.params?.sessionId);
  const [projectDetail, setProjectDetail] = useState<ProjectDetail | null>(null);
  const [selectedResourceId, setSelectedResourceId] = useState(() =>
    sessionId ? codingStorage.readText(repoChoiceKey(sessionId)) ?? "" : "",
  );
  const [resourceTree, setResourceTree] = useState<FileTreeNode | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const explorerBinding = useMemo(
    () =>
      sessionId
        ? {
            surfaceId: "project-coding-files-rail",
            sessionId,
            scaffoldKey: "file_manager",
            mode: "pinned-session" as const,
            direction: "bidirectional" as const,
          }
        : null,
    [sessionId],
  );
  const explorer = useExplorerSurfaceState(explorerBinding);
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
    readWorkspaceTree(selectedResourcePath, { maxDepth: 5, maxItems: 1500 })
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
  }, [selectedResource, selectedResourcePath]);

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
        sessionId,
      });
    },
    [explorer, selectedResourcePath, sessionId],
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
