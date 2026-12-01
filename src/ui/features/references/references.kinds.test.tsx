// @vitest-environment jsdom
// References, one whole story (Earl 2026-11-25, "what happened to the nexus
// native links?"): in chat and documents a decision id, an absolute or ~
// path (backticked or not, with :line or #L), a local address, and the kinds
// a plugin declares (Nexus @agent, #channel, message id) are clickable and
// land on the thing. A reference resolves against the surface it appears in;
// unknown or ambiguous is plain text; code blocks keep their bytes; a click
// re-validates what it opens.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { resetReferenceDataForTests } from "./chips/referenceData";
import * as references from "./references";
import * as links from "./ReferenceLink";

const opened = vi.hoisted(() => ({ files: [] as string[], browser: [] as string[], to: [] as unknown[] }));
vi.mock("@/stores/workbench/explorer/explorerOpenRequests", async (original) => ({
  ...(await original<object>()),
  requestExplorerFileOpen: (path: string) => { opened.files.push(path); },
}));
vi.mock("@/stores/workbench/browser/browserOpenRequests", async (original) => ({
  ...(await original<object>()),
  requestBrowserUrlOpen: (url: string) => { opened.browser.push(url); },
}));
vi.mock("@/stores/workbench/navigation/NavigationProvider", async (original) => ({
  ...(await original<object>()),
  useNavigationOptional: () => ({ to: (ref: unknown) => { opened.to.push(ref); } }),
}));

type Scope = { gateway?: string; projectId?: string };
type Entry = { id: string; label: string };
type ScopedApi = {
  registerScopedReferenceKind(input: {
    id: string;
    grammar: { type: "sigil-name"; sigil: "@" | "#" } | { type: "prefixed-hex"; prefix: string };
    provider: {
      index(scope: Scope): ReadonlyMap<string, Entry> | null;
      confirm(token: string, entry: Entry, scope: Scope): Readonly<Record<string, unknown>> | null;
    };
    open(params: Readonly<Record<string, unknown>>, entry: Entry): boolean;
  }): () => void;
};
const api = references as unknown as ScopedApi;
const Scoped = (links as unknown as { ReferenceScope?: (props: { value: Scope | null; children: ReactNode }) => ReactNode })
  .ReferenceScope ?? (({ children }: { children: ReactNode }) => <>{children}</>);

let lookupRef = vi.fn(async (_ref: string): Promise<unknown> => { throw new Error("not found"); });
let getUserHomePath = vi.fn(async (): Promise<string> => "/home/u");
const disposers: Array<() => void> = [];

beforeEach(() => {
  opened.files.length = 0;
  opened.browser.length = 0;
  opened.to.length = 0;
  lookupRef = vi.fn(async (_ref: string): Promise<unknown> => { throw new Error("not found"); });
  getUserHomePath = vi.fn(async () => "/home/u");
  installLensRuntime(createTestRuntime({
    projects: { lookupRef: (ref: string) => lookupRef(ref) },
    workspace: { getUserHomePath: () => getUserHomePath() },
  } as never));
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  await act(async () => undefined);
});

// The references drawn as buttons (a code block's own Copy button is not one).
const buttons = () => [...document.querySelectorAll("button[data-kind]")].map((button) => button.textContent);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

it("a decision id is a reference in prose and in a code span, never inside a word, a file name or a path", () => {
  const found = references.scanReferences("see D-24 and T-144, not D-24.md, /x/D-24 or xD-24");
  expect(found.map((span) => [span.ref.kind, span.ref.text])).toEqual([["decision", "D-24"], ["ticket", "T-144"]]);
  expect(references.codeSpanReference("D-24")?.ref?.kind).toBe("decision");
});

it("clicking a decision id opens that decision in its project's Decisions tab, after looking it up", async () => {
  lookupRef = vi.fn(async () => ({ ref: "D-24", kind: "decision", decision: { id: "dec-24", project_id: "p1", ref: "D-24" } }));
  render(<links.ReferenceText text="please answer D-24" />);
  fireEvent.click(screen.getByRole("button", { name: /D-24/ }));
  await settle();
  expect(lookupRef).toHaveBeenCalledWith("D-24");
  expect(opened.to).toEqual([expect.objectContaining({
    kind: "extension-surface", extensionId: "lens.projects", extensionSurfaceId: "projects-dashboard",
    params: expect.objectContaining({ projectId: "p1", tab: "decisions", decision: "dec-24" }),
  })]);
});

it("a decision id the store does not know opens nothing", async () => {
  render(<links.ReferenceText text="please answer D-99" />);
  const button = screen.queryByRole("button", { name: /D-99/ });
  if (button) fireEvent.click(button);
  await settle();
  expect(opened.to).toEqual([]);
});

it("a ~ path, bare or backticked, with :line or #L, opens in Files under this runtime's home", async () => {
  render(<StreamdownMarkdown content={"open ~/notes/plan.md:12 or `~/notes/x.md#L3`"} />);
  await settle();
  const pathLinks = screen.getAllByRole("link");
  expect(pathLinks.map((link) => link.textContent)).toEqual(["~/notes/plan.md:12", "~/notes/x.md#L3"]);
  for (const link of pathLinks) fireEvent.click(link);
  expect(opened.files).toEqual(["/home/u/notes/plan.md", "/home/u/notes/x.md"]);
});

it("a ~ path stays plain text while this runtime's home is unknown", async () => {
  getUserHomePath = vi.fn(async () => { throw new Error("no home"); });
  render(<StreamdownMarkdown content={"open ~/notes/plan.md"} />);
  await settle();
  expect(screen.queryAllByRole("link")).toEqual([]);
  expect(screen.getByText(/~\/notes\/plan\.md/)).toBeTruthy();
});

it("a local address, with or without its scheme, opens in the in-app browser", async () => {
  render(<StreamdownMarkdown content={"the board is at nexus.localhost/board and the API at http://127.0.0.1:4100/api"} />);
  await settle();
  for (const link of screen.getAllByRole("link")) fireEvent.click(link);
  expect(opened.browser).toEqual(["http://nexus.localhost/board", "http://127.0.0.1:4100/api"]);
});

function agentKind(confirm: (token: string, entry: Entry) => Readonly<Record<string, unknown>> | null = (token, entry) => ({ target: token, agentId: entry.id })) {
  const open = vi.fn((_params: Readonly<Record<string, unknown>>, _entry: Entry) => true);
  disposers.push(api.registerScopedReferenceKind({
    id: "test.nexus/agent",
    grammar: { type: "sigil-name", sigil: "@" },
    provider: {
      index: (scope) => scope.gateway === "http://g"
        ? new Map([["trisha", { id: "a_trisha", label: "trisha" }], ["ray", { id: "a_ray", label: "ray" }]])
        : null,
      confirm: (token, entry) => confirm(token, entry),
    },
    open,
  }));
  return open;
}

const MESSAGE = "ask @trisha, not @nobody; mail earl@x.dev; `@ray`\n\n```\n@trisha in code\n```";

it("a plugin's declared kind links only what its owner resolves for this surface's scope", async () => {
  agentKind();
  render(<Scoped value={{ gateway: "http://g" }}><StreamdownMarkdown content={MESSAGE} /></Scoped>);
  await settle();
  expect(buttons()).toEqual(["@trisha", "@ray"]);
  // Code blocks keep their bytes.
  expect(document.querySelector("pre")?.textContent).toContain("@trisha in code");
});

it("without a scope, or in another surface's scope, a plugin kind is plain text", async () => {
  agentKind();
  render(<>
    <StreamdownMarkdown content={MESSAGE} />
    <Scoped value={{ gateway: "http://other" }}><StreamdownMarkdown content={MESSAGE} /></Scoped>
  </>);
  await settle();
  expect(buttons()).toEqual([]);
});

it("a click opens the agent peek and opening in right rail re-validates the identity with its owner", async () => {
  const open = agentKind();
  render(<Scoped value={{ gateway: "http://g" }}><links.ReferenceText text="ask @trisha" /></Scoped>);
  fireEvent.click(screen.getByRole("button", { name: /@trisha/ }));
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Open in right rail" }));
  // The confirmed params, and the entry (its label titles the opened tab).
  expect(open).toHaveBeenCalledWith({ target: "trisha", agentId: "a_trisha" }, { id: "a_trisha", label: "trisha" });
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  const refused = agentKind(() => null);
  render(<Scoped value={{ gateway: "http://g" }}><links.ReferenceText text="ask @trisha" /></Scoped>);
  fireEvent.click(screen.getByRole("button", { name: /@trisha/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Open in right rail" }));
  expect(refused).not.toHaveBeenCalled();
});

it("an unbound kind is plain text again, in Markdown and in plain text", async () => {
  agentKind();
  render(<Scoped value={{ gateway: "http://g" }}>
    <StreamdownMarkdown content="ask @trisha" />
    <links.ReferenceText text="ask @trisha" />
  </Scoped>);
  await settle();
  expect(buttons()).toEqual(["@trisha", "@trisha"]);
  act(() => { for (const dispose of disposers.splice(0)) dispose(); });
  await settle();
  expect(buttons()).toEqual([]);
});

it("a message id kind links only its prefix and an id its owner knows, never inside a word", async () => {
  const open = vi.fn(() => true);
  const id = "m_" + "a1".repeat(16);
  disposers.push(api.registerScopedReferenceKind({
    id: "test.nexus/message",
    grammar: { type: "prefixed-hex", prefix: "m_" },
    provider: {
      index: () => new Map([[id.slice(2), { id, label: id }]]),
      confirm: (_token, entry) => ({ messageId: entry.id }),
    },
    open,
  }));
  render(<Scoped value={{ gateway: "http://g" }}><links.ReferenceText text={`see ${id}, not ${id}0 or x${id}`} /></Scoped>);
  expect(buttons()).toEqual([id]);
});

it("discards a peek that resolves after its provider was unbound", async () => {
  const entry = { id: "g/design", label: "#design" };
  const ref = { kind: "test.nexus/channel", value: "design", text: "#design" };
  const unbind = references.registerScopedReferenceKind({
    id: ref.kind,
    grammar: { type: "sigil-name", sigil: "#" },
    provider: {
      index: () => new Map([[ref.value, entry]]),
      confirm: () => null,
      peek: async () => ({ type: "channel", name: "design", members: 1, messages: [] }),
    },
    open: () => false,
  });
  disposers.push(unbind);
  const pending = references.peekScopedReference(ref, entry, { gateway: "g" }, new AbortController().signal);
  unbind();
  await expect(pending).resolves.toBeNull();
});

it("a ~ path in brackets, quotes, or with trailing punctuation opens the clean path unless the exact punctuated file exists", async () => {
  resetReferenceDataForTests();
  const existing = new Set(["/home/u/notes/plan.md", "/home/u/notes/report(1).pdf", "/home/u/notes/weird.md!"]);
  installLensRuntime(createTestRuntime({
    projects: { lookupRef: (ref: string) => lookupRef(ref) },
    workspace: {
      getUserHomePath: () => getUserHomePath(),
      readFile: async (path: string) => {
        if (existing.has(path)) return { path, automatic_preview: true, contents: "", lines: 0, tokens: 0, size_bytes: 5, binary: false };
        throw new Error(`No file at ${path}`);
      },
    },
  } as never));

  const view = render(
    <StreamdownMarkdown content={"(~/notes/plan.md):\n\n“~/notes/report(1).pdf”!\n\nSee ~/notes/weird.md!"} />,
  );
  await settle();
  const linksList = await waitFor(() => {
    const found = screen.getAllByRole("link");
    expect(found).toHaveLength(3);
    return found;
  });
  await waitFor(() => expect(linksList.every((el) => el.getAttribute("href")?.startsWith("/home/u/"))).toBe(true));
  for (const link of linksList) fireEvent.click(link);
  expect(opened.files).toEqual(["/home/u/notes/plan.md", "/home/u/notes/report(1).pdf", "/home/u/notes/weird.md!"]);
  expect(view.container.textContent).toBe("(~/notes/plan.md):“~/notes/report(1).pdf”!See ~/notes/weird.md!");
  resetReferenceDataForTests();
});
