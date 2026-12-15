// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantMarkdown, type ProjectCommit } from "@/ui/extensions/host";
import { CommitText, ProjectCommitScope, commitMarkdownComponents } from "./ProjectCommits";

const { resolve, read } = vi.hoisted(() => ({ resolve: vi.fn(), read: vi.fn() }));
vi.mock("@/ui/extensions/host", async original => ({
  ...await original<typeof import("@/ui/extensions/host")>(),
  resolveProjectCommits: resolve,
  readProjectCommit: read,
}));

function row(prefix: string): ProjectCommit {
  return { prefix, oid: prefix.padEnd(40, "1"), repo: "docs", date: "2026-11-24",
    subject: "docs(history): Add " + prefix, resource_id: "repo1" };
}
function page(source: string, projectId = "project1") {
  return <ProjectCommitScope projectId={projectId} source={source}>
    <AssistantMarkdown components={commitMarkdownComponents} mode="static" content={source} />
  </ProjectCommitScope>;
}
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Markdown commit citations", () => {
  it("uses visible prose and standalone inline IDs only, preserving unknown text", async () => {
    resolve.mockResolvedValue([row("ad1efdbc")]);
    const { container } = render(page([
      "See AD1EFDBC, `ad1efdbc` and deadbeef.",
      "20261124, ./ad1efdbc.md, #ad1efdbc, [ad1efdbc](https://example.org/045cd331), `git show ad1efdbc`.",
      "```text\nad1efdbc\n```",
    ].join("\n\n")));
    expect(await screen.findByRole("button", {name: "Inspect commit AD1EFDBC"})).toBeTruthy();
    expect(screen.getByRole("button", {name: "Inspect commit ad1efdbc"})).toBeTruthy();
    expect(container.querySelectorAll(".nerve-commit-chip")).toHaveLength(2);
    expect(container.querySelector("pre .nerve-commit-chip, a .nerve-commit-chip")).toBeNull();
    expect(resolve).toHaveBeenCalledExactlyOnceWith("project1", ["ad1efdbc", "deadbeef"]);
    expect(container.textContent).toContain("and deadbeef.");
    expect(read).not.toHaveBeenCalled();
  });

  it("lays out clauses in tight Markdown lists and preserves the selection text", async () => {
    const ids = ["ad1efdbc", "04a8da78", "2be33d99", "562f0085"];
    resolve.mockResolvedValue(ids.map(row));
    const text = "Changes (ad1efdbc and 04a8da78, first draft; 2be33d99, next draft; 562f0085, last revision).";
    const { container } = render(page("- " + text));
    const timeline = await screen.findByRole("group", { name: "Commit history" });
    expect(timeline.querySelectorAll(".nerve-commit-step")).toHaveLength(3);
    expect(container.querySelector("li")?.textContent).toBe(text);
    fireEvent.click(within(timeline).getByRole("button", {name: "4 commits"}));
    expect(screen.getByRole("dialog", {name: "Referenced commits"})).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
  });

  it("opens verified changes on demand and uses the full pinned ID", async () => {
    const commit = row("ad1efdbc");
    resolve.mockResolvedValue([commit]);
    read.mockResolvedValue({ ...commit, truncated: false, files: [
      {path: "plan.md", additions: 8, deletions: 0},
      {path: "guide.md", additions: 550, deletions: 1},
    ], diff: "@@ -1 +1\n-a\n+<b>title</b>" });
    render(page("See ad1efdbc."));
    fireEvent.click(await screen.findByRole("button", { name: "Inspect commit ad1efdbc" }));
    const drawer = screen.getByRole("dialog", {name: "Commit ad1efdbc"});
    expect(await within(drawer).findByText("+558")).toBeTruthy();
    expect(read).toHaveBeenCalledExactlyOnceWith("project1", "repo1", commit.oid);
    expect(drawer.querySelector("pre")?.textContent).toContain("+<b>title</b>");
    fireEvent.click(within(drawer).getByRole("button", {name: "Close commit preview"}));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("continues in bounded batches when none of the first 64 citations resolve", async () => {
    const ids = Array.from({ length: 65 }, (_, i) => "aa" + String(i).padStart(6, "0"));
    resolve.mockResolvedValueOnce([]).mockResolvedValueOnce([row(ids[64])]);
    render(<ProjectCommitScope projectId="p" source="many">
      <CommitText>{ids.join(" ")}</CommitText>
    </ProjectCommitScope>);
    await screen.findByRole("button", { name: "Inspect commit " + ids[64] });
    expect(resolve.mock.calls).toEqual([["p", ids.slice(0, 64)], ["p", ids.slice(64)]]);
  });

  it("isolates late replies across projects and deduplicates requests", async () => {
    let finish!: (rows: ProjectCommit[]) => void;
    resolve.mockReturnValueOnce(new Promise<ProjectCommit[]>(set => { finish = set; })).mockResolvedValueOnce([]);
    const body = (id: string) => <ProjectCommitScope projectId={id} source="same">
      <CommitText>ad1efdbc</CommitText><CommitText>ad1efdbc</CommitText>
    </ProjectCommitScope>;
    const { rerender } = render(body("p1"));
    await act(async () => {});
    rerender(body("p2"));
    await act(async () => finish([row("ad1efdbc")]));
    expect(resolve.mock.calls).toEqual([["p1", ["ad1efdbc"]], ["p2", ["ad1efdbc"]]]);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
