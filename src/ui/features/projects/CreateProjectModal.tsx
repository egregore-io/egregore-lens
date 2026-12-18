import "./projects-rail.css";
import { useMemo, useRef, useState } from "react";
import { COVERS, ProjectLandscape } from "@/ui/design/ProjectLandscape";
import { Folder, FolderPlus, Plus, Trash2 } from "lucide-react";
import { Button, IconButton, Input, Spinner, Textarea } from "@/ui/design/primitives";
import { FormField, ModalDialog } from "@/ui/design/patterns";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { useWindowPort } from "@/stores/workbench/windows";
import type { OverlayRenderProps } from "@/ui/workbench/overlays/overlayRegistry";
import { PROJECT_ICONS, PROJECT_THEME_COLORS } from "./projectRailData";
import { pickFolderPath } from "./projectRailFolders";
import {
  findProjectByName,
  normalizeProjectName,
} from "./projectRailUtils";

export function CreateProjectModal({ close, overlayRef }: OverlayRenderProps<"create-project">) {
  const archivePort = useSessionArchivePort();
  const windows = useWindowPort();
  const [name, setName] = useState("");
  const [foldersText, setFoldersText] = useState("");
  const [folderEntries, setFolderEntries] = useState<string[]>(overlayRef.suggestedFolder ? [overlayRef.suggestedFolder] : []);
  const [purpose, setPurpose] = useState("");
  const [cover, setCover] = useState<string>();
  const [createdId, setCreatedId] = useState<string>();
  const inFlight = useRef(false);
  const linked = useRef(new Set<string>());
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

  const handleCreate = async () => {
    let id = createdId;
    if (!id) {
      const normalized = normalizeProjectName(name);
      if (!normalized) throw new Error("Project name is required.");
      const existing = findProjectByName(await archivePort.listProjects(), normalized);
      if (existing) throw new Error(`Project "${existing.name}" already exists.`);
      const project = await archivePort.createProject(normalized, {
        purpose: purpose.trim(), cover, color: selectedColor, icon: selectedIcon,
      });
      id = project.id;
      setCreatedId(id);
    }
    try {
      for (const path of folderPaths) {
        if (linked.current.has(path)) continue;
        await archivePort.linkProjectFolder(id, path);
        linked.current.add(path);
      }
    } finally {
      window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
    }
  };

  const remaining = folderPaths.filter(path => !linked.current.has(path)).length;
  const footer = (
    <>
      <span className="lens-create-project-note">
        {remaining
          ? `${remaining} folder${remaining === 1 ? "" : "s"} to link`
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
          {createdId ? "Finish later" : "Cancel"}
        </Button>
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          className="lens-create-project-submit"
          disabled={submitting || pickingFolder || !name.trim()}
        >
          {submitting ? (
            <Spinner size="sm" className="lens-create-project-icon-sm lens-projects-spin" />
          ) : (
            <FolderPlus className="lens-create-project-icon-sm" />
          )}
          {createdId ? "Retry" : "Create"}
        </Button>
      </div>
    </>
  );

  return (
    <ModalDialog
      overlayClassName="lens-create-project-overlay"
      panelClassName="lens-create-project-modal"
      title="Create project"
      titleId="create-project-title"
      titlebarClassName="lens-create-project-titlebar"
      titleClassName="lens-create-project-title"
      bodyClassName="lens-create-project-body"
      footerClassName="lens-create-project-footer u-row u-gap-3"
      footer={footer}
      onClose={close}
      closeDisabled={submitting}
      closeButtonClassName="lens-create-project-close"
      closeIconClassName="lens-create-project-icon"
      formProps={{
        onSubmit: async (event) => {
          event.preventDefault();
          if (inFlight.current || pickingFolder) return;
          inFlight.current = true;
          setError(null);
          try {
            setSubmitting(true);
            await handleCreate();
            close();
          } catch (e) {
            setError(String(e instanceof Error ? e.message : e));
          } finally {
            inFlight.current = false;
            setSubmitting(false);
          }
        },
      }}
    >
          <div className="lens-create-project-stack">
            <section className="lens-create-project-section">
              <FormField
                className="lens-create-project-field"
                label="Name"
                labelClassName="lens-create-project-label"
              >
                <Input
                  autoFocus
                  className="lens-create-project-input"
                  disabled={submitting || !!createdId}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Egregore Lens"
                />
              </FormField>
              <FormField label="Purpose" labelClassName="lens-create-project-label" className="lens-create-project-field">
                <Input className="lens-create-project-input" aria-label="Purpose" disabled={submitting || !!createdId} value={purpose}
                  placeholder="What is this project for? Optional" onChange={event => setPurpose(event.target.value)} />
              </FormField>
              <span className="lens-create-project-label">Cover</span>
              <div className="lens-create-project-covers">
                {COVERS.map((title, index) => (
                  <button key={title}
                    type="button" aria-label={title} aria-pressed={cover === title} disabled={submitting || !!createdId}
                    onClick={() => setCover(cover === title ? undefined : title)}>
                    <ProjectLandscape index={index} />
                    {title}
                  </button>
                ))}
              </div>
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
                    <Spinner size="sm" className="lens-create-project-icon-sm lens-projects-spin" />
                  ) : (
                    <Plus className="lens-create-project-icon-sm" />
                  )}
                  Link folder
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

              <p className="lens-create-project-note">Link folders or repositories here. Pages stay in this project's private Lens library. Creating a project starts no agents.</p>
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
                          disabled={submitting || linked.current.has(folderPath.trim())}
                          spellCheck={false}
                        />
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={submitting || linked.current.has(folderPath.trim())}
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
                  disabled={submitting}
                  aria-label="Folder paths"
                  value={foldersText}
                  onChange={(event) => setFoldersText(event.target.value)}
                  placeholder="Or paste paths here, one per line..."
                  rows={2}
                  spellCheck={false}
                />
              </div>
            </section>

            <details className="lens-create-project-custom">
              <summary className="lens-create-project-section-title">Colour and icon</summary>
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
                        disabled={submitting || !!createdId}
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
                          disabled={submitting || !!createdId}
                        onClick={() => setSelectedIcon(value)}
                        >
                          <Icon className="lens-create-project-icon-lg" />
                        </IconButton>
                      );
                    })}
                  </div>
                </div>
              </div>
            </details>

            {error && (
              <div role="alert" className="lens-create-project-error">
                {createdId && "Project created. Check the remaining folders. "}
                {error}
              </div>
            )}
          </div>
    </ModalDialog>
  );
}
