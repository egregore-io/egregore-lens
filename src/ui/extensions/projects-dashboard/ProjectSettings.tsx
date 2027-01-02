import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { ChevronDown, Compass, Folder, GitMerge, KanbanSquare, Network, Plus, Upload, X } from "lucide-react";
import { fileNameOf } from "@/files/paths";
import type { Project, ProjectAssetData, ProjectAssetSlot, ProjectDetail, ProjectRuntimeLink } from "@/runtime/types/projects";
import type { ProjectGitStatus } from "@/runtime/implementations/projectDocs";
import {
  clearProjectAsset,
  currentActionItemsVisit,
  getProject,
  listJiraProjectLinks,
  openSettingsLink,
  readProjectAsset,
  readProjectGitStatus,
  readTeamRoles,
  saveProjectAsset,
  updateProject,
} from "@/ui/extensions/host";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/ui/design/primitives";
import { ProjectWidgetManagerContext } from "@/ui/design/primitives/projectWidgetSlots";
import { OneOf, OnOff, RowButton, RowGroup, SettingLine, TextField } from "@/ui/design/patterns/settingRows";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { COVERS, ProjectLandscape, coverIndex } from "@/ui/design/ProjectLandscape";
import { DecoProjectCover } from "@/ui/design/DecoProjectCover";
import { PROJECT_ICONS, projectIconForValue } from "@/ui/design/projectIcons";
import type { ActiveProjectDashboardTab, ProjectIntegrationTabEntry } from "./projectDashboardTabs";
import type { TeamTicket } from "./team/teamModel";
import { ProjectTeam } from "./team/ProjectTeam";
import { ProjectManagerControl } from "./ProjectManagerControl";
import { ProjectSettingsTeam } from "./ProjectSettingsTeam";
import { CopyPathButton } from "./copyPathButton";
import {
  folderPathProblem,
  isWorkspaceResource,
  type FolderLinkOutcome,
  type WorkspaceResource,
} from "./projectWorkspaces";
import { SettingsPanelFigure, type SettingsPanelKind } from "./ProjectSettingsFigures";
import {
  DEFAULT_PROJECT_COLOR,
  PROJECT_COLOR_SWATCHES,
  hexToHsv,
  hsvToHex,
  isValidHexColor,
  normalizeHexColor,
  projectThemeSummary,
} from "./projectSettingsPalette";
import "./projectWorkspace.css";
import "./project-sections.css";
import "./projectSettings.css";

/** Settings deep-link target owned by the Action Board plugin. */
const JIRA_ROUTING_PAGE = "plugin:lens.action-board:jira-routing";

const MAX_COVER_BYTES = 2 * 1024 * 1024;
const MAX_ICON_BYTES = 256 * 1024;

const QUIET_DAY_OPTIONS = [
  { value: "1", label: "1 day" },
  { value: "2", label: "2 days" },
  { value: "3", label: "3 days" },
  { value: "5", label: "5 days" },
  { value: "7", label: "7 days" },
  { value: "14", label: "14 days" },
  { value: "30", label: "30 days" },
] as const;

function isReadOnlyTrust(level: string | undefined): boolean {
  return /^(read[-_ ]?only|readonly|ro|untrusted)$/i.test(level || "");
}

export function buildProfile(project: Project) {
  const value = project.metadata?.buildProfile;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readCustomAssetRef(metadata: Record<string, unknown> | undefined, key: "customCover" | "customIcon") {
  const raw = metadata?.[key];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const file = typeof record.file === "string" ? record.file.trim() : "";
  const sha256 = typeof record.sha256 === "string" ? record.sha256.trim() : "";
  const mime = typeof record.mime === "string" ? record.mime.trim() : "";
  return file && sha256 ? { file, sha256, mime } : null;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the chosen file."));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function humanSaveError(err: unknown, fallback: string): string {
  const text = err instanceof Error ? err.message : String(err ?? "");
  const clean = text.trim();
  if (!clean || /internal|traceback|sqlite|enoent/i.test(clean)) return fallback;
  return clean;
}

function ConnectionsProjectManagerRow({
  links,
  onManage,
}: {
  links?: readonly ProjectRuntimeLink[];
  onManage?: () => void;
}) {
  const manager = useContext(ProjectWidgetManagerContext);
  if (!manager) return null;
  const activeLink = manager.linkId ? (links ?? []).find((l) => l.id === manager.linkId) : null;
  const activeLabel =
    typeof activeLink?.metadata?.label === "string" && activeLink.metadata.label.trim()
      ? activeLink.metadata.label.trim()
      : activeLink
        ? "Assigned agent"
        : null;
  const items = Array.from(manager.menuItems.entries());
  if (!manager.status && !activeLabel && items.length === 0) return null;
  return (
    <SettingLine
      lead={<Compass aria-hidden="true" />}
      label="Project manager"
      hint={activeLabel ? `${activeLabel} leads this project` : "None chosen"}
    >
      {items.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <RowButton>
              <span>{activeLabel ?? "Choose"}</span>
              <ChevronDown aria-hidden="true" />
            </RowButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {items.map(([id, element]) => (
              <span key={id}>{element}</span>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : activeLabel ? (
        manager.status ?? <RowButton onClick={onManage}>{activeLabel}</RowButton>
      ) : onManage ? (
        <RowButton onClick={onManage}>Choose</RowButton>
      ) : null}
    </SettingLine>
  );
}

export function ProjectSettings({
  defaultCover,
  detail,
  entries,
  board,
  go,
  onSaved,
  onThemes,
  folders,
  onBrowseFolder,
  onDetachFolder,
  onLinkFolder,
  onOpenFolder,
  tickets,
  openTicket,
}: {
  onThemes?(): void;
  /** The project's board tickets for the Team page's Work tab; null when the board is unavailable. */
  tickets?: readonly TeamTicket[] | null;
  openTicket?(id: string): void;
  folders?: ReactNode;
  onBrowseFolder?(): Promise<FolderLinkOutcome | null>;
  onDetachFolder?(resourceId: string): void;
  onLinkFolder?(path: string): Promise<FolderLinkOutcome>;
  onOpenFolder?(workspace: WorkspaceResource): void;
  defaultCover?: string;
  detail: ProjectDetail;
  entries: readonly ProjectIntegrationTabEntry[];
  board: boolean;
  go(tab: ActiveProjectDashboardTab): void;
  onSaved(project: Project): void;
  children?: ReactNode;
}) {
  const project = detail.project;
  const deco = useThemeScopeProps()["data-pc-design"] === "deco";

  const [openPanel, setOpenPanel] = useState<SettingsPanelKind>("general");
  const [teamRosterOpen, setTeamRosterOpen] = useState(false);

  // Live optimistic local values for General fields.
  const [nameDraft, setNameDraft] = useState(project.name);
  const [purposeDraft, setPurposeDraft] = useState(project.purpose ?? "");
  const [color, setColor] = useState(() => normalizeHexColor(project.color));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [hexDraft, setHexDraft] = useState(() => normalizeHexColor(project.color));
  const [cover, setCover] = useState(() => String(project.metadata?.cover ?? ""));
  const [icon, setIcon] = useState(() => project.icon ?? "");
  const [confirmArchive, setConfirmArchive] = useState(false);

  const [customCover, setCustomCover] = useState<ProjectAssetData | null>(null);
  const [customIcon, setCustomIcon] = useState<ProjectAssetData | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [teamMemberId, setTeamMemberId] = useState<string | null>(null);
  const [teamMemberTab, setTeamMemberTab] = useState<"role" | "access" | "work" | undefined>(undefined);
  const [activeRoleCount, setActiveRoleCount] = useState<number | null>(null);
  const [jiraProjectLabel, setJiraProjectLabel] = useState<string | null>(null);
  const [gitStatus, setGitStatus] = useState<ProjectGitStatus | null>(null);

  // Inline folder linking state
  const [linkingFolder, setLinkingFolder] = useState(false);
  const [folderPathDraft, setFolderPathDraft] = useState("");
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderMessage, setFolderMessage] = useState<{ text: string; bad?: boolean } | null>(null);

  // Fence all writes to the visit and project this view opened on.
  const visitRef = useRef(currentActionItemsVisit());
  const projectIdRef = useRef(project.id);
  const prevProjectIdRef = useRef(project.id);
  const latestProjectRef = useRef(project);
  const acknowledgedProjectRef = useRef<Record<string, Project>>({ [project.id]: project });
  const nameDirtyRef = useRef(false);
  const purposeDirtyRef = useRef(false);
  const nameEditSeqRef = useRef(0);
  const purposeEditSeqRef = useRef(0);
  const namePendingCountRef = useRef(0);
  const purposePendingCountRef = useRef(0);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);
  const nameEscapedRef = useRef(false);
  const purposeEscapedRef = useRef(false);
  const ownColorBtnRef = useRef<HTMLButtonElement>(null);
  const archiveBtnRef = useRef<HTMLButtonElement>(null);
  const linkFolderBtnRef = useRef<HTMLButtonElement>(null);
  const panelTitleRef = useRef<HTMLHeadingElement>(null);
  const focusPanelTitleRef = useRef(false);
  const focusArchiveBtnRef = useRef(false);
  const focusLinkFolderBtnRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!focusPanelTitleRef.current) return;
    focusPanelTitleRef.current = false;
    panelTitleRef.current?.focus({ preventScroll: true });
  }, [openPanel]);

  useEffect(() => {
    if (confirmArchive || !focusArchiveBtnRef.current) return;
    focusArchiveBtnRef.current = false;
    archiveBtnRef.current?.focus();
  }, [confirmArchive]);

  useEffect(() => {
    if (linkingFolder || !focusLinkFolderBtnRef.current) return;
    focusLinkFolderBtnRef.current = false;
    linkFolderBtnRef.current?.focus();
  }, [linkingFolder]);

  // Synchronize local fields when the project prop refreshes from external events,
  // never clobbering unsaved Name or Purpose edits on the same project.
  useEffect(() => {
    const switched = prevProjectIdRef.current !== project.id;
    prevProjectIdRef.current = project.id;
    projectIdRef.current = project.id;
    latestProjectRef.current = project;
    const prevAck = acknowledgedProjectRef.current[project.id];
    if (!prevAck || (project.updated_at ?? 0) >= (prevAck.updated_at ?? 0)) {
      acknowledgedProjectRef.current[project.id] = project;
    }
    if (switched) {
      nameEditSeqRef.current += 1;
      purposeEditSeqRef.current += 1;
      namePendingCountRef.current = 0;
      purposePendingCountRef.current = 0;
      nameDirtyRef.current = false;
      purposeDirtyRef.current = false;
      setNameDraft(project.name);
      setPurposeDraft(project.purpose ?? "");
    } else {
      if (!nameDirtyRef.current) setNameDraft(project.name);
      if (!purposeDirtyRef.current) setPurposeDraft(project.purpose ?? "");
    }
    const nextColor = normalizeHexColor(project.color);
    setColor(nextColor);
    setHexDraft(nextColor);
    setCover(String(project.metadata?.cover ?? ""));
    setIcon(project.icon ?? "");
  }, [project]);

  const historyEnabled = project.metadata?.historyEnabled !== false;

  const refreshGitStatus = useCallback(
    (targetId: string) => {
      if (typeof readProjectGitStatus !== "function") return;
      void Promise.resolve()
        .then(() => readProjectGitStatus(targetId))
        .then((status) => {
          if (mountedRef.current && projectIdRef.current === targetId) {
            setGitStatus(status);
          }
        })
        .catch(() => {
          if (mountedRef.current && projectIdRef.current === targetId) {
            setGitStatus(null);
          }
        });
    },
    [],
  );

  useEffect(() => {
    setGitStatus(null);
    refreshGitStatus(project.id);
  }, [project.id, historyEnabled, refreshGitStatus]);
  const coverRef = readCustomAssetRef(project.metadata, "customCover");
  const iconRef = readCustomAssetRef(project.metadata, "customIcon");

  useEffect(() => {
    let active = true;
    if (!coverRef) {
      setCustomCover(null);
    } else if (typeof readProjectAsset === "function") {
      void readProjectAsset(project.id, "cover")
        .then((asset) => {
          if (active && projectIdRef.current === project.id) setCustomCover(asset);
        })
        .catch(() => {
          if (active) setCustomCover(null);
        });
    }
    return () => {
      active = false;
    };
  }, [project.id, coverRef?.file, coverRef?.sha256]);

  useEffect(() => {
    let active = true;
    setActiveRoleCount(null);
    if (typeof readTeamRoles === "function") {
      void Promise.resolve()
        .then(() => readTeamRoles(project.id))
        .then((doc) => {
          if (active && doc && projectIdRef.current === project.id) {
            setActiveRoleCount(doc.resolvedRoles.length);
          }
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [project.id]);

  useEffect(() => {
    let active = true;
    setJiraProjectLabel(null);
    if (!board || typeof listJiraProjectLinks !== "function") return;
    void Promise.resolve()
      .then(() => listJiraProjectLinks())
      .then((res) => {
        if (!active || !res?.ok || !Array.isArray(res.links) || projectIdRef.current !== project.id) return;
        const match = res.links.find((row) => row.projectId === project.id);
        if (match && (match.jiraProjectName || match.jiraProjectKey)) {
          setJiraProjectLabel(
            match.jiraProjectName && match.jiraProjectKey && match.jiraProjectName !== match.jiraProjectKey
              ? `${match.jiraProjectName} (${match.jiraProjectKey})`
              : match.jiraProjectName || match.jiraProjectKey || null,
          );
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [board, project.id]);

  useEffect(() => {
    let active = true;
    if (!iconRef) {
      setCustomIcon(null);
    } else if (typeof readProjectAsset === "function") {
      void readProjectAsset(project.id, "icon")
        .then((asset) => {
          if (active && projectIdRef.current === project.id) setCustomIcon(asset);
        })
        .catch(() => {
          if (active) setCustomIcon(null);
        });
    }
    return () => {
      active = false;
    };
  }, [project.id, iconRef?.file, iconRef?.sha256]);

  const isStillActive = useCallback(
    (targetId: string) =>
      mountedRef.current && projectIdRef.current === targetId && visitRef.current === currentActionItemsVisit(),
    [],
  );

  /** Serialize every write against the latest confirmed project revision and metadata. */
  const enqueueWrite = useCallback(
    (work: (current: Project) => Promise<void>, options?: { persistOnNavigate?: boolean }) => {
      const targetId = projectIdRef.current;
      const snapshot = acknowledgedProjectRef.current[targetId] ?? latestProjectRef.current;
      const persistOnNavigate = Boolean(options?.persistOnNavigate);
      const run = writeQueueRef.current.then(async () => {
        if (!persistOnNavigate && !isStillActive(targetId)) return;
        const known =
          acknowledgedProjectRef.current[targetId] ??
          (projectIdRef.current === targetId ? latestProjectRef.current : snapshot);
        if (isStillActive(targetId)) setBusy(true);
        try {
          await work(known);
        } finally {
          if (isStillActive(targetId)) setBusy(false);
        }
      });
      writeQueueRef.current = run.catch(() => {});
      return run;
    },
    [isStillActive],
  );

  const patchProject = useCallback(
    (
      buildPatch: (latest: Project) => Parameters<typeof updateProject>[1] | null,
      successNote?: string,
      options?: { persistOnNavigate?: boolean; onCommitted?: () => void; onSettled?: () => void },
    ) =>
      enqueueWrite(
        async (known) => {
          const targetId = known.id;
          const persistOnNavigate = Boolean(options?.persistOnNavigate);
          try {
            const fetched = (await getProject(targetId)).project;
            if (!persistOnNavigate && !isStillActive(targetId)) return;
            if (fetched.id !== targetId || fetched.updated_at !== known.updated_at) {
              if (isStillActive(targetId)) {
                setNotice({ text: "Project changed. Reopen Settings before saving.", bad: true });
              }
              return;
            }
            const patch = buildPatch(fetched);
            if (!patch || !Object.keys(patch).length) {
              options?.onCommitted?.();
              return;
            }
            if (patch.metadata) {
              patch.expected_metadata = fetched.metadata ?? {};
              patch.expected_status_revision = fetched.status_revision;
            }
            const updated = await updateProject(targetId, patch);
            if (updated.id !== targetId) return;
            acknowledgedProjectRef.current[targetId] = updated;
            options?.onCommitted?.();
            if (!isStillActive(targetId)) return;
            latestProjectRef.current = updated;
            onSaved(updated);
            setNotice(successNote ? { text: successNote } : null);
          } catch (err) {
            if (!isStillActive(targetId)) return;
            setNotice({ text: humanSaveError(err, "Could not save this project."), bad: true });
          } finally {
            options?.onSettled?.();
          }
        },
        { persistOnNavigate: options?.persistOnNavigate },
      ),
    [enqueueWrite, isStillActive, onSaved],
  );

  const commitName = () => {
    if (nameEscapedRef.current) {
      nameEscapedRef.current = false;
      return;
    }
    const trimmed = nameDraft.trim();
    const capturedProjectId = projectIdRef.current;
    const capturedSeq = nameEditSeqRef.current;
    if (!trimmed) {
      nameEditSeqRef.current += 1;
      nameDirtyRef.current = false;
      setNotice({ text: "Enter a project name.", bad: true });
      setNameDraft(latestProjectRef.current.name);
      return;
    }
    if (namePendingCountRef.current === 0 && trimmed === latestProjectRef.current.name) {
      nameDirtyRef.current = false;
      return;
    }
    namePendingCountRef.current += 1;
    void patchProject(
      (latest) => (trimmed !== latest.name ? { name: trimmed } : null),
      undefined,
      {
        persistOnNavigate: true,
        onCommitted: () => {
          if (projectIdRef.current === capturedProjectId && nameEditSeqRef.current === capturedSeq) {
            nameDirtyRef.current = false;
          }
        },
        onSettled: () => {
          if (projectIdRef.current === capturedProjectId) {
            namePendingCountRef.current = Math.max(0, namePendingCountRef.current - 1);
          }
        },
      },
    );
  };

  const commitPurpose = () => {
    if (purposeEscapedRef.current) {
      purposeEscapedRef.current = false;
      return;
    }
    const trimmed = purposeDraft.trim();
    const capturedProjectId = projectIdRef.current;
    const capturedSeq = purposeEditSeqRef.current;
    if (purposePendingCountRef.current === 0 && trimmed === (latestProjectRef.current.purpose ?? "")) {
      purposeDirtyRef.current = false;
      return;
    }
    purposePendingCountRef.current += 1;
    void patchProject(
      (latest) => (trimmed !== (latest.purpose ?? "") ? { purpose: trimmed } : null),
      undefined,
      {
        persistOnNavigate: true,
        onCommitted: () => {
          if (projectIdRef.current === capturedProjectId && purposeEditSeqRef.current === capturedSeq) {
            purposeDirtyRef.current = false;
          }
        },
        onSettled: () => {
          if (projectIdRef.current === capturedProjectId) {
            purposePendingCountRef.current = Math.max(0, purposePendingCountRef.current - 1);
          }
        },
      },
    );
  };

  const commitColor = useCallback(
    (nextHex: string) => {
      const normalized = normalizeHexColor(nextHex);
      setColor(normalized);
      setHexDraft(normalized);
      if (normalized === normalizeHexColor(latestProjectRef.current.color) && latestProjectRef.current.color) return;
      void patchProject((latest) => (normalized !== (latest.color ?? "") ? { color: normalized } : null));
    },
    [patchProject],
  );

  const selectCover = (name: string) => {
    setCover(name);
    setCustomCover(null);
    void enqueueWrite(async (known) => {
      const targetId = known.id;
      try {
        let base = (await getProject(targetId)).project;
        if (!isStillActive(targetId)) return;
        if (base.id !== targetId || base.updated_at !== known.updated_at) {
          setNotice({ text: "Project changed. Reopen Settings before saving.", bad: true });
          return;
        }
        if (readCustomAssetRef(base.metadata, "customCover") && typeof clearProjectAsset === "function") {
          base = await clearProjectAsset(targetId, "cover", {
            expected_metadata: base.metadata ?? {},
            expected_status_revision: base.status_revision,
          });
          if (base.id !== targetId) return;
          acknowledgedProjectRef.current[targetId] = base;
          if (!isStillActive(targetId)) return;
          latestProjectRef.current = base;
        }
        const nextMetadata = { ...(base.metadata ?? {}) };
        delete nextMetadata.customCover;
        if (name) nextMetadata.cover = name;
        else delete nextMetadata.cover;
        const updated = await updateProject(targetId, {
          metadata: nextMetadata,
          expected_metadata: base.metadata ?? {},
          expected_status_revision: base.status_revision,
        });
        if (updated.id !== targetId) return;
        acknowledgedProjectRef.current[targetId] = updated;
        if (!isStillActive(targetId)) return;
        latestProjectRef.current = updated;
        onSaved(updated);
        setNotice(null);
      } catch (err) {
        if (!isStillActive(targetId)) return;
        setNotice({ text: humanSaveError(err, "Could not update the cover."), bad: true });
      }
    });
  };

  const selectIcon = (value: string) => {
    setIcon(value);
    setCustomIcon(null);
    void enqueueWrite(async (known) => {
      const targetId = known.id;
      try {
        let base = (await getProject(targetId)).project;
        if (!isStillActive(targetId)) return;
        if (base.id !== targetId || base.updated_at !== known.updated_at) {
          setNotice({ text: "Project changed. Reopen Settings before saving.", bad: true });
          return;
        }
        if (readCustomAssetRef(base.metadata, "customIcon") && typeof clearProjectAsset === "function") {
          base = await clearProjectAsset(targetId, "icon", {
            expected_metadata: base.metadata ?? {},
            expected_status_revision: base.status_revision,
          });
          if (base.id !== targetId) return;
          acknowledgedProjectRef.current[targetId] = base;
          if (!isStillActive(targetId)) return;
          latestProjectRef.current = base;
        }
        const updated = await updateProject(targetId, { icon: value });
        if (updated.id !== targetId) return;
        acknowledgedProjectRef.current[targetId] = updated;
        if (!isStillActive(targetId)) return;
        latestProjectRef.current = updated;
        onSaved(updated);
        setNotice(null);
      } catch (err) {
        if (!isStillActive(targetId)) return;
        setNotice({ text: humanSaveError(err, "Could not update the icon."), bad: true });
      }
    });
  };

  const handleAssetImport = (slot: ProjectAssetSlot) => async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const maxBytes = slot === "cover" ? MAX_COVER_BYTES : MAX_ICON_BYTES;
    if (file.size > maxBytes) {
      setNotice({
        text: `This image is too large (maximum ${slot === "cover" ? "2 MB" : "256 KB"}).`,
        bad: true,
      });
      return;
    }
    try {
      const base64 = await readFileAsBase64(file);
      await enqueueWrite(async (known) => {
        const targetId = known.id;
        try {
          const fetched = (await getProject(targetId)).project;
          if (!isStillActive(targetId)) return;
          if (fetched.id !== targetId || fetched.updated_at !== known.updated_at) {
            setNotice({ text: "Project changed. Reopen Settings before saving.", bad: true });
            return;
          }
          const saved = await saveProjectAsset(targetId, slot, base64, {
            expected_metadata: fetched.metadata ?? {},
            expected_status_revision: fetched.status_revision,
          });
          if (saved.project.id !== targetId) return;
          acknowledgedProjectRef.current[targetId] = saved.project;
          if (!isStillActive(targetId)) return;
          latestProjectRef.current = saved.project;
          if (slot === "cover") setCustomCover(saved.asset);
          else setCustomIcon(saved.asset);
          onSaved(saved.project);
          setNotice(null);
        } catch (err) {
          if (!isStillActive(targetId)) return;
          setNotice({ text: humanSaveError(err, "Could not import that image."), bad: true });
        }
      });
    } catch (err) {
      setNotice({ text: humanSaveError(err, "Could not read that image."), bad: true });
    }
  };

  const commitQuietDays = (nextDays: number) => {
    const clamped = Math.max(1, Math.round(nextDays));
    void patchProject((latest) => {
      const nextProfile = { ...buildProfile(latest), quietDays: clamped };
      return { metadata: { ...(latest.metadata ?? {}), buildProfile: nextProfile } };
    });
  };

  const commitHistoryEnabled = (nextEnabled: boolean) => {
    const targetId = projectIdRef.current;
    void patchProject(
      (latest) => ({
        metadata: { ...(latest.metadata ?? {}), historyEnabled: nextEnabled },
      }),
      undefined,
      {
        onCommitted: () => refreshGitStatus(targetId),
      },
    );
  };

  const runArchiveToggle = () => {
    if (!confirmArchive) return;
    void enqueueWrite(async (known) => {
      const targetId = known.id;
      try {
        const updated = await updateProject(targetId, {
          status: known.status === "archived" ? "active" : "archived",
          expected_status_revision: known.status_revision ?? 0,
        });
        if (updated.id !== targetId) return;
        acknowledgedProjectRef.current[targetId] = updated;
        if (!isStillActive(targetId)) return;
        latestProjectRef.current = updated;
        setConfirmArchive(false);
        setNotice({ text: updated.status === "archived" ? "Project archived." : "Project restored." });
        onSaved(updated);
      } catch {
        if (!isStillActive(targetId)) return;
        setNotice({ text: "Project status could not be changed. Refresh and try again.", bad: true });
      }
    });
  };

  // Inline HSV colour picker interactions
  const [hue, sat, val] = hexToHsv(color);
  const draggingSvRef = useRef(false);
  const svColorRef = useRef(color);
  svColorRef.current = color;

  const updateSvFromPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    const nextSat = Math.max(0.02, clamp((event.clientX - rect.left) / rect.width));
    const nextVal = Math.max(0.05, 1 - clamp((event.clientY - rect.top) / rect.height));
    const nextHex = hsvToHex(hue, nextSat, nextVal);
    setColor(nextHex);
    setHexDraft(nextHex);
  };

  // Summaries for the four unfolding plates
  const linkedWorkspaces = useMemo(
    () => (detail.resources ?? []).filter(isWorkspaceResource),
    [detail.resources],
  );
  const workspaceCount = linkedWorkspaces.length;
  const linkedChannelCount = useMemo(
    () =>
      (detail.runtime_links ?? []).filter(
        (link) =>
          link.kind === "nexus-thread" ||
          link.kind === "nexus-channel" ||
          link.role === "channel" ||
          link.role === "thread",
      ).length,
    [detail.runtime_links],
  );
  const linkedAgentCount = useMemo(
    () =>
      (detail.runtime_links ?? []).filter(
        (link) =>
          link.kind !== "nexus-thread" &&
          link.kind !== "nexus-channel" &&
          link.role !== "channel" &&
          link.role !== "thread" &&
          (link.kind === "nexus-agent" || link.role === "agent" || !link.kind),
      ).length,
    [detail.runtime_links],
  );
  const nexusEntries = useMemo(
    () =>
      entries.filter(
        (entry) =>
          entry.owned.extension.id === "lens.nexus" ||
          entry.owned.integration.projectManagerDeclaration ||
          entry.id.toLowerCase().includes("nexus"),
      ),
    [entries],
  );
  const primaryNexusEntry = nexusEntries[0] ?? null;
  const ownedManager = entries.find((entry) => entry.owned.integration.projectManagerDeclaration)?.owned;
  const connectionsSummary = useMemo(() => {
    if (nexusEntries.length || linkedAgentCount > 0) return "Nexus";
    return "None connected";
  }, [nexusEntries.length, linkedAgentCount]);
  const nexusDetailLine = useMemo(() => {
    const parts: string[] = [];
    if (linkedAgentCount > 0) {
      parts.push(`${linkedAgentCount} ${linkedAgentCount === 1 ? "agent" : "agents"} linked`);
    }
    if (linkedChannelCount > 0) {
      parts.push(`${linkedChannelCount} ${linkedChannelCount === 1 ? "channel" : "channels"}`);
    }
    return parts.length ? parts.join(", ") : "Manage linked agents and channels";
  }, [linkedAgentCount, linkedChannelCount]);

  const submitFolderLink = async () => {
    if (!onLinkFolder || folderBusy) return;
    const problem = folderPathProblem(folderPathDraft);
    if (problem) {
      setFolderMessage({ text: problem, bad: true });
      return;
    }
    setFolderBusy(true);
    setFolderMessage(null);
    try {
      const outcome = await onLinkFolder(folderPathDraft.trim());
      if (outcome.status === "refused") {
        setFolderMessage({ text: outcome.reason, bad: true });
      } else if (outcome.status === "already_linked") {
        setFolderMessage({ text: "That folder is already linked to this project." });
        setLinkingFolder(false);
        setFolderPathDraft("");
      } else {
        setLinkingFolder(false);
        setFolderPathDraft("");
      }
    } finally {
      setFolderBusy(false);
    }
  };

  const browseAndLinkFolder = async () => {
    if (!onBrowseFolder || folderBusy) return;
    setFolderBusy(true);
    setFolderMessage(null);
    try {
      const outcome = await onBrowseFolder();
      if (!outcome) return;
      if (outcome.status === "refused") {
        setFolderMessage({ text: outcome.reason, bad: true });
      } else if (outcome.status === "already_linked") {
        setFolderMessage({ text: "That folder is already linked to this project." });
        setLinkingFolder(false);
      } else {
        setLinkingFolder(false);
        setFolderPathDraft("");
      }
    } finally {
      setFolderBusy(false);
    }
  };

  const activeCoverIndex = coverIndex(project.id, cover || defaultCover);
  const activeCoverName = COVERS[activeCoverIndex] ?? COVERS[0];
  const presetMatched = PROJECT_COLOR_SWATCHES.some((s) => s.hex.toLowerCase() === color.toLowerCase());
  const themeSummary = projectThemeSummary(project.metadata);
  const quietDaysValue = Number(buildProfile(project).quietDays) || 2;
  const ProjectIcon = projectIconForValue(icon);

  if (teamRosterOpen) {
    return (
      <div className="project-sections project-settings pc-settings">
        <ProjectTeam
          projectId={project.id}
          projectName={project.name}
          projectIcon={ProjectIcon}
          coverIndex={activeCoverIndex}
          initialAgentId={teamMemberId}
          initialTab={teamMemberTab}
          tickets={tickets ?? null}
          onOpenTicket={openTicket}
          onSettings={() => {
            setTeamRosterOpen(false);
            setTeamMemberId(null);
            setTeamMemberTab(undefined);
          }}
        />
      </div>
    );
  }

  const teamSummaryParts: string[] = [];
  if (linkedAgentCount > 0) {
    teamSummaryParts.push(`${linkedAgentCount} ${linkedAgentCount === 1 ? "agent" : "agents"}`);
  }
  if (activeRoleCount !== null && activeRoleCount > 0) {
    teamSummaryParts.push(`${activeRoleCount} ${activeRoleCount === 1 ? "role" : "roles"}`);
  }
  const teamSummary = teamSummaryParts.length ? teamSummaryParts.join(", ") : "Roles and rules";

  const panels: ReadonlyArray<{ id: SettingsPanelKind; title: string; summary: string }> = [
    { id: "general", title: "General", summary: "Name, look, archive" },
    { id: "team", title: "Team", summary: teamSummary },
    {
      id: "folders",
      title: "Folders",
      summary: workspaceCount > 0 ? `${workspaceCount} linked` : "None linked",
    },
    { id: "connections", title: "Connections", summary: connectionsSummary },
  ];

  const wrapStyle = { "--ps-project-color": color || DEFAULT_PROJECT_COLOR } as CSSProperties;

  return (
    <div className="ps-wrap" style={wrapStyle}>
      <div className="ps-top">
        <h1>Settings</h1>
        {notice ? (
          <span
            className="ps-status"
            role={notice.bad ? "alert" : "status"}
            data-tone={notice.bad ? "bad" : undefined}
          >
            {notice.text}
          </span>
        ) : null}
      </div>

      <div className={`ps-fan${openPanel === "team" ? " is-wide" : ""}`}>
        {panels.map((panel) => {
          const isOpen = openPanel === panel.id;
          return (
            <section
              key={panel.id}
              data-panel={panel.id}
              className={`ps-plate ps-leaf${isOpen ? " is-open" : ""}`}
            >
              <SettingsPanelFigure kind={panel.id} />
              {!isOpen ? (
                <button
                  type="button"
                  className="ps-open-btn"
                  aria-expanded={false}
                  onClick={() => {
                    focusPanelTitleRef.current = true;
                    setOpenPanel(panel.id);
                    setConfirmArchive(false);
                  }}
                >
                  <b>{panel.title}</b>
                  <small>{panel.summary}</small>
                </button>
              ) : (
                <div className={`ps-in lens-set-page${panel.id === "team" ? " is-team" : ""}`}>
                  <div className="ps-body lens-set">
                    <h2 className="ps-panel-title" ref={panelTitleRef} tabIndex={-1}>
                      {panel.title}
                      <small>{panel.summary}</small>
                    </h2>

                    {panel.id === "general" ? (
                      <>
                        <RowGroup>
                          <SettingLine label="Name" stacked>
                            <TextField
                              aria-label="Name"
                              value={nameDraft}
                              onChange={(event) => {
                                const next = event.target.value;
                                nameEditSeqRef.current += 1;
                                nameDirtyRef.current =
                                  namePendingCountRef.current > 0 || next !== latestProjectRef.current.name;
                                setNameDraft(next);
                              }}
                              onBlur={commitName}
                              onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                                if (event.key === "Enter") {
                                  event.currentTarget.blur();
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  nameEscapedRef.current = true;
                                  nameEditSeqRef.current += 1;
                                  nameDirtyRef.current = false;
                                  setNameDraft(latestProjectRef.current.name);
                                  event.currentTarget.blur();
                                }
                              }}
                            />
                          </SettingLine>
                          <SettingLine label="Purpose" hint="One line, on the project's card" stacked>
                            <TextField
                              aria-label="Purpose"
                              value={purposeDraft}
                              placeholder="What this project is for"
                              onChange={(event) => {
                                const next = event.target.value;
                                purposeEditSeqRef.current += 1;
                                purposeDirtyRef.current =
                                  purposePendingCountRef.current > 0 || next !== (latestProjectRef.current.purpose ?? "");
                                setPurposeDraft(next);
                              }}
                              onBlur={commitPurpose}
                              onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                                if (event.key === "Enter") {
                                  event.currentTarget.blur();
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  purposeEscapedRef.current = true;
                                  purposeEditSeqRef.current += 1;
                                  purposeDirtyRef.current = false;
                                  setPurposeDraft(latestProjectRef.current.purpose ?? "");
                                  event.currentTarget.blur();
                                }
                              }}
                            />
                          </SettingLine>
                        </RowGroup>

                        <RowGroup title="Look">
                          <SettingLine
                            label="Colour"
                            hint="The cover, the icon and the marks on tickets follow it"
                            wide
                          >
                            <div className="ps-swatches" role="group" aria-label="Colour">
                              {PROJECT_COLOR_SWATCHES.map((swatch) => (
                                <button
                                  key={swatch.hex}
                                  type="button"
                                  className="ps-swatch"
                                  style={{ "--ps-swatch-color": swatch.hex } as CSSProperties}
                                  aria-label={swatch.label}
                                  title={swatch.label}
                                  aria-pressed={color.toLowerCase() === swatch.hex.toLowerCase()}
                                  onClick={() => {
                                    setPickerOpen(false);
                                    commitColor(swatch.hex);
                                  }}
                                />
                              ))}
                              <button
                                ref={ownColorBtnRef}
                                type="button"
                                className="ps-swatch ps-swatch-own"
                                aria-label="Own colour"
                                title="Own colour"
                                aria-pressed={!presetMatched}
                                aria-expanded={pickerOpen}
                                onClick={() => setPickerOpen((prev) => !prev)}
                              />
                            </div>
                            {pickerOpen ? (
                              <div
                                className="ps-picker"
                                role="group"
                                aria-label="Own colour"
                                onKeyDown={(event) => {
                                  if (event.key === "Escape") {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setPickerOpen(false);
                                    ownColorBtnRef.current?.focus();
                                  }
                                }}
                                style={
                                  {
                                    "--ps-picker-color": color,
                                    "--ps-picker-hue": hsvToHex(hue, 1, 1),
                                  } as CSSProperties
                                }
                              >
                                <div
                                  className="ps-picker-sv"
                                  role="slider"
                                  tabIndex={0}
                                  aria-label="Colour saturation and brightness"
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                  aria-valuenow={Math.round(sat * 100)}
                                  aria-valuetext={`${Math.round(sat * 100)}% saturation, ${Math.round(val * 100)}% brightness (${color})`}
                                  onKeyDown={(event) => {
                                    const step = event.shiftKey ? 0.1 : 0.05;
                                    let nextSat = sat;
                                    let nextVal = val;
                                    if (event.key === "ArrowRight") nextSat = Math.min(1, sat + step);
                                    else if (event.key === "ArrowLeft") nextSat = Math.max(0.02, sat - step);
                                    else if (event.key === "ArrowUp") nextVal = Math.min(1, val + step);
                                    else if (event.key === "ArrowDown") nextVal = Math.max(0.05, val - step);
                                    else return;
                                    event.preventDefault();
                                    commitColor(hsvToHex(hue, nextSat, nextVal));
                                  }}
                                  onPointerDown={(event) => {
                                    draggingSvRef.current = true;
                                    event.currentTarget.setPointerCapture?.(event.pointerId);
                                    updateSvFromPointer(event);
                                  }}
                                  onPointerMove={(event) => {
                                    if (draggingSvRef.current) updateSvFromPointer(event);
                                  }}
                                  onPointerUp={() => {
                                    if (!draggingSvRef.current) return;
                                    draggingSvRef.current = false;
                                    commitColor(svColorRef.current);
                                  }}
                                >
                                  <span
                                    className="ps-picker-thumb"
                                    style={{ left: `${sat * 100}%`, top: `${(1 - val) * 100}%` }}
                                    aria-hidden="true"
                                  />
                                </div>
                                <input
                                  type="range"
                                  className="ps-picker-hue"
                                  min={0}
                                  max={359}
                                  value={Math.round(hue)}
                                  aria-label="Hue"
                                  onChange={(event) => {
                                    const next = hsvToHex(Number(event.target.value), sat || 0.35, val || 0.8);
                                    setColor(next);
                                    setHexDraft(next);
                                  }}
                                  onPointerUp={() => commitColor(svColorRef.current)}
                                  onKeyUp={() => commitColor(svColorRef.current)}
                                />
                                <div className="ps-picker-hex">
                                  <span className="ps-picker-dot" aria-hidden="true" />
                                  <TextField
                                    aria-label="Colour as a code"
                                    value={hexDraft}
                                    maxLength={7}
                                    onChange={(event) => {
                                      const raw = event.target.value;
                                      setHexDraft(raw);
                                      if (isValidHexColor(raw)) commitColor(raw);
                                    }}
                                    onBlur={() => setHexDraft(color)}
                                  />
                                  <RowButton
                                    onClick={() => {
                                      commitColor(color);
                                      setPickerOpen(false);
                                      ownColorBtnRef.current?.focus();
                                    }}
                                  >
                                    Done
                                  </RowButton>
                                </div>
                              </div>
                            ) : null}
                          </SettingLine>

                          <SettingLine
                            label="Cover"
                            hint={
                              customCover
                                ? "Your own picture"
                                : `${activeCoverName}, in the colour of the project`
                            }
                            wide
                          >
                            <div className="ps-covers" role="group" aria-label="Cover">
                              {COVERS.map((coverName, index) => (
                                <button
                                  key={coverName}
                                  type="button"
                                  className="ps-cover-btn"
                                  aria-label={coverName}
                                  title={coverName}
                                  aria-pressed={!customCover && activeCoverIndex === index}
                                  onClick={() => selectCover(coverName)}
                                >
                                  {deco ? (
                                    <DecoProjectCover index={index} small />
                                  ) : (
                                    <ProjectLandscape index={index} />
                                  )}
                                </button>
                              ))}
                              <label className={`ps-import-cover${customCover ? " has-own" : ""}`}>
                                {customCover ? (
                                  <img className="ps-import-cover-bg" src={customCover.data_url} alt="" />
                                ) : null}
                                <Upload size={15} aria-hidden="true" />
                                <span>{customCover ? "Change" : "Import"}</span>
                                <input
                                  type="file"
                                  aria-label="Import cover"
                                  accept="image/png,image/jpeg,image/webp,image/svg+xml"
                                  onChange={handleAssetImport("cover")}
                                />
                              </label>
                            </div>
                          </SettingLine>

                          <SettingLine label="Icon" wide>
                            <div className="ps-icons" role="group" aria-label="Icon">
                              {customIcon ? (
                                <button
                                  type="button"
                                  className="ps-icon-btn"
                                  aria-label="Your own icon"
                                  title="Your own icon"
                                  aria-pressed={true}
                                >
                                  {customIcon.mime === "image/svg+xml" ? (
                                    <span
                                      className="ps-own-icon-svg"
                                      style={
                                        {
                                          WebkitMaskImage: `url("${customIcon.data_url}")`,
                                          maskImage: `url("${customIcon.data_url}")`,
                                        } as CSSProperties
                                      }
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <img className="ps-own-icon-img" src={customIcon.data_url} alt="" />
                                  )}
                                </button>
                              ) : null}
                              {PROJECT_ICONS.map(({ value, label, Icon }) => (
                                <button
                                  key={value}
                                  type="button"
                                  className="ps-icon-btn"
                                  title={label}
                                  aria-label={label}
                                  aria-pressed={!customIcon && (icon || "folder") === value}
                                  onClick={() => selectIcon(value)}
                                >
                                  <Icon size={17} aria-hidden="true" />
                                </button>
                              ))}
                              <label className="lens-row-button ps-import-icon">
                                <Upload size={14} aria-hidden="true" />
                                <span>Import</span>
                                <input
                                  type="file"
                                  aria-label="Import icon"
                                  accept=".svg,image/svg+xml,image/png,image/jpeg,image/webp"
                                  onChange={handleAssetImport("icon")}
                                />
                              </label>
                            </div>
                          </SettingLine>

                          {onThemes ? (
                            <SettingLine label="Theme" hint="Only for this project" stacked>
                              <RowButton onClick={onThemes}>
                                <span>{themeSummary}</span>
                                <ChevronDown aria-hidden="true" />
                              </RowButton>
                            </SettingLine>
                          ) : null}
                        </RowGroup>

                        <RowGroup title="History">
                          <SettingLine
                            label="History"
                            hint={
                              historyEnabled
                                ? "Saves are recorded automatically in this project's folder."
                                : "Off. New saves are not recorded; existing history stays in place."
                            }
                          >
                            <OnOff
                              label="History"
                              value={historyEnabled}
                              disabled={busy}
                              onChange={commitHistoryEnabled}
                            />
                          </SettingLine>
                          {historyEnabled && gitStatus && !gitStatus.working ? (
                            <SettingLine
                              label="History isn't saving"
                              hint={
                                gitStatus.action
                                  ? `${gitStatus.reason ?? "Could not record saves."} ${gitStatus.action}`
                                  : (gitStatus.reason ?? "Could not record saves.")
                              }
                              role="alert"
                              data-tone="bad"
                            />
                          ) : null}
                        </RowGroup>

                        <RowGroup>
                          <SettingLine
                            label={project.status === "archived" ? "Restore this project" : "Archive this project"}
                            hint={
                              project.status === "archived"
                                ? "Return this project to Projects."
                                : "Nothing is deleted, you can bring it back."
                            }
                            stacked
                          >
                            {confirmArchive ? (
                              <span
                                className="ps-confirm-actions"
                                onKeyDown={(event) => {
                                  if (event.key === "Escape") {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    focusArchiveBtnRef.current = true;
                                    setConfirmArchive(false);
                                  }
                                }}
                              >
                                <RowButton
                                  kind="quiet"
                                  disabled={busy}
                                  onClick={() => {
                                    focusArchiveBtnRef.current = true;
                                    setConfirmArchive(false);
                                  }}
                                >
                                  Cancel
                                </RowButton>
                                <RowButton kind="key" disabled={busy} onClick={runArchiveToggle}>
                                  Confirm
                                </RowButton>
                              </span>
                            ) : (
                              <RowButton ref={archiveBtnRef} disabled={busy} onClick={() => setConfirmArchive(true)}>
                                {project.status === "archived" ? "Restore" : "Archive"}
                              </RowButton>
                            )}
                          </SettingLine>
                        </RowGroup>
                      </>
                    ) : panel.id === "team" ? (
                      <ProjectSettingsTeam
                        projectId={project.id}
                        projectName={project.name}
                        board={board}
                        onOpenMember={(agentId, tab) => {
                          setTeamMemberId(agentId);
                          setTeamMemberTab(tab);
                          setTeamRosterOpen(true);
                        }}
                        onOpenTeamRoster={() => {
                          setTeamMemberId(null);
                          setTeamMemberTab(undefined);
                          setTeamRosterOpen(true);
                        }}
                        onRoleCountChange={setActiveRoleCount}
                        onStatus={(text, bad) => setNotice({ text, bad })}
                      />
                    ) : panel.id === "folders" ? (
                      <>
                        {onLinkFolder || onBrowseFolder || onDetachFolder ? (
                          <RowGroup after="Unlinking leaves the files where they are.">
                            {linkedWorkspaces.length ? (
                              linkedWorkspaces.map((workspace) => {
                                const fullPath = workspace.path || workspace.uri || "";
                                const label = workspace.label || fileNameOf(fullPath) || "Folder";
                                const isRepo = workspace.kind === "repo";
                                const readOnly = isReadOnlyTrust(workspace.trust_level);
                                const hint = `${isRepo ? "Repository" : "Folder"}${readOnly ? " · read-only" : ""}`;
                                return (
                                  <SettingLine
                                    key={workspace.id}
                                    lead={isRepo ? <GitMerge aria-hidden="true" /> : <Folder aria-hidden="true" />}
                                    label={label}
                                    hint={hint}
                                  >
                                    <RowButton
                                      kind="quiet"
                                      onClick={() =>
                                        onOpenFolder ? onOpenFolder(workspace) : go("coding-files")
                                      }
                                    >
                                      Open
                                    </RowButton>
                                    {fullPath ? <CopyPathButton path={fullPath} name={label} /> : null}
                                    {onDetachFolder ? (
                                      <RowButton
                                        kind="icon"
                                        aria-label={`Unlink ${label}`}
                                        title={`Unlink ${label}`}
                                        onClick={() => onDetachFolder(workspace.id)}
                                      >
                                        <X aria-hidden="true" />
                                      </RowButton>
                                    ) : null}
                                  </SettingLine>
                                );
                              })
                            ) : (
                              <p className="lens-rows-after">No folders linked yet.</p>
                            )}
                            {linkingFolder ? (
                              <div className="ps-folder-link-row">
                                <TextField
                                  aria-label="Folder path"
                                  placeholder="Full folder path"
                                  value={folderPathDraft}
                                  disabled={folderBusy}
                                  onChange={(event) => {
                                    setFolderPathDraft(event.target.value);
                                    if (folderMessage) setFolderMessage(null);
                                  }}
                                  onKeyDown={(event) => {
                                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                                    if (event.key === "Enter") {
                                      event.preventDefault();
                                      void submitFolderLink();
                                    } else if (event.key === "Escape") {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      focusLinkFolderBtnRef.current = true;
                                      setLinkingFolder(false);
                                      setFolderPathDraft("");
                                      setFolderMessage(null);
                                    }
                                  }}
                                />
                                {onBrowseFolder ? (
                                  <RowButton disabled={folderBusy} onClick={() => void browseAndLinkFolder()}>
                                    Browse
                                  </RowButton>
                                ) : null}
                                <RowButton
                                  kind="key"
                                  disabled={folderBusy || !folderPathDraft.trim()}
                                  onClick={() => void submitFolderLink()}
                                >
                                  Link
                                </RowButton>
                                <RowButton
                                  kind="quiet"
                                  disabled={folderBusy}
                                  onClick={() => {
                                    focusLinkFolderBtnRef.current = true;
                                    setLinkingFolder(false);
                                    setFolderPathDraft("");
                                    setFolderMessage(null);
                                  }}
                                >
                                  Cancel
                                </RowButton>
                              </div>
                            ) : (
                              <div className="ps-folder-actions">
                                <RowButton ref={linkFolderBtnRef} onClick={() => setLinkingFolder(true)}>
                                  <Plus aria-hidden="true" />
                                  Link folder
                                </RowButton>
                              </div>
                            )}
                            {folderMessage ? (
                              <p
                                className="lens-rows-after"
                                role={folderMessage.bad ? "alert" : "status"}
                                data-tone={folderMessage.bad ? "bad" : undefined}
                              >
                                {folderMessage.text}
                              </p>
                            ) : null}
                          </RowGroup>
                        ) : (
                          folders
                        )}
                        <RowGroup title="Branches">
                          <SettingLine label="Quiet after" hint="Without work for this long" stacked>
                            <OneOf
                              label="Quiet after"
                              value={String(quietDaysValue)}
                              shown={`${quietDaysValue} ${quietDaysValue === 1 ? "day" : "days"}`}
                              disabled={busy}
                              options={QUIET_DAY_OPTIONS}
                              onChange={(next) => commitQuietDays(Number(next))}
                            />
                          </SettingLine>
                          <SettingLine label="Coding and files" hint="Inspect branches, worktrees and linked files" onOpen={() => go("coding-files")} />
                        </RowGroup>
                      </>
                    ) : (
                      <>
                        <RowGroup>
                          <SettingLine
                            lead={<Network aria-hidden="true" />}
                            label="Nexus"
                            hint={primaryNexusEntry || linkedAgentCount > 0 ? nexusDetailLine : "Not connected"}
                          >
                            {primaryNexusEntry ? (
                              <RowButton kind="quiet" onClick={() => go(primaryNexusEntry.id)}>
                                Manage
                              </RowButton>
                            ) : null}
                          </SettingLine>
                          {board ? (
                            <SettingLine
                              lead={<KanbanSquare aria-hidden="true" />}
                              label="Jira"
                              hint={jiraProjectLabel ?? "Not connected"}
                            >
                              <RowButton
                                kind={jiraProjectLabel ? "quiet" : undefined}
                                onClick={() =>
                                  openSettingsLink({
                                    pageId: JIRA_ROUTING_PAGE,
                                    section: "routing",
                                    row: "jira-connection",
                                    projectId: project.id,
                                  })
                                }
                              >
                                {jiraProjectLabel ? "Manage" : "Connect"}
                              </RowButton>
                            </SettingLine>
                          ) : null}
                          {ownedManager ? (
                            <ProjectManagerControl
                              projectId={project.id}
                              links={detail.runtime_links}
                              provider={{
                                status: "ready",
                                pluginId: ownedManager.extension.id,
                                version: String(ownedManager.integration.version),
                                contract: ownedManager.integration,
                              }}
                            >
                              <ConnectionsProjectManagerRow
                                links={detail.runtime_links}
                                onManage={primaryNexusEntry ? () => go(primaryNexusEntry.id) : undefined}
                              />
                            </ProjectManagerControl>
                          ) : null}
                        </RowGroup>
                      </>
                    )}
                  </div>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
