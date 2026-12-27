// @vitest-environment jsdom
// The Overview's REPOS panel (C44): it lists the project's linked repos and
// folders with the same row as the header strip, and links a folder by
// Browse or by a typed/pasted full path. The renderer checks only what
// it can (empty, absolute, already linked here); the host checks existence,
// directory and decides repo or folder, and its refusal is shown verbatim.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDetail } from "@/ui/extensions/host";
import {
  folderPathProblem,
  isWorkspaceResource,
  ProjectReposPanel,
  WorkspaceChip,
  type FolderLinkOutcome,
} from "./projectWorkspaces";

afterEach(cleanup);

type Resource = ProjectDetail["resources"][number];

function resource(id: string, patch: Partial<Resource> = {}): Resource {
  return {
    id,
    project_id: "p1",
    kind: "folder",
    label: id,
    uri: `file:///home/u/${id}`,
    path: `/home/u/${id}`,
    external_source: null,
    external_id: null,
    role: "supporting",
    trust_level: "ask",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    ...patch,
  } as Resource;
}

const lens = resource("lens", { kind: "repo", path: "/home/u/Projects/lens", label: "lens", trust_level: "trusted" });
const notes = resource("notes", { path: "/home/u/notes", label: "notes" });

function panel({
  workspaces = [lens, notes],
  onLinkPath = vi.fn(async (): Promise<FolderLinkOutcome> => ({ status: "linked", resourceId: "new" })),
  onBrowse = vi.fn(async (): Promise<FolderLinkOutcome | null> => null),
  onDetach = vi.fn(),
}: {
  workspaces?: Resource[];
  onLinkPath?: (path: string) => Promise<FolderLinkOutcome>;
  onBrowse?: () => Promise<FolderLinkOutcome | null>;
  onDetach?: (id: string) => void;
} = {}) {
  render(
    <ProjectReposPanel workspaces={workspaces} onBrowse={onBrowse} onDetach={onDetach} onLinkPath={onLinkPath} />,
  );
  return { onLinkPath, onBrowse, onDetach };
}

async function openForm() {
  fireEvent.click(screen.getByRole("button", { name: "Link folder" }));
  return screen.getByRole("textbox", { name: "Folder path" }) as HTMLInputElement;
}

describe("workspace resources", () => {
  it("are repos and folders the user linked, never internal bookkeeping folders", () => {
    expect(isWorkspaceResource(lens)).toBe(true);
    expect(isWorkspaceResource(notes)).toBe(true);
    expect(isWorkspaceResource(resource("nerve", { role: "internal" }))).toBe(false);
    expect(isWorkspaceResource(resource("session", { role: "session_internal" }))).toBe(false);
    expect(isWorkspaceResource(resource("flagged", { metadata: { lens_internal: true } }))).toBe(false);
    expect(isWorkspaceResource(resource("link", { kind: "url" }))).toBe(false);
  });

  it("checks only what the renderer can know about a typed path", () => {
    expect(folderPathProblem("")).toBe("Enter a folder path.");
    expect(folderPathProblem("   ")).toBe("Enter a folder path.");
    expect(folderPathProblem("Projects/lens")).toBe("Use a full path, like /home/you/project.");
    expect(folderPathProblem("~/Projects")).toBe("Use a full path, like /home/you/project.");
    for (const path of ["/home/u/Projects/lens", "C:\\Users\\Me\\lens", "C:/Users/Me/lens", "\\\\server\\work\\lens", '"C:\\Users\\Me\\My lens"']) {
      expect(folderPathProblem(path)).toBeNull();
    }
    expect(folderPathProblem("C:lens")).toBe("Use a full path, like /home/you/project.");
  });
});

describe("WorkspaceChip", () => {
  it("marks only a read-only folder", () => {
    const ro = { ...lens, id: "ro", trust_level: "read-only" };
    const ask = { ...lens, id: "ask", trust_level: "ask" };
    const { unmount } = render(<WorkspaceChip workspace={ask} onDetach={() => {}} />);
    expect(screen.queryByText("read-only")).toBeNull();
    expect(screen.queryByText("ask first")).toBeNull();
    unmount();
    render(<WorkspaceChip workspace={ro} onDetach={() => {}} />);
    expect(screen.getByText("read-only")).toBeTruthy();
  });

  it("names the kind by icon, shows no trust label and detaches", () => {
    const onDetach = vi.fn();
    render(<WorkspaceChip workspace={lens} onDetach={onDetach} />);
    expect(screen.getByRole("img", { name: "Repository" })).toBeTruthy();
    expect(screen.getByText("lens").title).toBe("lens");
    // "trusted" and "ask" change nothing, so they are not shown.
    expect(screen.queryByText("trusted")).toBeNull();
    expect(screen.queryByText("ask first")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Detach lens from the project" }));
    expect(onDetach).toHaveBeenCalledWith("lens");
  });

  it("shows the folder name, never the whole path, and copies the path", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const view = render(<WorkspaceChip workspace={lens} onDetach={() => undefined} />);
    expect(view.container.textContent).not.toContain("/home/u/Projects/lens");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy lens path" }));
    });
    expect(writeText).toHaveBeenCalledWith("/home/u/Projects/lens");
  });
});

describe("ProjectReposPanel", () => {
  it("lists the linked repos and folders, one row each (the widget frame draws the heading and count)", () => {
    panel();
    const region = document.querySelector(".lens-projects-repos") as HTMLElement;
    expect(within(region).queryByRole("heading")).toBeNull();
    const list = within(region).getByRole("list", { name: "Linked folders" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("lens"), expect.stringContaining("notes")]);
    expect(within(rows[0]).getByRole("img", { name: "Repository" })).toBeTruthy();
    expect(within(rows[1]).getByRole("img", { name: "Folder" })).toBeTruthy();
    // No trust sentence and no trust button: trust changes nothing for these rows.
    expect(within(region).queryByText("Repository and folder trust remains controlled by Projects.")).toBeNull();
    expect(within(region).queryByRole("button", { name: "About trust" })).toBeNull();
  });

  it("says nothing is linked in one quiet line, with the action", () => {
    panel({ workspaces: [] });
    const repos = screen.getByRole("region", { name: "Folders" });
    expect(repos.classList.contains("lens-projects-widget-collapsed")).toBe(true);
    expect(repos.querySelector("header")?.title).toBe("No folders linked.");
    expect(within(repos.querySelector("header")!).getByRole("button", { name: "Link folder" })).toBeTruthy();
    expect(repos.querySelector(".lens-projects-widget-body")).toBeNull();
    expect(screen.getByRole("button", { name: "Link folder" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Linked folders" })).toBeNull();
  });

  it("links a typed path on Enter and closes the form, returning focus", async () => {
    const { onLinkPath } = panel();
    const input = await openForm();
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "/home/u/Projects/egregore" } });
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });
    expect(onLinkPath).toHaveBeenCalledWith("/home/u/Projects/egregore");
    expect(screen.queryByRole("textbox", { name: "Folder path" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Link folder" }));
  });

  it("links a Windows folder as it is copied there, and finds one that is linked under another spelling", async () => {
    const { onLinkPath } = panel({ workspaces: [{ ...lens, path: "C:\\Users\\Me\\Lens" }] });
    const input = await openForm();
    fireEvent.change(input, { target: { value: "c:/users/me/lens/" } });
    await act(async () => { fireEvent.submit(input.closest("form")!); });
    expect(onLinkPath).not.toHaveBeenCalled();
    expect(screen.getByText("Already linked: lens")).toBeTruthy();
    fireEvent.change(input, { target: { value: '"C:\\Users\\Me\\My harbour"' } });
    await act(async () => { fireEvent.submit(input.closest("form")!); });
    expect(onLinkPath).toHaveBeenCalledWith("C:\\Users\\Me\\My harbour");
  });

  it("refuses a path that is not a full one without asking the host", async () => {
    const { onLinkPath } = panel();
    const input = await openForm();
    fireEvent.change(input, { target: { value: "Projects/lens" } });
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });
    expect(onLinkPath).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe("Use a full path, like /home/you/project.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
  });

  it("highlights and focuses the existing row instead of linking a path twice", async () => {
    const { onLinkPath } = panel();
    const input = await openForm();
    fireEvent.change(input, { target: { value: "/home/u/Projects/lens/" } });
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });
    expect(onLinkPath).not.toHaveBeenCalled();
    const row = screen.getByText("lens").closest("li")!;
    expect(row.getAttribute("data-highlight")).toBe("true");
    expect(document.activeElement).toBe(row);
    expect(screen.getByText("Already linked: lens").getAttribute("role")).toBe("status");
  });

  it("highlights the row the host says is already linked (another spelling of the same folder)", async () => {
    const { onLinkPath } = panel({
      onLinkPath: vi.fn(async (): Promise<FolderLinkOutcome> => ({ status: "already_linked", resourceId: "notes" })),
    });
    const input = await openForm();
    fireEvent.change(input, { target: { value: "/home/u/link-to-notes" } });
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });
    expect(onLinkPath).toHaveBeenCalledTimes(1);
    expect(screen.getByText("notes").closest("li")!.getAttribute("data-highlight")).toBe("true");
  });

  it("shows the host's refusal in its own words and keeps the text", async () => {
    panel({
      onLinkPath: vi.fn(async (): Promise<FolderLinkOutcome> => ({
        status: "refused",
        reason: "path does not exist: /home/u/nope",
      })),
    });
    const input = await openForm();
    fireEvent.change(input, { target: { value: "/home/u/nope" } });
    await act(async () => {
      fireEvent.submit(input.closest("form")!);
    });
    expect(screen.getByRole("alert").textContent).toBe("path does not exist: /home/u/nope");
    expect(input.value).toBe("/home/u/nope");
  });

  it("cancels on Escape and with Cancel, returning focus to Link folder", async () => {
    panel();
    const input = await openForm();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Folder path" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Link folder" }));
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox", { name: "Folder path" })).toBeNull();
  });

  it("browses through the same link and shows its outcome", async () => {
    const onBrowse = vi.fn(async (): Promise<FolderLinkOutcome | null> => ({
      status: "refused",
      reason: "path is not a directory: /home/u/file",
    }));
    panel({ onBrowse });
    await openForm();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    });
    expect(onBrowse).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert").textContent).toBe("path is not a directory: /home/u/file");
  });
});
