import { useRef, useState } from "react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { ChevronDown } from "lucide-react";
import {
  DEFAULT_JOB_ROLES,
  isProjectRetiredJobRoleId,
  useProjectJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { JobRoleIcon, jobRoleColorVar } from "@/ui/design/patterns/badges/jobRoleVisuals";
import "./firstChatRoles.css";

const shownRoles = ["pm", "designer", "builder-backend", "builder-ui", "reviewer", "researcher"];

export function firstChatRoleText(role: string | null) {
  switch (role) {
    case "pm": return { greeting: "your PM", placeholder: "What are we planning?", does: "Plans, and hands out the work" };
    case "designer": return { greeting: "your designer", placeholder: "What should I draw?", does: "Draws, and keeps the look" };
    case "builder-backend": return { greeting: "your backend builder", placeholder: "What should I build?", does: "Builds what is under the screen" };
    case "builder-ui": return { greeting: "your UI builder", placeholder: "What should I build?", does: "Builds the screens" };
    case "reviewer": return { greeting: "your reviewer", placeholder: "What should I review?", does: "Reads changes, finds what breaks" };
    case "evaluator": return { greeting: "your evaluator", placeholder: "What should I measure?", does: "Measures how well it works" };
    case "integrator": return { greeting: "your integrator", placeholder: "What should I merge?", does: "Brings finished work together" };
    case "researcher": return { greeting: "your researcher", placeholder: "What do you want to know?", does: "Finds things out" };
    case "assistant": return { greeting: "your assistant", placeholder: "How can I help?", does: "Helps with anything" };
    default: return { greeting: "", placeholder: "How can I help?", does: "" };
  }
}

type FirstChatRolesProps = {
  role: string | null;
  onRole(id: string | null): void;
  project: string;
  projects: readonly { id: string; name: string }[];
  onProject(id: string): void;
  onCreateProject?(name: string): Promise<void>;
  busy: boolean;
  opening: boolean;
};

export function FirstChatRoles({
  role, onRole, project, projects, onProject, onCreateProject, busy, opening,
}: FirstChatRolesProps) {
  const active = useProjectJobRoles(project);
  const roles = DEFAULT_JOB_ROLES.filter(({ id }) =>
    (shownRoles.includes(id) || id === role) && active.some(item => item.id === id) && !isProjectRetiredJobRoleId(project, id));
  // A role from the setup card may be one that only this project knows.
  const own = active.find(item => item.id === role);
  if (own && !roles.some(item => item.id === own.id)) roles.push(own);
  const current = projects.find(item => item.id === project);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const creating = useRef(false);

  async function saveProject() {
    if (busy || creating.current || !onCreateProject) return;
    const name = draft?.trim();
    if (!name) {
      setDraft(null);
      return;
    }
    creating.current = true;
    setError(null);
    try {
      await onCreateProject(name);
      setDraft(null);
    } catch (reason) {
      setError(humanErrorMessage(reason, "Could not create project."));
    } finally {
      creating.current = false;
    }
  }

  return (
    <div className="nx-first-roles" data-opening={opening}>
      <div className="nx-first-role-grid" role="group" aria-label="Agent role">
        {roles.map(({ id, label, icon, color }, index) => (
          <button key={id} type="button" disabled={busy} aria-pressed={role === id}
            style={opening ? { animationDelay: `${900 + index * 70}ms` } : undefined}
            onClick={() => onRole(role === id ? null : id)}>
            <JobRoleIcon icon={icon} size={16}
              style={role === id ? { color: jobRoleColorVar(color) } : undefined} />
            <span>{label}</span>
          </button>
        ))}
      </div>
      <p className="nx-first-role-project">
        {draft !== null ? (
          <input autoFocus aria-label="Project name" placeholder="Project name"
            maxLength={40} value={draft} spellCheck={false} readOnly={busy}
            aria-invalid={!!error}
            onChange={event => { setDraft(event.target.value); setError(null); }}
            onBlur={() => { if (!error) void saveProject(); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || busy || creating.current) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setDraft(null);
                setError(null);
              } else if (event.key === "Enter") {
                event.preventDefault();
                void saveProject();
              }
            }} />
        ) : projects.length ? (
          <>
            {current && "In "}
            <label>
              <span>{current?.name ?? "No project"}</span>
              <ChevronDown size={12} aria-hidden="true" />
              <select aria-label="Project" value={project} disabled={busy}
                onChange={event => {
                  const select = event.currentTarget;
                  if (select.selectedOptions[0]?.hasAttribute("data-create")) setDraft("");
                  else onProject(select.value);
                }}>
                <option value="">No project</option>
                {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                {onCreateProject && <option data-create="" value="__create__">Create a new project</option>}
              </select>
            </label>
          </>
        ) : (
          <>
            No project yet.{" "}
            {onCreateProject && <button type="button" disabled={busy}
              onClick={() => setDraft("")}>Create a new project</button>}
          </>
        )}
        {error && <span role="alert">{error}</span>}
      </p>
    </div>
  );
}
