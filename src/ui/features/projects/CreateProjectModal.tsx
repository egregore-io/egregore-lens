import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Folder, FolderPlus, Loader2, Plus, Trash2, X } from "lucide-react";
import { Button, IconButton, Input, Textarea } from "@/ui/design/primitives";
import { PROJECT_ICONS, PROJECT_THEME_COLORS } from "./projectRailData";
import { pickFolderPath } from "./projectRailFolders";

export function CreateProjectModal({
  open,
  onCreate,
  onOpenChange,
  pickNativeFolderPath,
}: {
  open: boolean;
  onCreate: (
    name: string,
    folderPaths: string[],
    options?: { color?: string | null; icon?: string | null },
  ) => Promise<void>;
  onOpenChange: (open: boolean) => void;
  pickNativeFolderPath: () => Promise<string | null | undefined>;
}) {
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
  useEffect(() => {
    if (!open) return;
    setName("");
    setFoldersText("");
    setFolderEntries([]);
    setSelectedColor(PROJECT_THEME_COLORS[4].value);
    setSelectedIcon(PROJECT_ICONS[0].value);
    setError(null);
    setSubmitting(false);
    setPickingFolder(false);
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      className="lens-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onOpenChange(false);
        }
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-project-title"
        className="lens-modal-panel lens-create-project-modal w-full max-w-[30.75rem] overflow-hidden border text-sm"
        onSubmit={async (event) => {
          event.preventDefault();
          setError(null);
          try {
            setSubmitting(true);
            await onCreate(name, folderPaths, {
              color: selectedColor,
              icon: selectedIcon,
            });
            onOpenChange(false);
          } catch (e) {
            setError(String(e instanceof Error ? e.message : e));
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <div className="lens-modal-titlebar flex items-center justify-between border-b px-6 py-4">
          <div className="min-w-0">
            <h2
              id="create-project-title"
              className="truncate text-lg font-semibold text-white"
            >
              Create project
            </h2>
          </div>
          <IconButton
            variant="ghost"
            size="icon-sm"
            className="lens-create-project-close size-7 min-h-7 min-w-7 rounded-md text-muted-foreground"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
            aria-label="Close"
          >
            <X className="size-4" />
          </IconButton>
        </div>

        <div className="lens-create-project-body max-h-[70vh] overflow-y-auto px-6 py-5">
          <div className="space-y-6">
            <section className="space-y-4">
              <label className="block space-y-1.5">
                <span className="lens-create-project-label">Name</span>
                <Input
                  autoFocus
                  className="lens-create-project-input h-10 w-full px-3 text-sm outline-none"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Egregore Lens"
                />
              </label>
            </section>

            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <span className="lens-create-project-label">Folders</span>
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="lens-add-path-button min-h-0 gap-1 text-xs font-semibold"
                  disabled={submitting || pickingFolder}
                  onClick={async () => {
                    setError(null);
                    setPickingFolder(true);
                    try {
                      const folderPath = await pickFolderPath(
                        pickNativeFolderPath,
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
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Plus className="size-3.5" />
                  )}
                  Add Path
                </Button>
                <Input
                  ref={folderPickerInputRef}
                  type="file"
                  className="hidden"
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

              <div className="lens-folder-field overflow-hidden rounded-lg border">
                <div className="lens-folder-header flex items-center gap-2 border-b px-3 py-2.5 text-sm">
                  <Folder className="size-4 shrink-0" />
                  <span>Folder paths</span>
                  {folderPaths.length > 0 && (
                    <span className="lens-folder-count ml-auto rounded px-1.5 py-0.5 text-[0.68rem]">
                      {folderPaths.length}
                    </span>
                  )}
                </div>

                {folderEntries.length > 0 && (
                  <div className="space-y-1 p-2">
                    {folderEntries.map((folderPath, index) => (
                      <div
                        key={index}
                        className="lens-folder-row group flex items-center gap-2 rounded border px-3 py-2 transition-colors"
                      >
                        <Input
                          className="h-auto min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-sm outline-none transition-colors"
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
                          className="lens-folder-remove size-6 min-h-6 min-w-6 shrink-0 rounded opacity-70 transition-all group-hover:opacity-100"
                          onClick={() => {
                            setFolderEntries((prev) =>
                              prev.filter(
                                (_, itemIndex) => itemIndex !== index,
                              ),
                            );
                          }}
                          aria-label="Remove path"
                        >
                          <Trash2 className="size-3.5" />
                        </IconButton>
                      </div>
                    ))}
                  </div>
                )}

                <Textarea
                  className="lens-folder-paste w-full resize-none border-0 border-t px-3 py-2.5 font-mono text-sm leading-5 outline-none"
                  value={foldersText}
                  onChange={(event) => setFoldersText(event.target.value)}
                  placeholder="Or paste paths here, one per line..."
                  rows={2}
                  spellCheck={false}
                />
              </div>
            </section>

            <section className="space-y-5 pt-1">
              <h3 className="lens-create-project-section-title border-b pb-2 text-sm font-semibold">
                Customization
              </h3>
              <div className="grid grid-cols-2 gap-6">
                <div className="space-y-2">
                  <span className="lens-create-project-sub-label block text-xs font-semibold">
                    Theme Color
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {PROJECT_THEME_COLORS.map((color) => (
                      <IconButton
                        key={color.value}
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Select ${color.label} color`}
                        className={`lens-project-swatch size-6 min-h-6 min-w-6 rounded-full ${color.className} cursor-pointer ring-2 transition-all ${
                          selectedColor === color.value
                            ? "lens-project-swatch-active"
                            : "ring-transparent"
                        }`}
                        onClick={() => setSelectedColor(color.value)}
                      />
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="lens-create-project-sub-label block text-xs font-semibold">
                    Project Icon
                  </span>
                  <div className="grid grid-cols-4 gap-2">
                    {PROJECT_ICONS.map(({ label, value, Icon }) => {
                      const active = selectedIcon === value;
                      return (
                        <IconButton
                          key={value}
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`${label} icon${active ? " active" : ""}`}
                          className={`lens-project-icon-option size-9 min-h-9 min-w-9 rounded border transition-colors ${
                            active ? "lens-project-icon-option-active" : ""
                          }`}
                          onClick={() => setSelectedIcon(value)}
                        >
                          <Icon className="size-4.5" />
                        </IconButton>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {error && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </div>
            )}
          </div>
        </div>

        <div className="lens-create-project-footer flex items-center justify-between gap-3 border-t px-6 py-4">
          <span className="text-sm">
            {folderPaths.length
              ? `${folderPaths.length} folder${folderPaths.length === 1 ? "" : "s"} will be linked`
              : "Folders can be added later"}
          </span>
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="lens-create-project-cancel"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              className="lens-create-project-submit flex items-center gap-2"
              disabled={submitting || !name.trim()}
            >
              {submitting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <FolderPlus className="size-3.5" />
              )}
              Create
            </Button>
          </div>
        </div>
      </form>
    </div>,
    document.body,
  );
}
