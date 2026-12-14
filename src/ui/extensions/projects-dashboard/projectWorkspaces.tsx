import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Folder, FolderGit2, Plus, X } from "lucide-react";
import { Button, Input, TooltipProvider } from "@/ui/design/primitives";
import type { ProjectDetail } from "@/ui/extensions/host";
import { OverviewWidgetFrame } from "./OverviewWidgetFrame";
import { CopyPathButton } from "./copyPathButton";
import { repoWorkspaceKey } from "./projectRepoReads";
import { RepoBranches } from "./repoBranches";

export type WorkspaceResource = ProjectDetail["resources"][number];

/**
 * What the host answered a folder link with (C44): a new row, the row that
 * already linked the same directory, or a refusal in the host's own words.
 */
export type FolderLinkOutcome =
  | Readonly<{ status: "linked" | "already_linked"; resourceId: string }>
  | Readonly<{ status: "refused"; reason: string }>;

/**
 * User-attached workspaces only. The backend also registers bookkeeping
 * folders (the project nerve center, every session's .internal) as
 * resources; same exclusion rule the backend uses.
 */
export function isWorkspaceResource(resource: WorkspaceResource): boolean {
  if (resource.kind !== "repo" && resource.kind !== "folder") return false;
  if (resource.role === "internal" || resource.role === "session_internal") {
    return false;
  }
  return resource.metadata?.lens_internal !== true;
}

/**
 * What the renderer can say about a typed path before asking the host: it
 * cannot see the disk, so existence, "is a directory" and repo detection
 * are the host's (projects.link_project_folder).
 */
export function folderPathProblem(raw: string): string | null {
  const text = raw.trim();
  if (!text) return "Enter a folder path.";
  if (!text.startsWith("/")) return "Use a full path, starting with /.";
  return null;
}

function comparablePath(path: string): string {
  const trimmed = path.trim();
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/** The workspace already linked at `path` as typed (the host also matches by real path). */
function linkedAt(workspaces: readonly WorkspaceResource[], path: string): WorkspaceResource | null {
  const wanted = comparablePath(path);
  return workspaces.find((workspace) => workspace.path && comparablePath(workspace.path) === wanted) ?? null;
}

function lastSegment(path: string): string {
  return path.replace(/\/+$/, "").split("/").filter(Boolean).pop() ?? "";
}

/** Only a read-only folder changes behaviour (Coding mode opens it read-only), so only it is marked. */
function isReadOnlyTrust(level: string): boolean {
  return /^(read[-_ ]?only|readonly|ro|untrusted)$/i.test(level);
}

/**
 * One linked repo or folder: its kind by icon (named), its name (never the
 * whole path: the path is in the copy button's tooltip), copy path, a
 * read-only mark when it applies, and detach: one row of the Folders widget.
 */
export function WorkspaceChip({
  workspace,
  onDetach,
}: {
  workspace: WorkspaceResource;
  onDetach(resourceId: string): void;
}) {
  const path = workspace.path || workspace.uri;
  const name = workspace.label || lastSegment(path) || "folder";
  const readOnly = isReadOnlyTrust(workspace.trust_level || "");
  const Icon = workspace.kind === "repo" ? FolderGit2 : Folder;
  return (
    <span className="lens-projects-repo-chip">
      <Icon
        role="img"
        aria-label={workspace.kind === "repo" ? "Repository" : "Folder"}
        className="lens-projects-repo-glyph"
      />
      <span className="lens-projects-repo-name" title={name}>{name}</span>
      {path ? <CopyPathButton path={path} name={name} /> : null}
      {readOnly ? (
        <span className="lens-projects-trust" data-trust="read-only">
          read-only
        </span>
      ) : null}
      <button
        type="button"
        className="lens-projects-repo-remove"
        title={`Detach ${workspace.label || "folder"}`}
        aria-label={`Detach ${workspace.label || "folder"} from the project`}
        onClick={() => onDetach(workspace.id)}
      >
        <X aria-hidden="true" className="lens-projects-button-icon" />
      </button>
    </span>
  );
}


/**
 * The inside of the Overview's Folders widget (C44): the project's linked
 * repos and folders, one row each, and "Link folder": a typed or pasted full
 * path (Enter links, Escape cancels) or Browse, both through the one host
 * link. The widget frame draws the heading and the count.
 */
export function ProjectReposPanel({
  workspaces: linkedWorkspaces,
  onBrowse,
  onDetach,
  onLinkPath,
  control,
  showEmptyLinkLabel = false,
}: {
  control?: ReactNode;
  workspaces: readonly WorkspaceResource[] | null;
  /** Keep the action discoverable even when the default Overview has no folders. */
  showEmptyLinkLabel?: boolean;
  /** The native folder dialog, then the same link; null when nothing was picked. */
  onBrowse(): Promise<FolderLinkOutcome | null>;
  onDetach(resourceId: string): void;
  onLinkPath(path: string): Promise<FolderLinkOutcome>;
}) {
  const workspaces = linkedWorkspaces ?? [];
  const linkedKey = repoWorkspaceKey(workspaces);
  const baseId = useId();
  const errorId = `${baseId}-error`;
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const linkButtonRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const returnFocus = useRef(false);

  useEffect(() => {
    if (open) inputRef.current?.focus();
    else if (returnFocus.current) {
      returnFocus.current = false;
      linkButtonRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (highlighted) rowRefs.current.get(highlighted)?.focus();
  }, [highlighted]);

  const close = () => {
    returnFocus.current = true;
    setOpen(false);
    setPath("");
    setProblem(null);
  };

  const showExisting = (resourceId: string) => {
    const existing = workspaces.find((workspace) => workspace.id === resourceId);
    setHighlighted(resourceId);
    setNotice(`Already linked: ${existing?.label || existing?.path || "this folder"}`);
  };

  const settle = (outcome: FolderLinkOutcome | null) => {
    if (!outcome) return;
    if (outcome.status === "refused") {
      setProblem(outcome.reason);
      return;
    }
    if (outcome.status === "already_linked") {
      showExisting(outcome.resourceId);
      return;
    }
    setHighlighted(outcome.resourceId);
    setNotice("");
    close();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const local = folderPathProblem(path);
    if (local) {
      setProblem(local);
      return;
    }
    const existing = linkedAt(workspaces, path);
    if (existing) {
      setProblem(null);
      showExisting(existing.id);
      return;
    }
    setProblem(null);
    setBusy(true);
    try {
      settle(await onLinkPath(path.trim()));
    } finally {
      setBusy(false);
    }
  };

  const browse = async () => {
    if (busy) return;
    setProblem(null);
    setBusy(true);
    try {
      settle(await onBrowse());
    } finally {
      setBusy(false);
    }
  };

  const empty = workspaces.length === 0;
  const collapsed = empty && !open;
  const emptyMessage = linkedWorkspaces ? "No folders linked." : "Folder data unavailable.";
  const showLinkLabel = !empty || showEmptyLinkLabel;
  const linkButton = (
    <Button
      ref={linkButtonRef}
      size={showLinkLabel ? "xs" : "icon-xs"}
      aria-label="Link folder"
      title="Link a folder: a repo, docs or media"
      variant="ghost"
      className="lens-projects-repos-link"
      onClick={() => {
        setNotice("");
        setOpen(true);
      }}
    >
      <Plus aria-hidden="true" className="lens-projects-button-icon" />
      {showLinkLabel && "Link folder"}
    </Button>
  );
  return (
    <TooltipProvider>
      <OverviewWidgetFrame
        widgetId="repos"
        title="Folders"
        count={linkedWorkspaces
          ? { text: String(workspaces.length), name: `${workspaces.length} linked` }
          : { text: "—", name: "Folders unavailable" }}
        emptyMessage={collapsed ? emptyMessage : undefined}
        controls={collapsed ? <>{linkButton}{control}</> : control}
      >
        <div className="lens-projects-repos">
          {!empty ? (
            <ul className="lens-projects-repo-list" aria-label="Linked folders">
              {workspaces.map((workspace) => (
                <li
                  key={workspace.id}
                  ref={(node) => {
                    if (node) rowRefs.current.set(workspace.id, node);
                    else rowRefs.current.delete(workspace.id);
                  }}
                  tabIndex={-1}
                  data-highlight={highlighted === workspace.id || undefined}
                >
                  <WorkspaceChip workspace={workspace} onDetach={onDetach} />
                  {/* C44 repo branches (repoBranches.tsx): a linked repo's branches and owners. */}
                  <RepoBranches workspace={workspace} linkedKey={linkedKey} workspaces={workspaces} onLinkPath={onLinkPath} />
                </li>
              ))}
            </ul>
          ) : null}
          <p className="lens-projects-repos-notice" role="status">
            {notice}
          </p>
          {open ? (
            <form
              className="lens-projects-repos-form"
              aria-label="Link a folder"
              onSubmit={(event) => void submit(event)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.defaultPrevented) return;
                event.preventDefault();
                close();
              }}
            >
              <Input
                ref={inputRef}
                aria-label="Folder path"
                aria-invalid={problem ? true : undefined}
                aria-describedby={problem ? errorId : undefined}
                placeholder="/absolute/path/to/folder"
                spellCheck={false}
                autoComplete="off"
                value={path}
                onChange={(event) => {
                  setPath(event.target.value);
                  setProblem(null);
                }}
              />
              <div className="lens-projects-repos-form-actions">
                <Button size="xs" type="submit" disabled={busy}>
                  Link
                </Button>
                <Button size="xs" variant="ghost" type="button" disabled={busy} onClick={() => void browse()}>
                  Browse…
                </Button>
                <Button size="xs" variant="ghost" type="button" onClick={close}>
                  Cancel
                </Button>
              </div>
              {problem ? (
                <p className="lens-projects-repos-error" id={errorId} role="alert">
                  {problem}
                </p>
              ) : null}
            </form>
          ) : linkButton}
        </div>
      </OverviewWidgetFrame>
    </TooltipProvider>
  );
}
