import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Check, ChevronDown, Pencil, Plus, RotateCcw, Trash2, Undo2, X } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives/controls";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives/overlays";
import {
  JOB_ROLE_COLORS,
  JOB_ROLE_ICONS,
  JobRoleIcon,
  jobRoleColorClass,
  jobRoleColorVar,
  type JobRoleColorToken,
  type JobRoleIconId,
} from "@/ui/design/patterns/badges/jobRoleVisuals";
import {
  addProjectJobRole,
  deleteProjectJobRole,
  hydrateProjectJobRoles,
  resetProjectJobRoles,
  restoreProjectJobRole,
  updateProjectJobRole,
  useProjectJobRoles,
  type JobRoleDefinition,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { useSettingsLook } from "@/ui/design/patterns/settingRows";
import { SettingsGroup } from "./controls";
import { JOB_ROLES_ROWS, jobRoleRowId } from "./jobRolesSettingsIds";
import type { NativeSettingsRenderProps } from "./nativeSettingsTypes";

function StylePickerPopoverContent({
  selectedIcon,
  selectedColor,
  onSelectIcon,
  onSelectColor,
}: {
  selectedIcon: JobRoleIconId;
  selectedColor: JobRoleColorToken;
  onSelectIcon: (icon: JobRoleIconId) => void;
  onSelectColor: (color: JobRoleColorToken) => void;
}) {
  return (
    <PopoverContent align="start" className="lens-job-role-picker-popover">
      <div className="lens-job-role-picker-section">
        <div className="lens-job-role-picker-title">Color</div>
        <div className="lens-job-role-swatch-grid">
          {JOB_ROLE_COLORS.map((item) => {
            const active = item.id === selectedColor;
            return (
              <button
                key={item.id}
                type="button"
                className="lens-job-role-swatch-opt"
                data-active={active ? "true" : "false"}
                aria-label={`${item.label} color`}
                aria-pressed={active}
                title={item.label}
                onClick={() => onSelectColor(item.id)}
              >
                <span
                  className="lens-job-role-swatch-dot"
                  style={{ backgroundColor: item.token }}
                  aria-hidden="true"
                />
              </button>
            );
          })}
        </div>
      </div>
      <div className="lens-job-role-picker-section">
        <div className="lens-job-role-picker-title">Icon</div>
        <div className="lens-job-role-icon-grid">
          {JOB_ROLE_ICONS.map((item) => {
            const active = item.id === selectedIcon;
            return (
              <button
                key={item.id}
                type="button"
                className="lens-job-role-icon-opt"
                data-active={active ? "true" : "false"}
                aria-label={`${item.label} icon`}
                aria-pressed={active}
                title={item.label}
                onClick={() => onSelectIcon(item.id)}
              >
                <JobRoleIcon icon={item.id} size={14} />
              </button>
            );
          })}
        </div>
      </div>
    </PopoverContent>
  );
}

function JobRoleRow({
  role,
  editing,
  renameValue,
  renameError,
  onStartRename,
  onRenameChange,
  onSaveRename,
  onCancelRename,
  onDelete,
  onChangeIcon,
  onChangeColor,
  renameButtonRef,
}: {
  role: JobRoleDefinition;
  editing: boolean;
  renameValue: string;
  renameError: string | null;
  onStartRename: () => void;
  onRenameChange: (next: string) => void;
  onSaveRename: () => void;
  onCancelRename: () => void;
  onDelete: () => void;
  onChangeIcon: (icon: JobRoleIconId) => void;
  onChangeColor: (color: JobRoleColorToken) => void;
  renameButtonRef: (el: HTMLButtonElement | null) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const errorId = `lens-job-role-rename-error-${role.id}`;
  // Silver in the quiet look: there colour is kept for a state.
  const quiet = useSettingsLook();

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      onSaveRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      onCancelRename();
    }
  };

  return (
    <div
      className="lens-job-role-row"
      data-testid={`job-role-row-${role.id}`}
      data-settings-row={jobRoleRowId(role.id)}
    >
      <div className="lens-job-role-row-main">
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={quiet ? "lens-job-role-badge-btn" : `lens-job-role-badge-btn ${jobRoleColorClass(role.color)}`}
              aria-label={`Change icon and color for ${role.label}`}
              title="Change icon and color"
              style={quiet ? undefined : { color: jobRoleColorVar(role.color) }}
            >
              <JobRoleIcon icon={role.icon} size={14} />
            </button>
          </PopoverTrigger>
          <StylePickerPopoverContent
            selectedIcon={role.icon}
            selectedColor={role.color}
            onSelectIcon={(icon) => onChangeIcon(icon)}
            onSelectColor={(color) => onChangeColor(color)}
          />
        </Popover>

        {editing ? (
          <div className="lens-job-role-rename-wrap">
            <div className="lens-job-role-rename-controls">
              <Input
                autoFocus
                value={renameValue}
                aria-label={`Edit ${role.label} name`}
                aria-invalid={renameError ? "true" : undefined}
                aria-describedby={renameError ? errorId : undefined}
                className="lens-job-role-rename-input"
                maxLength={48}
                onChange={(event) => onRenameChange(event.target.value)}
                onKeyDown={handleRenameKeyDown}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Save ${role.label}`}
                onClick={onSaveRename}
              >
                <Check size={13} aria-hidden="true" />
                <span>Save</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Cancel rename"
                onClick={onCancelRename}
              >
                <X size={13} aria-hidden="true" />
                <span>Cancel</span>
              </Button>
            </div>
            {renameError ? (
              <div id={errorId} className="lens-job-role-error" role="alert">
                {renameError}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="lens-job-role-label-wrap">
            <span className="lens-job-role-label">{role.label}</span>
          </div>
        )}
      </div>

      {!editing ? (
        <div className="lens-job-role-row-actions">
          <button
            ref={renameButtonRef}
            type="button"
            className="lens-job-role-icon-action"
            aria-label={`Rename ${role.label}`}
            title={`Rename ${role.label}`}
            onClick={onStartRename}
          >
            <Pencil size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="lens-job-role-icon-action lens-job-role-icon-action--danger"
            aria-label={`Delete ${role.label}`}
            title={`Delete ${role.label}`}
            onClick={onDelete}
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

type HydrationState = Readonly<{ projectId: string; status: "loading" | "ready" | "error" }>;

/**
 * (Unified Settings): Settings > Job roles for the project picked in
 * the host Project picker. Loads only that project's roles; every edit writes
 * to that project alone.
 */
export function ProjectJobRolesPage({ projectId }: NativeSettingsRenderProps) {
  const [hydration, setHydration] = useState<HydrationState | null>(null);
  const quiet = useSettingsLook();

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    setHydration({ projectId, status: "loading" });
    hydrateProjectJobRoles(projectId).then(
      () => {
        if (live) setHydration({ projectId, status: "ready" });
      },
      () => {
        if (live) setHydration({ projectId, status: "error" });
      },
    );
    return () => {
      live = false;
    };
  }, [projectId]);

  if (!projectId) {
    return (
      <div className="lens-settings-stack">
        <SettingsGroup title="Role library" rowId={JOB_ROLES_ROWS.library}>
          <div className="lens-job-role-empty">
            Choose a project to see and edit its job roles.
          </div>
        </SettingsGroup>
      </div>
    );
  }
  const status = hydration?.projectId === projectId ? hydration.status : "loading";
  if (status === "loading") {
    if (quiet) return <div data-lens-opening-pending="" className="lens-job-role-place" />;
    return (
      <div className="lens-settings-stack">
        <SettingsGroup title="Role library" rowId={JOB_ROLES_ROWS.library}>
          <div data-lens-opening-pending="" className="lens-job-role-empty" role="status">
            Loading this project&rsquo;s roles…
          </div>
        </SettingsGroup>
      </div>
    );
  }
  // Keyed by project: rename drafts and Undo never carry over to another project.
  return (
    <ProjectJobRolesEditor
      key={projectId}
      projectId={projectId}
      loadFailed={status === "error"}
    />
  );
}

function ProjectJobRolesEditor({
  projectId,
  loadFailed,
}: {
  projectId: string;
  loadFailed: boolean;
}) {
  const roles = useProjectJobRoles(projectId);
  const quiet = useSettingsLook();
  const [newLabel, setNewLabel] = useState("");
  const [newIcon, setNewIcon] = useState<JobRoleIconId>("tag");
  const [newColor, setNewColor] = useState<JobRoleColorToken>("blue");
  const [newPickerOpen, setNewPickerOpen] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [lastDeleted, setLastDeleted] = useState<{
    role: JobRoleDefinition;
    index: number;
  } | null>(null);
  const renameButtonRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const pendingFocusRoleIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!editingId && pendingFocusRoleIdRef.current) {
      const targetId = pendingFocusRoleIdRef.current;
      pendingFocusRoleIdRef.current = null;
      renameButtonRefs.current.get(targetId)?.focus({ preventScroll: true });
    }
  }, [editingId, roles]);

  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    try {
      addProjectJobRole(projectId, { label: newLabel, icon: newIcon, color: newColor });
      setNewLabel("");
      setAddError(null);
      setNewPickerOpen(false);
    } catch (error) {
      setAddError(error instanceof Error ? error.message : String(error));
    }
  };

  const startRename = (role: JobRoleDefinition) => {
    setEditingId(role.id);
    setRenameValue(role.label);
    setRenameError(null);
  };

  const saveRename = (id: string) => {
    try {
      updateProjectJobRole(projectId, id, { label: renameValue });
      pendingFocusRoleIdRef.current = id;
      setEditingId(null);
      setRenameError(null);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    }
  };

  const cancelRename = (restoreFocus = false) => {
    if (restoreFocus && editingId) {
      pendingFocusRoleIdRef.current = editingId;
    }
    setEditingId(null);
    setRenameValue("");
    setRenameError(null);
  };

  const handleDelete = (id: string) => {
    const index = roles.findIndex((role) => role.id === id);
    const deleted = deleteProjectJobRole(projectId, id);
    if (deleted) {
      setLastDeleted({ role: deleted, index: Math.max(0, index) });
    }
    if (editingId === id) {
      cancelRename(false);
    }
  };

  const handleUndoDelete = () => {
    if (!lastDeleted) return;
    try {
      restoreProjectJobRole(projectId, lastDeleted.role, lastDeleted.index);
      setLastDeleted(null);
      setAddError(null);
    } catch (error) {
      setAddError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleReset = () => {
    resetProjectJobRoles(projectId);
    setAddError(null);
    setLastDeleted(null);
    cancelRename(false);
  };

  return (
    <div className="lens-settings-stack">
      {loadFailed ? (
        <p className="lens-job-role-error" role="alert">
          Couldn&rsquo;t load this project&rsquo;s saved roles. Showing the copy on this device.
        </p>
      ) : null}
      <SettingsGroup
        title="Role library"
        rowId={JOB_ROLES_ROWS.library}
        count={roles.length}
        hint={quiet ? "Only this project uses them. What a role knows and does is set in the project."
          : "Only this project uses these roles. Skills and Jobs for a role are set in the project's Control Center → Roles."}
        actions={
          <div className="lens-job-role-group-actions">
            {quiet ? null : <span className="lens-job-role-count-tag">
              {roles.length} {roles.length === 1 ? "role" : "roles"}
            </span>}
            <Button type="button" variant="ghost" size="sm" onClick={handleReset} data-settings-row={JOB_ROLES_ROWS.reset}>
              <RotateCcw size={13} aria-hidden="true" />
              <span>{quiet ? "Start over" : "Reset to defaults"}</span>
            </Button>
          </div>
        }
      >
        <form className="lens-job-role-add-bar" onSubmit={handleAdd} noValidate data-settings-row={JOB_ROLES_ROWS.add}>
          <div className="lens-job-role-add-controls">
            <Popover open={newPickerOpen} onOpenChange={setNewPickerOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className={quiet ? "lens-job-role-style-btn" : `lens-job-role-style-btn ${jobRoleColorClass(newColor)}`}
                  aria-label="Pick icon and color for new role"
                  title="Pick icon and color"
                  style={quiet ? undefined : { color: jobRoleColorVar(newColor) }}
                >
                  <JobRoleIcon icon={newIcon} size={14} />
                  <ChevronDown size={11} className="lens-job-role-style-chev" aria-hidden="true" />
                </button>
              </PopoverTrigger>
              <StylePickerPopoverContent
                selectedIcon={newIcon}
                selectedColor={newColor}
                onSelectIcon={setNewIcon}
                onSelectColor={setNewColor}
              />
            </Popover>

            <Input
              type="text"
              value={newLabel}
              aria-label="New job role name"
              aria-invalid={addError ? "true" : undefined}
              aria-describedby={addError ? "lens-job-role-add-error" : undefined}
              placeholder={quiet ? "New role, for example Security" : "Add job role (e.g. Security, Release Lead)…"}
              maxLength={48}
              className="lens-job-role-add-input"
              onChange={(event) => {
                setNewLabel(event.target.value);
                if (addError) setAddError(null);
              }}
            />

            <Button type="submit" size="sm">
              <Plus size={13} aria-hidden="true" />
              <span>{quiet ? "Add" : "Add role"}</span>
            </Button>
          </div>
          {addError ? (
            <div id="lens-job-role-add-error" className="lens-job-role-error" role="alert">
              {addError}
            </div>
          ) : null}
        </form>

        {lastDeleted ? (
          <div className="lens-job-role-undo-banner" role="status">
            <span className="lens-job-role-undo-text">
              {quiet ? <>&ldquo;{lastDeleted.role.label}&rdquo; is deleted. Agents with this role now have none.</>
                : <>Deleted &ldquo;{lastDeleted.role.label}&rdquo; from this project. Members with this role now show as Unassigned.</>}
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={handleUndoDelete}>
              <Undo2 size={13} aria-hidden="true" />
              <span>Undo</span>
            </Button>
          </div>
        ) : null}

        {roles.length === 0 ? (
          <div className="lens-job-role-empty">
            This project has no job roles. Add one above or reset to defaults.
          </div>
        ) : (
          roles.map((role) => (
            <JobRoleRow
              key={role.id}
              role={role}
              editing={editingId === role.id}
              renameValue={editingId === role.id ? renameValue : role.label}
              renameError={editingId === role.id ? renameError : null}
              onStartRename={() => startRename(role)}
              onRenameChange={(next) => {
                setRenameValue(next);
                if (renameError) setRenameError(null);
              }}
              onSaveRename={() => saveRename(role.id)}
              onCancelRename={() => cancelRename(true)}
              onDelete={() => handleDelete(role.id)}
              onChangeIcon={(icon) => updateProjectJobRole(projectId, role.id, { icon })}
              onChangeColor={(color) => updateProjectJobRole(projectId, role.id, { color })}
              renameButtonRef={(el) => {
                if (el) {
                  renameButtonRefs.current.set(role.id, el);
                } else {
                  renameButtonRefs.current.delete(role.id);
                }
              }}
            />
          ))
        )}
      </SettingsGroup>

      {quiet ? null : <p className="lens-job-role-footer-note">
        Gateway access permissions (admin, human, system, agent) are managed separately by the Gateway.
      </p>}
    </div>
  );
}
