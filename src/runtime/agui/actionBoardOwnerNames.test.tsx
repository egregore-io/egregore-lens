// @vitest-environment jsdom
// the Owner picker stores a linked agent by its exact target id (r2). Every board
// view that shows a task's owner must show the agent's NAME through the one resolver the
// picker uses: the list's owner column and its grouping (label by name, key by id), the board
// card's meta. An agent id no linked agent has reads "Unknown agent", the id only on hover;
// a plain stored name keeps showing that name.
import { standOnPhone } from "@/testing/phone";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { listProjects, updateActionItem } from "@/runtime/implementations/tauriDomains";
import { ActionBoardUpdates } from "@/ui/extensions/action-board/ActionBoardUpdates";
import { ActionBoardList } from "@/ui/extensions/action-board/ActionBoardList";
import { ActionBoardProjectView } from "@/ui/extensions/action-board/ActionBoardSurface";
import { EMPTY_DRAFT, normalizeActionItem } from "@/ui/extensions/action-board/actionBoardModel";
import { resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";

const COORDINATOR_ID = "a_s_012345670090f32f0d78b58e1f070c2a";
const GONE_ID = "a_s_ffffffffffffffffffffffffffffffff";
vi.mock("@/ui/extensions/host", async (original) => ({
  ...(await original<typeof import("@/ui/extensions/host")>()),
  useOpenTaskTabOptional: () => vi.fn(),
  useOpenTaskTabReplacing: () => vi.fn(),
  useProjectCommentDelivery: ({ projectId }: { projectId: string | null }) => projectId === "p1"
    ? { loading: false, targets: [{ linkId: "link-t", label: "triage", state: "online", recipient: { projectId: "p1", kind: "nexus-agent", source: "g", targetId: COORDINATOR_ID } }] }
    : null,
  // the owner names are read from the read-only linked-targets hook.
  useProjectLinkedTargets: (projectId: string | null) => ({
    runtime: {}, loading: false,
    targets: projectId === "p1"
      ? [{ linkId: "link-t", label: "triage", state: "online", recipient: { projectId: "p1", kind: "nexus-agent", source: "g", targetId: COORDINATOR_ID } }]
      : [],
  }),
}));
const backend = createFakeActionItemsBackend();

function task(id: string, ref: string, title: string, assignee: string) {
  return { ...EMPTY_DRAFT, id, ref, title, project: "One", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, status: "todo",
    assignee: { type: "user" as const, id: assignee } };
}

beforeEach(() => {
  backend.reset();
  backend.install();
  window.localStorage.clear();
  resetProjectTabBoardScopesForTest();
  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime(), projects: { list: listProjects } as never,
  }));
  backend.table.set("t1", task("t1", "T-1", "Picked owner", COORDINATOR_ID) as never);
  backend.table.set("t2", task("t2", "T-2", "Named owner", "navigator") as never);
  backend.table.set("t3", task("t3", "T-3", "Gone owner", GONE_ID) as never);
});
afterEach(async () => { cleanup(); await act(async () => undefined); delete window.lensElectron; });

/** What a row's owner shows inline, and its hover text. */
function ownerOf(title: string) {
  const row = screen.getByText(title).closest<HTMLElement>("[data-ticket]")!;
  const own = row.querySelector<HTMLElement>(".lens-abl-own")!;
  return { text: own.querySelector(".lens-abl-nm")!.textContent, title: own.getAttribute("title") };
}

describe("a task's owner reads by name on every board view", () => {
  it("the list's owner column: the linked agent's name, a plain name as is, an unknown agent id as Unknown agent with the id on hover", async () => {
    render(<ActionBoardProjectView projectId="p1" projectName="One" />);
    await screen.findByText("Picked owner");
    await waitFor(() => expect(ownerOf("Picked owner").text).toBe("triage"));
    expect(ownerOf("Named owner").text).toBe("navigator");
    expect(ownerOf("Gone owner").text).toBe("Unknown agent");
    expect(ownerOf("Gone owner").title).toContain(GONE_ID);
    // No raw agent id is printed inline anywhere on the list.
    expect(document.body.textContent).not.toContain(COORDINATOR_ID);
    expect(document.body.textContent).not.toContain(GONE_ID);
  });

  it("grouped by owner: one group per id, labelled by name", async () => {
    const rows = [...backend.table.values()].map((item) => normalizeActionItem(item)!);
    render(<ActionBoardList items={rows} scope="p1" grouping="assignee" openId={null} onOpen={vi.fn()} />);
    await screen.findByText("Picked owner");
    await waitFor(() => expect([...document.querySelectorAll(".lens-abl-gn")].map((label) => label.textContent))
      .toEqual(expect.arrayContaining(["triage", "navigator", "Unknown agent"])));
    const labels = [...document.querySelectorAll<HTMLElement>(".lens-abl-gn")];
    expect(labels.find((label) => label.textContent === "Unknown agent")!.getAttribute("title")).toContain(GONE_ID);
    expect(document.body.textContent).not.toContain(COORDINATOR_ID);
  });

  it("the board card's meta names the owner", async () => {
    standOnPhone();
    render(<ActionBoardProjectView projectId="p1" projectName="One" />);
    await screen.findByText("Picked owner");
    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    const card = (await screen.findByText("Picked owner")).closest("article, li, .lens-project-action") as HTMLElement;
    await waitFor(() => expect(within(card).getByText("triage")).toBeTruthy());
    expect(card.textContent).not.toContain(COORDINATOR_ID);
  });
});

// (real-app D): the ticket's Updates entry for an owner change named the raw id
// ("Assigned to a_s_6036…"). It reads through the same owner resolver.
describe("the Updates entry for an owner change names the owner", () => {
  it("Assigned to coordinator for her id; Assigned to Unknown agent (id on hover) for an id no agent has", async () => {
    await updateActionItem("t2", { assignee: { type: "user", id: COORDINATOR_ID } } as never);
    await updateActionItem("t2", { assignee: { type: "user", id: GONE_ID } } as never);
    render(<ActionBoardUpdates item={{ id: "t2", ref: "T-2", egregoreProjectId: "p1" }} />);
    await waitFor(() => expect(document.querySelectorAll("[data-update-kind=assignee_change]")).toHaveLength(2));
    await waitFor(() => expect(document.body.textContent).toContain("Assigned to triage"));
    expect(document.body.textContent).toContain("Assigned to Unknown agent");
    expect(document.body.textContent).not.toContain(COORDINATOR_ID);
    expect(document.body.textContent).not.toContain(GONE_ID);
    const unknown = [...document.querySelectorAll<HTMLElement>("[data-update-kind=assignee_change] .lens-upd-line span")]
      .find((line) => line.textContent === "Assigned to Unknown agent")!;
    expect(unknown.getAttribute("title")).toContain(GONE_ID);
  });
});
