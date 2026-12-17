import { useId, useRef, useState, type ReactNode } from "react";
import type { Project, ProjectDetail } from "@/runtime/types/projects";
import { currentActionItemsVisit, getProject, openSettingsLink, updateProject } from "@/ui/extensions/host";
import { Button } from "@/ui/design/primitives";
import type { ActiveProjectDashboardTab, ProjectIntegrationTabEntry } from "./projectDashboardTabs";
import { PROJECT_ICONS, projectIconForValue } from "@/ui/design/projectIcons";
import { Archive, Folder, SwatchBook, Palette, Shield, IdCard, Users, UsersRound } from "lucide-react";
import type { TeamTicket } from "./team/teamModel";
import { ProjectTeam } from "./team/ProjectTeam";
import "./projectWorkspace.css";
import { COVERS, ProjectLandscape, coverIndex } from "@/ui/design/ProjectLandscape";
import { ProjectManagerControl } from "./ProjectManagerControl";
import { ClosePolicy } from "./ProjectPolicies";
import "./project-sections.css";

/** Settings deep-link target owned by the Action Board plugin (C15 addendum). */
const JIRA_ROUTING_PAGE = "plugin:lens.action-board:jira-routing";

const trustOptions = {
  allow_cross_resource_file_ops: "Allow file operations across resources",
  allow_shell_in_trusted_repos: "Allow shell in trusted repositories",
  allow_network_connectors: "Allow network connectors",
  require_review_for_external_write: "Require review before external writes",
};
const buildFields = {
  runner: "Runner", merger: "Merger", deploy: "Deploy", verify: "Verify",
  retentionDays: "Retention (days)", quietDays: "Quiet limit (days)",
};
export function buildProfile(project: Project) {
  const value = project.metadata?.buildProfile;
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function ProjectSettings({ defaultCover, detail, entries, board, go, onSaved, children, onThemes, folders, tickets, openTicket }: {
  onThemes?(): void;
  /** The project's board tickets for the Team page's Work tab; null when the board is unavailable. */
  tickets?: readonly TeamTicket[] | null;
  openTicket?(id: string): void;
  folders?: ReactNode;
  defaultCover?: string;
  detail: ProjectDetail;
  entries: readonly ProjectIntegrationTabEntry[];
  board: boolean;
  go(tab: ActiveProjectDashboardTab): void;
  onSaved(project: Project): void;
  children: ReactNode;
}) {
  const project = detail.project;
  const [page, setPage] = useState("Profile");
  const [mark, setMark] = useState(project.icon ?? "");
  const ProjectIcon = projectIconForValue(mark);
  const [cover, setCover] = useState(String(project.metadata?.cover ?? ""));
  const [confirming, setConfirming] = useState(false);
  const sections = [
    ["Profile", IdCard], ["Integrations", Folder], ["Team", UsersRound], ["Agents & Channels", Users],
    ["Access & Instructions", Shield], ["Archive", Archive],
  ] as const;
  const formId = useId();
  const visit = currentActionItemsVisit();
  const owned = entries.find(entry => entry.owned.integration.projectManagerDeclaration)?.owned;
  const [message, status] = useState("");
  const saving = useRef(false);
  const profile = buildProfile(project);
  const trust = project.trust_policy;
  async function save(fields: FormData) {
    if (saving.current || visit !== currentActionItemsVisit()) return;
    saving.current = true;
    status("Saving…");
    try {
      const latest = (await getProject(project.id)).project;
      if (currentActionItemsVisit() !== visit || latest.id !== project.id || latest.updated_at !== project.updated_at) {
        status("Project changed. Reopen Settings before saving.");
        return;
      }
      const patch: Parameters<typeof updateProject>[1] = {};
      const text = (key: string) => String(fields.get(key) ?? "").trim();
      if (!text("name")) { status("Enter a project name."); return; }
      for (const key of ["name", "purpose", "instructions", "icon", "color"] as const) {
        if (text(key) !== (project[key] ?? "")) patch[key] = text(key);
      }
      const nextTrust = { ...latest.trust_policy };
      for (const key of Object.keys(trustOptions) as (keyof typeof trustOptions)[]) {
        if (fields.has(key) !== Boolean(trust[key])) {
          nextTrust[key] = fields.has(key);
          patch.trust_policy = nextTrust;
        }
      }
      const nextProfile = { ...buildProfile(latest) };
      for (const key of Object.keys(buildFields)) {
        const value = text(key);
        if (value === String(profile[key] ?? "")) continue;
        if (!value) delete nextProfile[key];
        else nextProfile[key] = key.endsWith("Days") ? Number(value) : value;
        patch.metadata = { ...latest.metadata, buildProfile: nextProfile };
      }
      if (text("cover") !== (project.metadata?.cover ?? "")) {
        const metadata = { ...latest.metadata, ...patch.metadata };
        if (text("cover")) metadata.cover = text("cover");
        else delete metadata.cover;
        patch.metadata = metadata;
      }
      if (Object.keys(patch).length) {
        if (patch.metadata) {
          patch.expected_metadata = latest.metadata ?? {};
          patch.expected_status_revision = latest.status_revision;
        }
        const updated = await updateProject(project.id, patch);
        if (currentActionItemsVisit() !== visit) return;
        onSaved(updated);
      }
      status("Changes saved.");
    } catch { status("Could not save this project."); }
    finally { saving.current = false; }
  }
  async function archive() {
    if (!confirming || saving.current || visit !== currentActionItemsVisit()) return;
    saving.current = true;
    status("Saving…");
    try {
      const updated = await updateProject(project.id, {
        status: project.status === "archived" ? "active" : "archived",
        expected_status_revision: project.status_revision ?? 0,
      });
      if (currentActionItemsVisit() === visit && updated.id === project.id) {
        setConfirming(false);
        status(updated.status === "archived" ? "Project archived." : "Project restored.");
        onSaved(updated);
      }
    } catch { status("Project status could not be changed. Refresh and try again."); }
    finally { saving.current = false; }
  }
  if (page === "Team") {
    return <div className="project-sections project-settings pc-settings">
      <ProjectTeam projectId={project.id} projectName={project.name} projectIcon={ProjectIcon}
        coverIndex={coverIndex(project.id, cover || defaultCover)}
        tickets={tickets ?? null} onOpenTicket={openTicket} onSettings={() => setPage("Profile")} />
    </div>;
  }
  return <div className="project-sections project-settings pc-settings">
    <header><h1>Project settings</h1><p>{project.name}</p></header>
    <div className="pc-settings-body">
      <nav aria-label="Project settings">
        {sections.map(([title, Icon]) => <button type="button" key={title} aria-pressed={page === title}
          onClick={() => { setPage(title); setConfirming(false); }}><Icon size={17} />{title}</button>)}
        {onThemes && <button type="button" onClick={onThemes}><Palette size={17} />Themes</button>}
      </nav>
      <section>
        <form id={formId} onSubmit={event => { event.preventDefault(); void save(new FormData(event.currentTarget)); }}>
          <div hidden={page !== "Profile"}>
            <div className="pc-banner">
              <ProjectLandscape index={coverIndex(project.id, cover || defaultCover)} />
              <strong><ProjectIcon size={23} aria-hidden="true" />{project.name}</strong>
            </div>
            <input type="hidden" name="cover" value={cover} />
            <div role="group" aria-label="Cover" className="pc-covers">
              {COVERS.map((name, index) => <button key={name} type="button" aria-pressed={(cover || defaultCover) === name}
                aria-label={name} title={name} onClick={() => setCover(name)}><ProjectLandscape index={index} /></button>)}
              <details><summary aria-label="Appearance"><SwatchBook size={18} aria-hidden="true" /></summary>
                <div>
                  <Button type="button" variant="quiet" onClick={() => setCover("")}>Automatic cover</Button>
                  <input type="hidden" name="icon" value={mark} />
                  <div className="pc-icon-picker" role="group" aria-label="Project icon">
                    {PROJECT_ICONS.map(({ value, label, Icon }) => (
                      <button key={value} type="button" title={label} aria-label={label} aria-pressed={mark === value}
                        onClick={() => setMark(value)}><Icon size={18} aria-hidden="true" /></button>
                    ))}
                  </div>
                  {mark && <Button type="button" variant="quiet" onClick={() => setMark("")}>Reset icon</Button>}
                  <label>Colour<input name="color" defaultValue={project.color ?? ""} /></label>
                </div>
              </details>
            </div>
            <label>Project name<input name="name" defaultValue={project.name} aria-required="true" /></label>
            <label>Purpose<textarea rows={2} name="purpose" defaultValue={project.purpose} /></label>
          </div>
          <div hidden={page !== "Access & Instructions"}>
          <details><summary>Instructions</summary>
            <textarea rows={5} name="instructions" aria-label="Instructions" defaultValue={project.instructions} />
          </details>
          {trust && <details><summary>Trust policy</summary>
            {(Object.keys(trustOptions) as (keyof typeof trustOptions)[]).map(key =>
              <label key={key}><input type="checkbox" name={key} defaultChecked={trust[key]} /> {trustOptions[key]}</label>)}
          </details>}
          </div>
          <div hidden={page !== "Integrations"}>
          {board && <details><summary>Tracks</summary><Button type="button" size="sm" onClick={() => go("action-board")}>Open Tasks</Button></details>}
          <details><summary>Repos and folders</summary><Button type="button" size="sm" onClick={() => go("coding-files")}>Manage folders</Button></details>
          </div>
          <div hidden={page !== "Agents & Channels"}>
          <details open><summary>Agents and channels</summary>
            {entries.length ? entries.map(entry => <Button key={entry.id} type="button" size="sm" onClick={() => go(entry.id)}>{entry.label}</Button>) : "No connected integrations."}
          </details>
          </div>
          <div hidden={page !== "Access & Instructions"}>
          <details><summary>Build profile</summary>
            {Object.entries(buildFields).map(([key, label]) => <label key={key}>{label}
              <input type={key.endsWith("Days") ? "number" : "text"} min={1} name={key} defaultValue={String(profile[key] ?? "")} />
            </label>)}
          </details>
          </div>
        </form>
        {page === "Integrations" && folders}
        <div hidden={page !== "Access & Instructions"}>
        <details><summary>Roles and notices</summary>{children}</details>
        {board && page === "Access & Instructions" && <ClosePolicy projectId={project.id} />}
        </div>
        {page === "Agents & Channels" && <div>
        <div><h2>Project manager</h2>
        {owned ? <ProjectManagerControl projectId={project.id} links={detail.runtime_links}
          provider={{ status: "ready", pluginId: owned.extension.id, version: String(owned.integration.version), contract: owned.integration }}>
          {null}
        </ProjectManagerControl> : <p>No manager integration connected.</p>}</div>
        </div>}
        {page === "Integrations" && board && <div>
          {/* T-1768: Jira routing and Board sync moved to Settings > Action Board (v9). */}
          <h2>Jira routing</h2>
          <p>Choose this project's Jira connection, Jira project and status mapping.</p>
          <Button type="button" size="sm" onClick={() => openSettingsLink({
            pageId: JIRA_ROUTING_PAGE, section: "routing", row: "jira-connection", projectId: project.id,
          })}>Open Jira routing</Button>
        </div>}
        {page === "Archive" && <div>
          <p>{project.status === "archived" ? "Return this project to Projects." : "Move this project to Archived. You can restore it from Projects."}</p>
          <Button type="button" disabled={saving.current} onClick={() => confirming ? void archive() : setConfirming(true)}>
            {confirming ? "Confirm" : project.status === "archived" ? "Restore project" : "Archive project"}
          </Button>
          {confirming && <Button variant="quiet" onClick={() => setConfirming(false)}>Cancel</Button>}
        </div>}
        <footer><span role="status">{message}</span>{page !== "Archive" && <>
          <Button form={formId} type="reset" variant="quiet" onClick={() => {
            setCover(String(project.metadata?.cover ?? "")); status("");
          }}>Cancel</Button>
          <Button form={formId} type="submit" disabled={message === "Saving…"}>Save changes</Button>
        </>}</footer>
      </section>
    </div>
  </div>;
}
