// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PersistedActionItem, ProjectDetail } from "@/ui/extensions/host";
import type { ProjectRepoBranchesResult } from "@/runtime/types/projects";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { codingRows } from "./ProjectCodingFiles";
import { ProjectSettings } from "./ProjectSettings";
import { PROJECT_COLOR_SWATCHES } from "./projectSettingsPalette";
import { ClosePolicy, ProjectSync } from "./ProjectPolicies";

const env = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  saveAsset: vi.fn(),
  readAsset: vi.fn(),
  clearAsset: vi.fn(),
  readTeamRoles: vi.fn(),
  readProjectGitStatus: vi.fn(),
  listJiraProjectLinks: vi.fn(),
  visit: 1,
  openSettingsLink: vi.fn(),
  board: { getSyncConfig: vi.fn(), setSyncConfig: vi.fn(), getClosePolicy: vi.fn(), setClosePolicy: vi.fn() },
}));
vi.mock("@/ui/extensions/host", () => ({
  currentActionItemsVisit: () => env.visit,
  currentActionItemsDoor: () => env.board,
  captureBoardIntent: () => env.visit,
  boardIntentCurrent: (visit: number) => visit === env.visit,
  dispatchBoardGesture: (_intent: number, write: () => Promise<unknown>) => write(),
  getProject: env.get,
  updateProject: env.update,
  saveProjectAsset: env.saveAsset,
  readProjectAsset: env.readAsset,
  clearProjectAsset: env.clearAsset,
  readTeamRoles: env.readTeamRoles,
  readProjectGitStatus: env.readProjectGitStatus,
  listJiraProjectLinks: env.listJiraProjectLinks,
  openSettingsLink: env.openSettingsLink,
}));
vi.mock("./projectWorkspaces", () => ({
  isWorkspaceResource: (r: { kind?: string }) => r.kind === "repo" || r.kind === "folder",
  folderPathProblem: (raw: string) => (raw.trim().startsWith("/") ? null : "Use a full path."),
}));
vi.mock("./ProjectManagerControl", () => ({ ProjectManagerControl: vi.fn(() => null) }));
vi.mock("./ProjectSettingsTeam", () => ({ ProjectSettingsTeam: vi.fn(() => null) }));
vi.mock("./team/ProjectTeam", () => ({ ProjectTeam: vi.fn(() => null) }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  env.visit = 1;
});

it("reads Projects and Board separately; switching Projects never writes the Board mode", async () => {
  env.board.getSyncConfig.mockImplementation(async (pluginId) => ({
    ok: true,
    pluginId,
    mode: "local_only",
    conflictsCount: 0,
  }));
  env.board.setSyncConfig.mockImplementation(async (pluginId, mode) => ({
    ok: true,
    pluginId,
    mode,
    conflictsCount: 0,
  }));
  render(
    <>
      <ProjectSync pluginId="lens.projects" name="Projects" />
      <ProjectSync pluginId="lens.action-board" name="Board" />
    </>,
  );
  expect(await screen.findAllByText("0 conflicts")).toHaveLength(2);
  expect(env.board.setSyncConfig).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(/Sync · Projects/), { target: { value: "self_hosted" } });
  await screen.findByText(/No replica connected/);
  expect(env.board.setSyncConfig.mock.calls).toEqual([["lens.projects", "self_hosted"]]);
  expect((screen.getByLabelText(/Sync · Board/) as HTMLSelectElement).value).toBe("local_only");
});

it("retains the operator override and reports a close-policy refusal", async () => {
  const policy = { oversightOnlyKinds: ["feature"], pmAllowedKinds: ["chore"], operatorCanCloseAnything: true };
  env.board.getClosePolicy.mockResolvedValue({ ok: true, policy, projectId: "p" });
  env.board.setClosePolicy.mockResolvedValue({ ok: false, message: "Forbidden" });
  render(<ClosePolicy projectId="p" />);
  fireEvent.click(screen.getByText("Close policy"));
  fireEvent.change(await screen.findByLabelText("PM allowed"), { target: { value: "chore, duplicate" } });
  fireEvent.click(screen.getByText("Save close policy"));
  await screen.findByRole("alert");
  expect(env.board.setClosePolicy).toHaveBeenCalledWith("p", { ...policy, pmAllowedKinds: ["chore", "duplicate"] });
});

it("preserves unrelated project metadata when saving Quiet after immediately without Board", async () => {
  const detail = {
    project: { id: "p", name: "Lens", updated_at: 1, status_revision: 3, metadata: { unrelated: 1 }, trust_policy: {} },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  env.get.mockResolvedValue(detail);
  env.update.mockResolvedValue({ ...detail.project, updated_at: 2, metadata: { unrelated: 1, buildProfile: { quietDays: 5 } } });
  render(
    <ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>
      {null}
    </ProjectSettings>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Folders/ }));
  const trigger = screen.getByRole("button", { name: /Quiet after/ });
  fireEvent.pointerDown(trigger);
  fireEvent.click(trigger);
  const fiveDays = await screen.findByRole("menuitemradio", { name: "5 days" });
  fireEvent.click(fiveDays);
  await waitFor(() =>
    expect(env.update).toHaveBeenCalledWith("p", {
      expected_metadata: { unrelated: 1 },
      expected_status_revision: 3,
      metadata: { unrelated: 1, buildProfile: { quietDays: 5 } },
    }),
  );
  expect(env.board.getClosePolicy).not.toHaveBeenCalled();
});

it("matches only current ticket links in this project; flags quiet worktrees, not main", () => {
  const now = 10 * 86400000;
  const repo = {
    project_id: "p",
    path: "/p",
    branches: [],
    worktrees: [{ is_main: true }, { path: "/tree" }],
  } as unknown as ProjectRepoBranchesResult;
  const ticket = {
    id: "a",
    egregoreProjectId: "p",
    updatedAt: now - 3 * 86400000,
    boardLinks: [{ fromId: "a", kind: "implemented_in", toType: "worktree", state: "active", toRef: "/tree" }],
  } as unknown as PersistedActionItem;
  const rows = codingRows(repo, [ticket, { ...ticket, egregoreProjectId: "q" }, { ...ticket, idea: true }], 2, now);
  expect(rows).toHaveLength(1);
  expect(rows[0].matches).toHaveLength(1);
  expect(rows[0].issue).toBe("Quiet for 3 days");
});

it("offers folder actions in Folders panel outside any form", () => {
  const detail = {
    project: { id: "p", name: "Lens", metadata: {} },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  render(
    <ProjectSettings
      detail={detail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={vi.fn()}
      folders={<button>Link folder</button>}
    >
      {null}
    </ProjectSettings>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Folders/ }));
  expect(screen.getByRole("button", { name: "Link folder" }).closest("form")).toBeNull();
});

it("saves colour, cover, icon, name and purpose immediately in General and draws Deco line covers in Deco", async () => {
  const detail = {
    project: { id: "p", name: "Lens", purpose: "", updated_at: 10, status_revision: 2, metadata: { cover: "Sail" } },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  let current = { ...detail.project };
  env.get.mockImplementation(async () => ({ project: current }));
  env.update.mockImplementation(async (_id, patch) => {
    current = {
      ...current,
      ...patch,
      updated_at: current.updated_at + 1,
      metadata: patch.metadata ?? current.metadata,
    };
    return current;
  });
  const onSaved = vi.fn();
  const onThemes = vi.fn();
  const { container } = render(
    <ThemeScope value={{ "data-pc-design": "deco" }}>
      <ProjectSettings
        detail={detail}
        entries={[]}
        board={false}
        go={vi.fn()}
        onSaved={onSaved}
        onThemes={onThemes}
      >
        {null}
      </ProjectSettings>
    </ThemeScope>,
  );

  // Obsidian Deco draws the six covers as line figures, not Starlight landscapes.
  expect(container.querySelectorAll(".ps-cover-btn svg.lens-deco-cover-art")).toHaveLength(6);

  // Clicking a ready colour swatch saves immediately.
  const sage = PROJECT_COLOR_SWATCHES.find((s) => s.label === "Sage green")!;
  fireEvent.click(screen.getByRole("button", { name: "Sage green" }));
  await waitFor(() => expect(env.update).toHaveBeenCalledWith("p", { color: sage.hex }));

  // Clicking a cover saves immediately with expected_metadata and expected_status_revision.
  fireEvent.click(screen.getByRole("button", { name: "Forest" }));
  await waitFor(() =>
    expect(env.update).toHaveBeenCalledWith("p", {
      metadata: { cover: "Forest" },
      expected_metadata: { cover: "Sail" },
      expected_status_revision: 2,
    }),
  );

  // Clicking Theme opens onThemes.
  fireEvent.click(screen.getByRole("button", { name: "Same as Lens" }));
  expect(onThemes).toHaveBeenCalledTimes(1);

  // No Save button exists in General.
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

it("refuses to overwrite when the project changed meanwhile and fences late answers on visit change", async () => {
  const detail = {
    project: { id: "p", name: "Lens", updated_at: 10, status_revision: 2, metadata: {} },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  env.get.mockResolvedValue({ project: { ...detail.project, updated_at: 99 } });
  render(
    <ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>
      {null}
    </ProjectSettings>,
  );
  const nameField = screen.getByLabelText("Name");
  fireEvent.change(nameField, { target: { value: "Renamed" } });
  fireEvent.blur(nameField);
  await screen.findByText("Project changed. Reopen Settings before saving.");
  expect(env.update).not.toHaveBeenCalled();
});

it("renders imported SVG icons as a CSS mask rather than inline SVG markup", async () => {
  const svgDataUrl = "data:image/svg+xml;base64,PHN2Zy8+";
  const detail = {
    project: {
      id: "p",
      name: "Lens",
      updated_at: 5,
      status_revision: 1,
      metadata: { customIcon: { file: "icon-abcdef123456.svg", mime: "image/svg+xml", sha256: "a".repeat(64) } },
    },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  env.readAsset.mockResolvedValue({
    slot: "icon",
    file: "icon-abcdef123456.svg",
    mime: "image/svg+xml",
    sha256: "a".repeat(64),
    data_url: svgDataUrl,
  });

  render(
    <ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>
      {null}
    </ProjectSettings>,
  );

  const ownIconBtn = await screen.findByRole("button", { name: "Your own icon" });
  expect(within(ownIconBtn).queryByRole("img")).toBeNull();
  expect(ownIconBtn.querySelector("svg")).toBeNull();
  expect(ownIconBtn.querySelector("span.ps-own-icon-svg")).toBeTruthy();
});

it("archives only after confirmation and fences the project revision", async () => {
  const detail = {
    project: { id: "p", name: "Lens", metadata: {}, status_revision: 7 },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  env.update.mockResolvedValue({ ...detail.project, status: "archived" });
  render(
    <ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>
      {null}
    </ProjectSettings>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Archive" }));
  expect(env.update).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await screen.findByText("Project archived.");
  expect(env.update).toHaveBeenCalledWith("p", { status: "archived", expected_status_revision: 7 });
});

it("Connections links to the project's Jira routing without Board sync or API token fields", async () => {
  env.listJiraProjectLinks.mockResolvedValue({ ok: true, links: [] });
  const detail = {
    project: { id: "p", name: "Lens", metadata: {} },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  render(
    <ProjectSettings detail={detail} entries={[]} board go={vi.fn()} onSaved={vi.fn()}>
      {null}
    </ProjectSettings>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Connections/ }));
  expect(screen.getByText("Jira").closest(".lens-row")?.textContent).toContain("Not connected");
  expect(screen.queryByLabelText(/Sync · Board/)).toBeNull();
  expect(screen.queryByLabelText("API token")).toBeNull();
  expect(screen.queryByText("Disconnect")).toBeNull();
  expect(env.board.getSyncConfig).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(env.openSettingsLink).toHaveBeenCalledWith({
    pageId: "plugin:lens.action-board:jira-routing",
    section: "routing",
    row: "jira-connection",
    projectId: "p",
  });
});

it("Connections shows the linked Jira project name when connected", async () => {
  env.listJiraProjectLinks.mockResolvedValue({
    ok: true,
    links: [{ projectId: "p", jiraProjectKey: "ENG", jiraProjectName: "Engineering" }],
  });
  const detail = {
    project: { id: "p", name: "Lens", metadata: {} },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  render(<ProjectSettings detail={detail} entries={[]} board go={vi.fn()} onSaved={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: /^Connections/ }));
  expect(await screen.findByText("Engineering (ENG)")).toBeTruthy();
});

it("Folders renders linked repos with Open, Unlink, and inline Link folder actions", async () => {
  const onOpen = vi.fn();
  const onDetach = vi.fn();
  const onLink = vi.fn().mockResolvedValue({ status: "linked", resourceId: "r2" });
  const detail = {
    project: { id: "p", name: "Lens", metadata: {} },
    resources: [
      { id: "r1", project_id: "p", kind: "repo", label: "egregore-lens", path: "/repos/lens", uri: "file:///repos/lens", role: "primary", trust_level: "write", metadata: {} },
    ],
    runtime_links: [],
  } as unknown as ProjectDetail;
  render(
    <ProjectSettings
      detail={detail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={vi.fn()}
      onOpenFolder={onOpen}
      onDetachFolder={onDetach}
      onLinkFolder={onLink}
    >
      {null}
    </ProjectSettings>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Folders/ }));
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(onOpen).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Unlink egregore-lens" }));
  expect(onDetach).toHaveBeenCalledWith("r1");
  fireEvent.click(screen.getByRole("button", { name: "Link folder" }));
  fireEvent.change(screen.getByLabelText("Folder path"), { target: { value: "/repos/extra" } });
  fireEvent.click(screen.getByRole("button", { name: "Link" }));
  await waitFor(() => expect(onLink).toHaveBeenCalledWith("/repos/extra"));
});

it("preserves dirty Name and Purpose drafts across same-project refreshes", () => {
  const detail = {
    project: { id: "p", name: "Lens", purpose: "Original purpose", updated_at: 10, status_revision: 2, metadata: {} },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  const { rerender } = render(
    <ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>
      {null}
    </ProjectSettings>,
  );

  const nameField = screen.getByLabelText("Name") as HTMLInputElement;
  const purposeField = screen.getByLabelText("Purpose") as HTMLInputElement;
  fireEvent.change(nameField, { target: { value: "Unsaved Lens" } });
  fireEvent.change(purposeField, { target: { value: "Unsaved purpose" } });

  // Background refresh for the same project arrives while fields are dirty.
  const refreshed = {
    ...detail,
    project: { ...detail.project, updated_at: 11, metadata: { cover: "Forest" } },
  } as unknown as ProjectDetail;
  rerender(
    <ProjectSettings detail={refreshed} entries={[]} board={false} go={vi.fn()} onSaved={vi.fn()}>
      {null}
    </ProjectSettings>,
  );

  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Unsaved Lens");
  expect((screen.getByLabelText("Purpose") as HTMLInputElement).value).toBe("Unsaved purpose");
});

it("persists Name blur save even when navigating away before the save resolves", async () => {
  const detail = {
    project: { id: "p", name: "Lens", purpose: "", updated_at: 10, status_revision: 2, metadata: {} },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  let resolveGet: ((value: ProjectDetail) => void) | null = null;
  env.get.mockImplementation(
    () =>
      new Promise<ProjectDetail>((resolve) => {
        resolveGet = resolve;
      }),
  );
  env.update.mockResolvedValue({ ...detail.project, name: "Renamed on leave", updated_at: 11 });
  const onSaved = vi.fn();

  const { unmount } = render(
    <ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={onSaved}>
      {null}
    </ProjectSettings>,
  );

  const nameField = screen.getByLabelText("Name");
  fireEvent.change(nameField, { target: { value: "Renamed on leave" } });
  fireEvent.blur(nameField);
  // Navigate away immediately (unmount + visit bump) before getProject even starts.
  env.visit = 2;
  unmount();

  await waitFor(() => expect(resolveGet).not.toBeNull());
  resolveGet!(detail);
  await waitFor(() => expect(env.update).toHaveBeenCalledWith("p", { name: "Renamed on leave" }));
  expect(onSaved).not.toHaveBeenCalled();
});

it("keeps newer Name and Purpose edits when an earlier blur save resolves and rerenders", async () => {
  const initialProject = {
    id: "p",
    name: "Lens",
    purpose: "Initial purpose",
    updated_at: 10,
    status_revision: 2,
    metadata: {},
  };
  const detail = {
    project: initialProject,
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;

  let resolveNameUpdate: ((value: unknown) => void) | null = null;
  let resolvePurposeUpdate: ((value: unknown) => void) | null = null;
  let currentProject = { ...initialProject };

  env.get.mockImplementation(async () => ({ project: currentProject }));
  env.update.mockImplementation(
    (_id: string, patch: { name?: string; purpose?: string }) =>
      new Promise((resolve) => {
        if (patch.name !== undefined) {
          resolveNameUpdate = resolve;
        } else if (patch.purpose !== undefined) {
          resolvePurposeUpdate = resolve;
        }
      }),
  );

  const savedHistory: Array<typeof initialProject> = [];
  const { rerender } = render(
    <ProjectSettings
      detail={detail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={(next) => savedHistory.push(next as typeof initialProject)}
    >
      {null}
    </ProjectSettings>,
  );

  // Blur "First", hold env.update, type "Second", release "First", rerender its saved detail.
  const nameField = screen.getByLabelText("Name") as HTMLInputElement;
  fireEvent.change(nameField, { target: { value: "First" } });
  fireEvent.blur(nameField);
  await waitFor(() => expect(resolveNameUpdate).not.toBeNull());

  fireEvent.change(nameField, { target: { value: "Second" } });

  const savedFirst = { ...currentProject, name: "First", updated_at: 11 };
  currentProject = savedFirst;
  resolveNameUpdate!(savedFirst);
  await waitFor(() => expect(savedHistory).toHaveLength(1));

  rerender(
    <ProjectSettings
      detail={{ ...detail, project: savedFirst } as unknown as ProjectDetail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={(next) => savedHistory.push(next as typeof initialProject)}
    >
      {null}
    </ProjectSettings>,
  );
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Second");

  // Same fence holds for Purpose edits while an earlier Purpose blur save completes.
  const purposeField = screen.getByLabelText("Purpose") as HTMLInputElement;
  fireEvent.change(purposeField, { target: { value: "First purpose" } });
  fireEvent.blur(purposeField);
  await waitFor(() => expect(resolvePurposeUpdate).not.toBeNull());

  fireEvent.change(purposeField, { target: { value: "Second purpose" } });

  const savedPurpose = { ...currentProject, purpose: "First purpose", updated_at: 12 };
  currentProject = savedPurpose;
  resolvePurposeUpdate!(savedPurpose);
  await waitFor(() => expect(savedHistory).toHaveLength(2));

  rerender(
    <ProjectSettings
      detail={{ ...detail, project: savedPurpose } as unknown as ProjectDetail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={(next) => savedHistory.push(next as typeof initialProject)}
    >
      {null}
    </ProjectSettings>,
  );
  expect((screen.getByLabelText("Purpose") as HTMLInputElement).value).toBe("Second purpose");
});

it("keeps edits reverted back to the original Name or Purpose while a prior save is in flight, with and without a second blur", async () => {
  const initialProject = {
    id: "p",
    name: "Lens",
    purpose: "Initial purpose",
    updated_at: 10,
    status_revision: 2,
    metadata: {},
  };
  const detail = {
    project: initialProject,
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;

  let currentProject = { ...initialProject };
  const pendingUpdates: Array<{
    patch: { name?: string; purpose?: string };
    resolve: (value: typeof initialProject) => void;
  }> = [];

  env.get.mockImplementation(async () => ({ project: currentProject }));
  env.update.mockImplementation(
    (_id: string, patch: { name?: string; purpose?: string }) =>
      new Promise((resolve) => {
        pendingUpdates.push({ patch, resolve });
      }),
  );

  const savedHistory: Array<typeof initialProject> = [];
  const { rerender } = render(
    <ProjectSettings
      detail={detail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={(next) => savedHistory.push(next as typeof initialProject)}
    >
      {null}
    </ProjectSettings>,
  );

  // 1. Without a second blur: change Name to "First", blur, revert draft to "Lens", resolve "First" + rerender.
  const nameField = screen.getByLabelText("Name") as HTMLInputElement;
  fireEvent.change(nameField, { target: { value: "First" } });
  fireEvent.blur(nameField);
  await waitFor(() => expect(pendingUpdates).toHaveLength(1));

  fireEvent.change(nameField, { target: { value: "Lens" } });
  const savedFirst = { ...currentProject, name: "First", updated_at: 11 };
  currentProject = savedFirst;
  pendingUpdates[0]!.resolve(savedFirst);
  await waitFor(() => expect(savedHistory).toHaveLength(1));

  rerender(
    <ProjectSettings
      detail={{ ...detail, project: savedFirst } as unknown as ProjectDetail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={(next) => savedHistory.push(next as typeof initialProject)}
    >
      {null}
    </ProjectSettings>,
  );
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Lens");

  // 2. Without a second blur on Purpose: revert draft back to "Initial purpose" while "First purpose" is saving.
  const purposeField = screen.getByLabelText("Purpose") as HTMLInputElement;
  fireEvent.change(purposeField, { target: { value: "First purpose" } });
  fireEvent.blur(purposeField);
  await waitFor(() => expect(pendingUpdates).toHaveLength(2));

  fireEvent.change(purposeField, { target: { value: "Initial purpose" } });
  const savedFirstPurpose = { ...currentProject, purpose: "First purpose", updated_at: 12 };
  currentProject = savedFirstPurpose;
  pendingUpdates[1]!.resolve(savedFirstPurpose);
  await waitFor(() => expect(savedHistory).toHaveLength(2));

  rerender(
    <ProjectSettings
      detail={{ ...detail, project: savedFirstPurpose } as unknown as ProjectDetail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={(next) => savedHistory.push(next as typeof initialProject)}
    >
      {null}
    </ProjectSettings>,
  );
  expect((screen.getByLabelText("Purpose") as HTMLInputElement).value).toBe("Initial purpose");

  // 3. With a second blur while a save is in flight: blur "Second", revert to "First" and blur again -> compensating write runs!
  fireEvent.change(nameField, { target: { value: "Second" } });
  fireEvent.blur(nameField);
  await waitFor(() => expect(pendingUpdates).toHaveLength(3));

  fireEvent.change(nameField, { target: { value: "First" } });
  fireEvent.blur(nameField);

  const savedSecond = { ...currentProject, name: "Second", updated_at: 13 };
  currentProject = savedSecond;
  pendingUpdates[2]!.resolve(savedSecond);
  await waitFor(() => expect(pendingUpdates).toHaveLength(4));
  expect(pendingUpdates[3]!.patch).toEqual({ name: "First" });

  const savedReverted = { ...currentProject, name: "First", updated_at: 14 };
  currentProject = savedReverted;
  pendingUpdates[3]!.resolve(savedReverted);
  await waitFor(() => expect(savedHistory).toHaveLength(4));

  rerender(
    <ProjectSettings
      detail={{ ...detail, project: savedReverted } as unknown as ProjectDetail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={(next) => savedHistory.push(next as typeof initialProject)}
    >
      {null}
    </ProjectSettings>,
  );
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("First");

  // 4. With a second blur on Purpose while saving: compensating Purpose write runs cleanly too!
  fireEvent.change(purposeField, { target: { value: "Second purpose" } });
  fireEvent.blur(purposeField);
  await waitFor(() => expect(pendingUpdates).toHaveLength(5));

  fireEvent.change(purposeField, { target: { value: "First purpose" } });
  fireEvent.blur(purposeField);

  const savedSecondPurpose = { ...currentProject, purpose: "Second purpose", updated_at: 15 };
  currentProject = savedSecondPurpose;
  pendingUpdates[4]!.resolve(savedSecondPurpose);
  await waitFor(() => expect(pendingUpdates).toHaveLength(6));
  expect(pendingUpdates[5]!.patch).toEqual({ purpose: "First purpose" });

  const savedRevertedPurpose = { ...currentProject, purpose: "First purpose", updated_at: 16 };
  currentProject = savedRevertedPurpose;
  pendingUpdates[5]!.resolve(savedRevertedPurpose);
  await waitFor(() => expect(savedHistory).toHaveLength(6));
  expect((screen.getByLabelText("Purpose") as HTMLInputElement).value).toBe("First purpose");
});

it("advances acknowledged revision for queued Name and Purpose corrections after unmount while still blocking real conflicts", async () => {
  const initialProject = {
    id: "p",
    name: "Lens",
    purpose: "Initial purpose",
    updated_at: 10,
    status_revision: 2,
    metadata: {},
  };
  const detail = {
    project: initialProject,
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;

  let currentProject = { ...initialProject };
  const pendingUpdates: Array<{
    patch: { name?: string; purpose?: string };
    resolve: (value: typeof initialProject) => void;
  }> = [];

  env.get.mockImplementation(async () => ({ project: currentProject }));
  env.update.mockImplementation(
    (_id: string, patch: { name?: string; purpose?: string }) =>
      new Promise((resolve) => {
        pendingUpdates.push({ patch, resolve });
      }),
  );

  // 1. Name: blur "Second", blur compensating "Lens", unmount BEFORE "Second" resolves -> both persist!
  const onSavedName = vi.fn();
  render(
    <ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={onSavedName}>
      {null}
    </ProjectSettings>,
  );
  const nameField = screen.getByLabelText("Name");
  fireEvent.change(nameField, { target: { value: "Second" } });
  fireEvent.blur(nameField);
  await waitFor(() => expect(pendingUpdates).toHaveLength(1));

  fireEvent.change(nameField, { target: { value: "Lens" } });
  fireEvent.blur(nameField);
  cleanup();

  const savedSecond = { ...currentProject, name: "Second", updated_at: 11 };
  currentProject = savedSecond;
  pendingUpdates[0]!.resolve(savedSecond);

  await waitFor(() => expect(pendingUpdates).toHaveLength(2));
  expect(pendingUpdates[1]!.patch).toEqual({ name: "Lens" });
  const savedReverted = { ...currentProject, name: "Lens", updated_at: 12 };
  currentProject = savedReverted;
  pendingUpdates[1]!.resolve(savedReverted);
  await Promise.resolve();
  expect(onSavedName).not.toHaveBeenCalled();

  // 2. Purpose: blur "Updated purpose", blur compensating "Initial purpose", unmount BEFORE first resolves -> both persist!
  const onSavedPurpose = vi.fn();
  render(
    <ProjectSettings
      detail={{ ...detail, project: currentProject } as unknown as ProjectDetail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={onSavedPurpose}
    >
      {null}
    </ProjectSettings>,
  );
  const purposeField = screen.getByLabelText("Purpose");
  fireEvent.change(purposeField, { target: { value: "Updated purpose" } });
  fireEvent.blur(purposeField);
  await waitFor(() => expect(pendingUpdates).toHaveLength(3));

  fireEvent.change(purposeField, { target: { value: "Initial purpose" } });
  fireEvent.blur(purposeField);
  cleanup();

  const savedUpdatedPurpose = { ...currentProject, purpose: "Updated purpose", updated_at: 13 };
  currentProject = savedUpdatedPurpose;
  pendingUpdates[2]!.resolve(savedUpdatedPurpose);

  await waitFor(() => expect(pendingUpdates).toHaveLength(4));
  expect(pendingUpdates[3]!.patch).toEqual({ purpose: "Initial purpose" });
  const savedRevertedPurpose = { ...currentProject, purpose: "Initial purpose", updated_at: 14 };
  currentProject = savedRevertedPurpose;
  pendingUpdates[3]!.resolve(savedRevertedPurpose);
  await Promise.resolve();
  expect(onSavedPurpose).not.toHaveBeenCalled();

  // 3. Real external conflict after unmount STILL blocks the queued correction!
  render(
    <ProjectSettings
      detail={{ ...detail, project: currentProject } as unknown as ProjectDetail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={vi.fn()}
    >
      {null}
    </ProjectSettings>,
  );
  const nameAgain = screen.getByLabelText("Name");
  fireEvent.change(nameAgain, { target: { value: "Third" } });
  fireEvent.blur(nameAgain);
  await waitFor(() => expect(pendingUpdates).toHaveLength(5));

  fireEvent.change(nameAgain, { target: { value: "Lens" } });
  fireEvent.blur(nameAgain);
  cleanup();

  // First write commits at updated_at=15, then an external writer advances the server to updated_at=99.
  const savedThird = { ...currentProject, name: "Third", updated_at: 15 };
  currentProject = { ...savedThird, name: "External edit", updated_at: 99 };
  pendingUpdates[4]!.resolve(savedThird);

  await waitFor(() => expect(env.get).toHaveBeenCalledTimes(6));
  expect(pendingUpdates).toHaveLength(5);
});

it("shows History toggle in General settings, preserves metadata when toggled, and shows failure reason and action", async () => {
  const detail = {
    project: {
      id: "p-hist",
      name: "Lens",
      updated_at: 1,
      status_revision: 1,
      metadata: { unrelated: "keep" },
      trust_policy: {},
    },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  env.get.mockResolvedValue(detail);
  env.readProjectGitStatus.mockResolvedValue({
    enabled: true,
    working: false,
    code: "index_locked",
    has_commits: true,
    reason: "A Git lock file (.git/index.lock) is currently blocking saves.",
    action: "Wait for Git to finish or close the running Git command.",
    recovered_lock: null,
  });
  env.update.mockResolvedValue({
    ...detail.project,
    updated_at: 2,
    metadata: { unrelated: "keep", historyEnabled: false },
  });

  const onSaved = vi.fn();
  const { rerender } = render(
    <ProjectSettings detail={detail} entries={[]} board={false} go={vi.fn()} onSaved={onSaved}>
      {null}
    </ProjectSettings>,
  );

  const toggle = screen.getByRole("switch", { name: "History" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("index.lock");
  expect(alert.textContent).toContain("Wait for Git to finish");

  fireEvent.click(toggle);
  await waitFor(() =>
    expect(env.update).toHaveBeenCalledWith(
      "p-hist",
      expect.objectContaining({
        metadata: { unrelated: "keep", historyEnabled: false },
      }),
    ),
  );
  expect(onSaved).toHaveBeenCalled();

  rerender(
    <ProjectSettings
      detail={{ ...detail, project: { ...detail.project, updated_at: 2, metadata: { unrelated: "keep", historyEnabled: false } } } as unknown as ProjectDetail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={onSaved}
    >
      {null}
    </ProjectSettings>,
  );
  expect(screen.getByRole("switch", { name: "History" }).getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("supports Escape revert/close, keyboard colour slider, and focus return across Project Settings controls", async () => {
  const detail = {
    project: { id: "p-kbd", name: "Original", purpose: "Old purpose", color: "#5890c8", updated_at: 1, status_revision: 1, metadata: {} },
    resources: [],
    runtime_links: [],
  } as unknown as ProjectDetail;
  let current = { ...detail.project };
  env.get.mockImplementation(async () => ({ project: current }));
  env.update.mockImplementation(async (_id, patch) => {
    current = { ...current, ...patch, updated_at: current.updated_at + 1 };
    return current;
  });

  const onLinkFolder = vi.fn(async () => ({ status: "linked" as const, resourceId: "res-1" }));
  render(
    <ProjectSettings
      detail={detail}
      entries={[]}
      board={false}
      go={vi.fn()}
      onSaved={vi.fn()}
      onLinkFolder={onLinkFolder}
    >
      {null}
    </ProjectSettings>,
  );

  // Composing Enter/Escape in Name retains draft and focus without saving; ordinary Escape reverts.
  const nameField = screen.getByLabelText("Name") as HTMLInputElement;
  nameField.focus();
  fireEvent.change(nameField, { target: { value: "Accidental typo" } });
  fireEvent.keyDown(nameField, { key: "Enter", isComposing: true });
  fireEvent.keyDown(nameField, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(nameField, { key: "Escape", isComposing: true });
  fireEvent.keyDown(nameField, { key: "Escape", keyCode: 229 });
  expect(nameField.value).toBe("Accidental typo");
  expect(document.activeElement).toBe(nameField);
  expect(env.update).not.toHaveBeenCalled();

  fireEvent.keyDown(nameField, { key: "Escape" });
  expect(nameField.value).toBe("Original");
  expect(env.update).not.toHaveBeenCalled();

  // Composing Enter/Escape in Purpose retains draft and focus without saving; ordinary Escape reverts.
  const purposeField = screen.getByLabelText("Purpose") as HTMLInputElement;
  purposeField.focus();
  fireEvent.change(purposeField, { target: { value: "Draft purpose" } });
  fireEvent.keyDown(purposeField, { key: "Enter", isComposing: true });
  fireEvent.keyDown(purposeField, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(purposeField, { key: "Escape", isComposing: true });
  fireEvent.keyDown(purposeField, { key: "Escape", keyCode: 229 });
  expect(purposeField.value).toBe("Draft purpose");
  expect(document.activeElement).toBe(purposeField);
  expect(env.update).not.toHaveBeenCalled();

  fireEvent.keyDown(purposeField, { key: "Escape" });
  expect(purposeField.value).toBe("");
  expect(env.update).not.toHaveBeenCalled();

  // Own colour picker opens with required numeric slider semantics and saturation/brightness valuetext,
  // adjusts via arrow keys, and closes on Escape returning focus.
  const ownColorBtn = screen.getByRole("button", { name: "Own colour" });
  fireEvent.click(ownColorBtn);
  const svSlider = screen.getByRole("slider", { name: "Colour saturation and brightness" });
  expect(svSlider.getAttribute("aria-valuemin")).toBe("0");
  expect(svSlider.getAttribute("aria-valuemax")).toBe("100");
  expect(Number(svSlider.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(0);
  const initialValueText = svSlider.getAttribute("aria-valuetext") ?? "";
  expect(initialValueText).toMatch(/\d+% saturation, \d+% brightness/);
  svSlider.focus();
  fireEvent.keyDown(svSlider, { key: "ArrowRight" });
  fireEvent.keyDown(svSlider, { key: "ArrowDown" });
  await waitFor(() => expect(env.update).toHaveBeenCalled());
  expect(svSlider.getAttribute("aria-valuetext")).not.toBe(initialValueText);
  expect(svSlider.getAttribute("aria-valuetext")).toMatch(/\d+% saturation, \d+% brightness/);
  fireEvent.keyDown(svSlider, { key: "Escape" });
  expect(screen.queryByRole("slider", { name: "Colour saturation and brightness" })).toBeNull();
  expect(document.activeElement).toBe(ownColorBtn);

  // Archive confirm cancels on Escape and returns focus to the Archive button.
  fireEvent.click(screen.getByRole("button", { name: "Archive" }));
  const cancelArchive = screen.getByRole("button", { name: "Cancel" });
  cancelArchive.focus();
  fireEvent.keyDown(cancelArchive, { key: "Escape" });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Archive" }));

  // Switching to Folders focuses the opened panel heading; composing Enter/Escape in Link folder retains draft/focus;
  // ordinary Escape closes and returns focus to Link folder.
  fireEvent.click(screen.getByRole("button", { name: /^Folders/ }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: /^Folders/ }));
  fireEvent.click(screen.getByRole("button", { name: "Link folder" }));
  const folderField = screen.getByLabelText("Folder path") as HTMLInputElement;
  folderField.focus();
  fireEvent.change(folderField, { target: { value: "/tmp/harbour" } });
  fireEvent.keyDown(folderField, { key: "Enter", isComposing: true });
  fireEvent.keyDown(folderField, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(folderField, { key: "Escape", isComposing: true });
  fireEvent.keyDown(folderField, { key: "Escape", keyCode: 229 });
  expect(folderField.value).toBe("/tmp/harbour");
  expect(document.activeElement).toBe(folderField);
  expect(onLinkFolder).not.toHaveBeenCalled();

  fireEvent.keyDown(folderField, { key: "Escape" });
  expect(screen.queryByLabelText("Folder path")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Link folder" }));
});
