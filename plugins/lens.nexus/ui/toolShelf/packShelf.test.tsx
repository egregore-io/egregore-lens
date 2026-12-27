// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OnePack } from "./OnePack";
import { hookWords, insideWords, mayDo, packFits, readPacks, type FoundPack, type PackInside, type PackShelf } from "./packShelf";

afterEach(cleanup);
const NOTHING: PackInside = { skills: [], agents: [], commands: [], hooks: [], servers: [], scripts: false, also: [], unread: [] };
const till = { name: "till", says: "Count the money.", path: "skills/till/SKILL.md", id: "/shop/skills/till/SKILL.md" };
const found = (more: Partial<FoundPack> = {}): FoundPack => ({
  id: "claude:corner-shop@market", program: "claude", name: "corner-shop", title: "", says: "Sells things.", kind: "development", url: "https://github.com/some/shop", home: null,
  have: true, on: true, version: "1.0.0", commit: "", added: "", updated: "", here: true, listed: true, canFetch: false, inside: { ...NOTHING, skills: [till] }, ...more,
});

it("a pack is found by the skills in it", () => {
  const [pack] = readPacks([found()]);
  expect([pack.title, pack.kind, pack.source, pack.programName]).toEqual(["Corner shop", "Development", "some/shop", "Claude"]);
  expect([packFits("count money", pack), packFits("paint", pack)]).toEqual([true, false]);
});

it("says what a pack may do from its own files, and never that this is all right", () => {
  const hook = { event: "PostToolUse", ways: ["command"], path: "hooks/hooks.json" };
  const server = { name: "till", starts: "npx till", host: "", mcp: true };
  const all = mayDo({ ...NOTHING, skills: [till], hooks: [hook], servers: [server, { ...server, name: "far", starts: "", host: "example.org" }], scripts: true, also: ["monitors"], unread: ["x.json"] });
  expect(all.map(({ says }) => says)).toEqual(["Runs commands without asking", "Starts a program", "Talks to other computers", "Brings more than Lens knows", "Lens can’t read all of it", "Brings files an agent can run"]);
  expect(mayDo({ ...NOTHING, skills: [till] }).map(({ says }) => says)).toEqual(["Only adds text for agents to read"]);
  expect(JSON.stringify([all, mayDo(NOTHING)])).not.toMatch(/\b(safe|checked)\b/i);
  expect(hookWords(hook)).toEqual({ name: "After each step", says: "Runs a command after a step" });
  expect([insideWords({ ...NOTHING, skills: [till], hooks: [hook] }), insideWords({ ...NOTHING, servers: [server] }), insideWords(NOTHING)]).toEqual(["1 skill, 1 hook", "1 MCP", "No skills"]);
});

it("reads a folder when it is opened, and loads no picture a page asks for", async () => {
  const [pack] = readPacks([found()]);
  const folder = vi.fn(async (_id: string, path: string) => ({ more: 0, entries: path ? [{ name: "till.md", path: "skills/till.md", folder: false }] : [{ name: "skills", path: "skills", folder: true }, { name: "README.md", path: "README.md", folder: false }] }));
  const file = vi.fn(async () => ({ text: '# The shop\n\n![A shelf](https://example.org/a.png)\n\n<img src="https://example.org/b.png">\n\nWrite to `/tmp/report.md` for T-12.\n', why: null }));
  const shelf = { packs: [pack], error: null, again: vi.fn(), look: vi.fn(), folder, file } as unknown as PackShelf;
  const { container } = render(<OnePack pack={pack} packs={[pack]} shelf={shelf} place={{ id: pack.id, tab: "files", path: null }} onPlace={vi.fn()} onBack={vi.fn()} aboutSkill={() => undefined} />);
  await screen.findByRole("heading", { name: "The shop" }, { timeout: 15_000 });
  expect(container.querySelector("img, picture, video, iframe")).toBeNull();
  // A path or a number in it is no file or ticket of this computer.
  expect(screen.getByText("/tmp/report.md").tagName).toBe("CODE");
  expect(container.querySelectorAll(".nx-pack-words :is(a, button)")).toHaveLength(0);
  expect(file.mock.calls).toEqual([[pack.id, "README.md"]]);
  expect(folder.mock.calls).toEqual([[pack.id, ""]]);
  fireEvent.click(screen.getByRole("button", { name: "skills" }));
  await waitFor(() => expect(folder.mock.calls.at(-1)).toEqual([pack.id, "skills"]));
  await screen.findByRole("button", { name: "till.md" });
}, 30_000);

it("a pack that is not here has no files to open and says so", () => {
  const [pack] = readPacks([found({ have: false, here: false, inside: null })]);
  render(<OnePack pack={pack} packs={[pack]} shelf={{ look: vi.fn() } as unknown as PackShelf} place={{ id: pack.id, tab: "about", path: null }} onPlace={vi.fn()} onBack={vi.fn()} aboutSkill={() => undefined} />);
  expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
  expect(screen.getByText(/can’t show yet what is inside/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /add|remove|update/i })).toBeNull();
});

it("fetches a pack only once it is open, says from where, and tries again when somebody asks", async () => {
  const [pack] = readPacks([found({ have: false, here: false, canFetch: true, inside: null })]);
  type Answer = Awaited<ReturnType<PackShelf["fetch"]>>;
  let answer: (found: Answer) => void = () => {};
  const fetch = vi.fn(() => new Promise<Answer>((done) => { answer = done; }));
  render(<OnePack pack={pack} packs={[pack]} shelf={{ look: vi.fn(), fetch } as unknown as PackShelf} place={{ id: pack.id, tab: "about", path: null }} onPlace={vi.fn()} onBack={vi.fn()} aboutSkill={() => undefined} />);
  expect(screen.getByRole("status").textContent).toContain("github.com");
  expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
  await act(async () => answer({ inside: null, problem: "busy" }));
  expect(screen.getByRole("alert").textContent).toContain("GitHub asks to wait");
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => answer({ inside: { ...NOTHING, skills: [till], unread: ["hooks/hooks.json"] }, problem: null }));
  expect(screen.getByRole("button", { name: "Files" })).toBeTruthy();
  expect(screen.getByText("Lens can’t read all of it")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /add|remove|update/i })).toBeNull();
});
