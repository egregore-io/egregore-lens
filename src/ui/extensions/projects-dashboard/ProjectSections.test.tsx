// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PersistedActionItem, ProjectDetail } from "@/ui/extensions/host";
import type { ProjectRepoBranchesResult } from "@/runtime/types/projects";
import { codingRows } from "./ProjectCodingFiles";
import { ProjectSettings } from "./ProjectSettings";
import { ClosePolicy, ProjectSync } from "./ProjectPolicies";

const env = vi.hoisted(() => ({
  get: vi.fn(), update: vi.fn(), visit: 1, openSettingsLink: vi.fn(),
  board: { getSyncConfig: vi.fn(), setSyncConfig: vi.fn(), getClosePolicy: vi.fn(), setClosePolicy: vi.fn() },
}));
vi.mock("@/ui/extensions/host", () => ({
  currentActionItemsVisit: () => env.visit, currentActionItemsDoor: () => env.board,
  captureBoardIntent: () => env.visit, boardIntentCurrent: (visit: number) => visit === env.visit,
  dispatchBoardGesture: (_intent: number, write: () => Promise<unknown>) => write(),
  getProject: env.get, updateProject: env.update, openSettingsLink: env.openSettingsLink,
}));
vi.mock("./projectWorkspaces", () => ({isWorkspaceResource: vi.fn()}));
vi.mock("./ProjectManagerControl", () => ({ProjectManagerControl: vi.fn()}));
vi.mock("./team/ProjectTeam", () => ({ProjectTeam: vi.fn()}));
afterEach(() => { cleanup(); vi.resetAllMocks(); env.visit = 1; });

it("reads Projects and Board separately; switching Projects never writes the Board mode", async () => {
  env.board.getSyncConfig.mockImplementation(async pluginId => ({ ok:true,pluginId,mode:"local_only",conflictsCount:0 }));
  env.board.setSyncConfig.mockImplementation(async (pluginId, mode) => ({ ok:true,pluginId,mode,conflictsCount:0 }));
  render(<><ProjectSync pluginId="lens.projects" name="Projects"/><ProjectSync pluginId="lens.action-board" name="Board"/></>);
  expect(await screen.findAllByText("0 conflicts")).toHaveLength(2);
  expect(env.board.setSyncConfig).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(/Sync · Projects/), { target:{value:"self_hosted"} });
  await screen.findByText(/No replica connected/);
  expect(env.board.setSyncConfig.mock.calls).toEqual([["lens.projects","self_hosted"]]);
  expect((screen.getByLabelText(/Sync · Board/) as HTMLSelectElement).value).toBe("local_only");
});

it("retains the operator override and reports a close-policy refusal", async () => {
  const policy = { oversightOnlyKinds:["feature"],pmAllowedKinds:["chore"],operatorCanCloseAnything:true };
  env.board.getClosePolicy.mockResolvedValue({ok:true,policy,projectId:"p"});
  env.board.setClosePolicy.mockResolvedValue({ok:false,message:"Forbidden"});
  render(<ClosePolicy projectId="p"/>);
  fireEvent.click(screen.getByText("Close policy"));
  fireEvent.change(await screen.findByLabelText("PM allowed"), {target:{value:"chore, duplicate"}});
  fireEvent.click(screen.getByText("Save close policy"));
  await screen.findByRole("alert");
  expect(env.board.setClosePolicy).toHaveBeenCalledWith("p",{...policy,pmAllowedKinds:["chore","duplicate"]});
});

it("preserves unrelated project metadata and does not require Board to edit a project", async () => {
  const detail = { project: {id:"p",name:"Lens",updated_at:1,status_revision:3,metadata:{unrelated:1},trust_policy:{}} } as unknown as ProjectDetail;
  env.get.mockResolvedValue(detail);
  env.update.mockResolvedValue(detail.project);
  render(<ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>{null}</ProjectSettings>);
  fireEvent.change(screen.getByLabelText("Quiet limit (days)"),{target:{value:"5"}});
  fireEvent.click(screen.getByText("Save changes"));
  await waitFor(() => expect(env.update).toHaveBeenCalledWith("p",{expected_metadata:{unrelated:1},expected_status_revision:3,metadata:{unrelated:1,buildProfile:{quietDays:5}}}));
  expect(env.board.getClosePolicy).not.toHaveBeenCalled();
});

it("matches only current ticket links in this project; flags quiet worktrees, not main", () => {
  const now = 10*86400000;
  const repo = {project_id:"p",path:"/p",branches:[],worktrees:[{is_main:true},{path:"/tree"}]} as unknown as ProjectRepoBranchesResult;
  const ticket = { id:"a", egregoreProjectId:"p", updatedAt: now-3*86400000,
    boardLinks:[{fromId:"a",kind:"implemented_in",toType:"worktree",state:"active",toRef:"/tree"}] } as unknown as PersistedActionItem;
  const rows = codingRows(repo,[ticket,{...ticket,egregoreProjectId:"q"},{...ticket,idea:true}],2,now);
  expect(rows).toHaveLength(1);
  expect(rows[0].matches).toHaveLength(1);
  expect(rows[0].issue).toBe("Quiet for 3 days");
});

it("offers folder actions in Settings outside the project edit form", () => {
  const detail = { project: { id: "p", name: "Lens", metadata: {} } } as unknown as ProjectDetail;
  render(<ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}
    folders={<button>Link folder</button>}>{null}</ProjectSettings>);
  fireEvent.click(screen.getByRole("button", { name: "Integrations" }));
  expect(screen.getByRole("button", { name: "Link folder" }).closest("form")).toBeNull();
});

it("previews a cover without writing it and restores saved fields on cancel", () => {
  const detail = { project: { id: "p", name: "Lens", metadata: { cover: "Sail" } } } as unknown as ProjectDetail;
  render(<ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>{null}</ProjectSettings>);
  fireEvent.click(screen.getByRole("button", { name: "Forest" }));
  fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Draft" } });
  expect(screen.getByRole("button", { name: "Forest" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Sail" }).getAttribute("aria-pressed")).toBe("true");
  expect((screen.getByLabelText("Project name") as HTMLInputElement).value).toBe("Lens");
  expect(env.update).not.toHaveBeenCalled();
});

it("archives only after confirmation and fences the project revision", async () => {
  const detail = { project: { id: "p", name: "Lens", metadata: {}, status_revision: 7 } } as unknown as ProjectDetail;
  env.update.mockResolvedValue({ ...detail.project, status: "archived" });
  render(<ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>{null}</ProjectSettings>);
  fireEvent.click(screen.getByRole("button", { name: "Archive" }));
  fireEvent.click(screen.getByRole("button", { name: "Archive project" }));
  expect(env.update).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await screen.findByText("Project archived.");
  expect(env.update).toHaveBeenCalledWith("p", { status: "archived", expected_status_revision: 7 });
});

it("Integrations links to the project's Jira routing; Board sync and Jira moved to Settings > Action Board", () => {
  const detail = { project: { id: "p", name: "Lens", metadata: {} } } as unknown as ProjectDetail;
  render(<ProjectSettings detail={detail} entries={[]} board go={vi.fn()} onSaved={vi.fn()}>{null}</ProjectSettings>);
  fireEvent.click(screen.getByRole("button", { name: "Integrations" }));
  expect(screen.queryByLabelText(/Sync · Board/)).toBeNull();
  expect(screen.queryByLabelText("API token")).toBeNull();
  expect(screen.queryByText("Disconnect")).toBeNull();
  expect(env.board.getSyncConfig).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open Jira routing" }));
  expect(env.openSettingsLink).toHaveBeenCalledWith({
    pageId: "plugin:lens.action-board:jira-routing", section: "routing", row: "jira-connection", projectId: "p",
  });
});
