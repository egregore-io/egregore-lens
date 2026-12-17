// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { ReferencePeek, type PeekTarget } from "./ReferencePeek";
import PeekCard from "./peekCards";
import { resetReferenceDataForTests } from "./referenceData";

const get = vi.fn(async (id: string) => ({ project: { id, metadata: { appearance: {
  defaults: { accent: "Green", finish: "Glass" },
  board: { layout: "compact", accent: "Gold", finish: "Inherit" },
  nerve: { layout: "desk", accent: "Coral", finish: "Inherit" },
  threads: { layout: "focus", accent: "Blue", finish: "Inherit" },
} } } }));

beforeEach(() => {
  resetReferenceDataForTests();
  get.mockClear();
  installLensRuntime(createTestRuntime({
    projects: { get, lookupRef: async (ref: string) => ref === "D-3"
      ? { kind: "decision", ref, decision: { id: "d", ref, title: "Decision", project_id: "beta", state: "open", options: [], context: "" } }
      : { kind: "task", ref, task: { ...EMPTY_DRAFT, id: "t", ref: "T-2", title: "Task", egregoreProjectId: "alpha" } } },
    workspace: { readFile: async (path: string, _line: unknown, _size: unknown, _end: unknown, _canonical: unknown, id?: string) =>
      ({ path, automatic_preview: path === "/ok.md" && id !== "outside", contents: "Document" }) },
  } as never));
});
afterEach(cleanup);

function card(target: PeekTarget, expanded = false) {
  return <PeekCard target={target} expanded={expanded} actions={{}} onExpand={() => {}} />;
}

it.each<[PeekTarget, string, string]>([
  [{ kind: "ticket", alias: "T-2" }, "alpha", "Gold"],
  [{ kind: "decision", alias: "D-3" }, "beta", "Green"],
  [{ kind: "discussion", discussion: { ownerKind: "task", ownerId: "t", ownerRef: "T-2", ownerTitle: "Task",
    threadId: "th", threadRef: "TH-1", threadTitle: null, projectId: "gamma" } }, "gamma", "Blue"],
  [{ kind: "file", path: "/ok.md", projectId: "delta" }, "delta", "Coral"],
])("scopes the shell to the confirmed owner for %j", async (target, projectId, accent) => {
  const { container } = render(card(target));
  await waitFor(() => expect(container.querySelector("[data-peek-shell]")?.getAttribute("data-pc-accent")).toBe(accent));
  expect(get).toHaveBeenCalledWith(projectId);
  expect(container.querySelector("[data-peek-shell]")?.getAttribute("data-pc-finish")).toBe("Glass");
});

it("leaves metadata and manual reads outside linked folders neutral", async () => {
  const target = { kind: "file", path: "/outside.md", projectId: "delta" } as const;
  const { rerender } = render(card(target));
  expect((await screen.findByText("outside.md")).closest("[data-pc-accent]")).toBeNull();
  rerender(card(target, true));
  expect((await screen.findByText("Document")).closest("[data-pc-accent]")).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it("drops the trigger theme for an unowned person peek", async () => {
  render(<ThemeScope value={{ "data-pc-accent": "ambient", "data-pc-finish": "ambient" }}>
    <ReferencePeek target={{ kind: "person", name: "Dev" }} actions={{}} label="Person">
      <button>Trigger</button>
    </ReferencePeek>
  </ThemeScope>);
  fireEvent.pointerEnter(screen.getByText("Trigger"), { pointerType: "mouse" });
  expect((await screen.findByText("Dev", {}, { timeout: 3000 })).closest("[data-pc-accent]")).toBeNull();
});

it("rechecks the same path in another project before applying its theme", async () => {
  const file = { kind: "file", path: "/ok.md", projectId: "delta" } as const;
  const { container, rerender } = render(card(file));
  await waitFor(() => expect(container.querySelector("[data-pc-accent=Coral]")).toBeTruthy());
  rerender(card({ ...file, projectId: "outside" }));
  expect(container.querySelector("[data-pc-accent]")).toBeNull();
  expect((await screen.findByText("ok.md")).closest("[data-pc-accent]")).toBeNull();
  expect(get).not.toHaveBeenCalledWith("outside");
});
