import { useMemo, useRef, useState } from "react";
import { Folder, FolderPlus, Loader2, Plus, Trash2, X } from "lucide-react";
import { Button, IconButton, Input, Textarea } from "@/ui/design/primitives";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { useWindowPort } from "@/stores/workbench/windows";
import type { OverlayRenderProps } from "@/ui/workbench/overlays/overlayRegistry";
import { PROJECT_ICONS, PROJECT_THEME_COLORS } from "./projectRailData";
import { pickFolderPath } from "./projectRailFolders";
import {
  findProjectByName,
  normalizeProjectName,
  projectFolderResourceInput,
} from "./projectRailUtils";

export function CreateProjectModal({ close }: OverlayRenderProps<"create-project">) {
  const archivePort = useSessionArchivePort();
  const windows = useWindowPort();
  const [name, setName] = useState("");
  const [foldersText, setFoldersText] = useState("");
  const [folderEntries, setFolderEntries] = useState<string[]>([]);
  const [selectedColor, setSelectedColor] = useState(
    PROJECT_THEME_COLORS[4].value,
  );
  const [selectedIcon, setSelectedIcon] = useState(PROJECT_ICONS[0].value);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const folderPickerInputRef = useRef<HTMLInputElement | null>(null);
  const folderPaths = useMemo(() => {
    const paths = [...folderEntries, ...foldersText.split("\n")]
      .map((item) => item.trim())
      .filter(Boolean);
    return Array.from(new Set(paths));
  }, [folderEntries, foldersText]);

  const handleCreate = async (
    projectName: string,
    paths: string[],
    options?: { color?: string | null; icon?: string | null },
  ): Promise<void> => {
    const normalized = normalizeProjectName(projectName);
    if (!normalized) throw new Error("Project name is required.");
    // Fetch the current project list to check for duplicates.
    const existingProjects = await archivePort.listProjects().catch(() => []);
    const existing = findProjectByName(existingProjects, normalized);
    if (existing) throw new Error(`Project "${existing.name}" already exists.`);
    let project = await archivePort.createProject(normalized);
    if (options?.color || options?.icon) {
      const updated = await archivePort.updateProject(project.id, {
        color: options.color ?? null,
        icon: options.icon ?? null,
      });
      project = {
        ...project,
        color: updated.color,
        icon: updated.icon,
        updated_at: updated.updated_at,
      };
    }
    for (const folderPath of paths) {
      const input = projectFolderResourceInput(project.name, folderPath);
      if (!input) continue;
      await archivePort.addProjectResource(project.id, input);
    }
    // Notify the projects rail to refresh its list.
    window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
  };

  return (
    <div
      className="lens-modal-overlay lens-create-project-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          close();
        }
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-project-title"
        className="lens-modal-panel lens-create-project-modal"
        onSubmit={async (event) => {
          event.preventDefault();
          setError(null);
          try {
            setSubmitting(true);
            await handleCreate(name, folderPaths, {
              color: selectedColor,
              icon: selectedIcon,
            });
            close();
          } catch (e) {
            setError(String(e instanceof Error ? e.message : e));
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <div className="lens-modal-titlebar lens-create-project-titlebar">
          <div className="u-min-w-0">
            <h2
              id="create-project-title"
              className="lens-create-project-title"
            >
              Create project
            </h2>
          </div>
          <IconButton
            variant="ghost"
            size="icon-sm"
            className="lens-create-project-close"
            disabled={submitting}
            onClick={() => close()}
            aria-label="Close"
          >
            <X className="lens-create-project-icon" />
          </IconButton>
        </div>

        <div className="lens-create-project-body">
          <div className="lens-create-project-stack">
            <section className="lens-create-project-section">
              <label className="lens-create-project-field">
                <span className="lens-create-project-label">Name</span>
                <Input
                  autoFocus
                  className="lens-create-project-input"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Egregore Lens"
                />
              </label>
            </section>

            <section className="lens-create-project-section">
              <div className="lens-create-project-folders-head u-row">
                <span className="lens-create-project-label">Folders</span>
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="lens-add-path-button"
                  disabled={submitting || pickingFolder}
                  onClick={async () => {
                    setError(null);
                    setPickingFolder(true);
                    try {
                      const folderPath = await pickFolderPath(
                        windows.pickFolderPath,
                        folderPickerInputRef.current,
                      );
                      if (!folderPath) return;
                      setFolderEntries((prev) =>
                        prev.includes(folderPath)
                          ? prev
                          : [...prev, folderPath],
                      );
                    } catch (e) {
                      setError(
                        `Pick folder failed: ${String(e instanceof Error ? e.message : e)}`,
                      );
                    } finally {
                      setPickingFolder(false);
                    }
                  }}
                >
                  {pickingFolder ? (
                    <Loader2 className="lens-create-project-icon-sm lens-projects-spin" />
                  ) : (
                    <Plus className="lens-create-project-icon-sm" />
                  )}
                  Add Path
                </Button>
                <Input
                  ref={folderPickerInputRef}
                  type="file"
                  className="u-hidden"
                  // Browser fallback for builds whose Electron main process
                  // has not picked up the native dialog IPC yet.
                  {...({
                    webkitdirectory: "",
                    directory: "",
                  } as Record<string, string>)}
                  multiple
                  tabIndex={-1}
                  aria-hidden="true"
                />
              </div>

              <div className="lens-folder-field">
                <div className="lens-folder-header u-row u-gap-2">
                  <Folder className="lens-create-project-icon u-shrink-0" />
                  <span>Folder paths</span>
                  {folderPaths.length > 0 && (
                    <span className="lens-folder-count">
                      {folderPaths.length}
                    </span>
                  )}
                </div>

                {folderEntries.length > 0 && (
                  <div className="lens-create-project-folder-list">
                    {folderEntries.map((folderPath, index) => (
                      <div
                        key={index}
                        className="lens-folder-row u-row u-gap-2"
                      >
                        <Input
                          className="lens-folder-row-input u-min-w-0 u-flex-1"
                          value={folderPath}
                          onChange={(event) => {
                            const nextValue = event.target.value;
                            setFolderEntries((prev) =>
                              prev.map((item, itemIndex) =>
                                itemIndex === index ? nextValue : item,
                              ),
                            );
                          }}
                          placeholder="/home/developer/Projects/..."
                          spellCheck={false}
                        />
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="lens-folder-remove u-shrink-0"
                          onClick={() => {
                            setFolderEntries((prev) =>
                              prev.filter(
                                (_, itemIndex) => itemIndex !== index,
                              ),
                            );
                          }}
                          aria-label="Remove path"
                        >
                          <Trash2 className="lens-create-project-icon-sm" />
                        </IconButton>
                      </div>
                    ))}
                  </div>
                )}

                <Textarea
                  className="lens-folder-paste"
                  value={foldersText}
                  onChange={(event) => setFoldersText(event.target.value)}
                  placeholder="Or paste paths here, one per line..."
                  rows={2}
                  spellCheck={false}
                />
              </div>
            </section>

            <section className="lens-create-project-custom">
              <h3 className="lens-create-project-section-title">
                Customization
              </h3>
              <div className="lens-create-project-grid">
                <div className="lens-create-project-option-col">
                  <span className="lens-create-project-sub-label">
                    Theme Color
                  </span>
                  <div className="lens-create-project-swatches">
                    {PROJECT_THEME_COLORS.map((color) => (
                      <IconButton
                        key={color.value}
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Select ${color.label} color`}
                        className={`lens-project-swatch ${color.className} ${
                          selectedColor === color.value
                            ? "lens-project-swatch-active"
                            : ""
                        }`}
                        onClick={() => setSelectedColor(color.value)}
                      />
                    ))}
                  </div>
                </div>

                <div className="lens-create-project-option-col">
                  <span className="lens-create-project-sub-label">
                    Project Icon
                  </span>
                  <div className="lens-create-project-icon-grid">
                    {PROJECT_ICONS.map(({ label, value, Icon }) => {
                      const active = selectedIcon === value;
                      return (
                        <IconButton
                          key={value}
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`${label} icon${active ? " active" : ""}`}
                          className={`lens-project-icon-option ${
                            active ? "lens-project-icon-option-active" : ""
                          }`}
                          onClick={() => setSelectedIcon(value)}
                        >
                          <Icon className="lens-create-project-icon-lg" />
                        </IconButton>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {error && (
              <div className="lens-create-project-error">
                {error}
              </div>
            )}
          </div>
        </div>

        <div className="lens-create-project-footer u-row u-gap-3">
          <span className="lens-create-project-note">
            {folderPaths.length
              ? `${folderPaths.length} folder${folderPaths.length === 1 ? "" : "s"} will be linked`
              : "Folders can be added later"}
          </span>
          <div className="u-row u-gap-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="lens-create-project-cancel"
              disabled={submitting}
              onClick={() => close()}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              className="lens-create-project-submit"
              disabled={submitting || !name.trim()}
            >
              {submitting ? (
                <Loader2 className="lens-create-project-icon-sm lens-projects-spin" />
              ) : (
                <FolderPlus className="lens-create-project-icon-sm" />
              )}
              Create
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
