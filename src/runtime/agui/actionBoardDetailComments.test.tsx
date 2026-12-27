// @vitest-environment jsdom
// The Action Board task detail hosts the core CommentThreads panel (C40) for
// the selected task, through the extension host door. Everything is real
// (store, runtime bindings, comments port, decoder, global bridge) except the
// backend behind `window.lensElectron`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { writeSelectedActionId } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardDetailSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

/**
 *: no sticky membership. The Send names who this one comment goes to and never
 * claims anyone "will receive later comments on this thread" (the retired join hover).
 */
function plainSend<T extends HTMLElement>(send: T, names: string): T {
  // Its accessible name (an icon-only Send has no text of its own).
  expect(send.getAttribute("aria-label") || send.textContent || "").toContain(names);
  expect(send.getAttribute("title") ?? "").not.toMatch(/later comments/);
  return send;
}

const backend = createFakeActionItemsBackend();

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function task(id: string, ref: string, title: string): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    ref,
    title,
    project: "Project One",
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    metadata: {},
  } as PersistedActionItem;
}

function install(comments: ReturnType<typeof createTestRuntime>["comments"] | null = domainCommentsRuntime()) {
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      ...(comments ? { comments } : {}),
      projects: {
        list: async () => ({ projects: [{ id: "p1", name: "Project One" }] }),
      } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }),
  );
}

function renderDetail() {
  return render(
    <Bridge>
      <ActionBoardDetailSurface
        {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<
          typeof ActionBoardDetailSurface
        >[0])}
      />
    </Bridge>,
  );
}

const panel = () => screen.getByRole("region", { name: /^(Task|Ticket) comments$/ });

/** The detail renders once the store has loaded the selected item. */
async function renderDetailWithPanel() {
  const view = renderDetail();
  await screen.findByRole("region", { name: /^(Task|Ticket) comments$/ });
  return view;
}
const title = () => screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement;

// Adapted (task card mock-up, screen 05): the card shows a thread's latest comments in full, no fold.
const preview = (text: string) => within(panel()).findByText(text, { selector: ".lens-comments-card-text, .lens-comments-card-text *" });
/** A sent comment's card text, which may lead with the owner's chip ("@manager …"). */
async function expandPreview(text: string) {
  await within(panel()).findByText((_, element) =>
    Boolean(element?.matches(".lens-comments-card-text") && element.textContent?.includes(text)));
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function select(id: string) {
  await act(async () => {
    writeSelectedActionId(id);
  });
  await flush();
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  backend.table.set("a1", task("a1", "T-1", "Plan release"));
  backend.table.set("b1", task("b1", "T-2", "Write notes"));
  writeSelectedActionId("a1");
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Action Board task detail: comment threads", () => {
  it("shows the selected task's threads with its alias and title", async () => {
    install();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await domain.appendComment(thread.id, { kind: "note", body: "About the release" });
    await renderDetailWithPanel();
    const snippet = await preview("About the release");
    expect(snippet.closest("li")?.getAttribute("aria-label")).toBe("Comment TH-1#1");
    expect(screen.getByRole("heading", { name: "Plan release" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy task alias T-1" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(
      backend.state.calls.find((call) => call.command === "comments.threads_list")?.args,
    ).toMatchObject({ subject: { kind: "task", taskId: "a1" } });
  });

  it("switches subject with the selected task and never mixes threads or drafts", async () => {
    install();
    await domain.appendComment((await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" })).id, {
      kind: "note",
      body: "Only about A",
    });
    await domain.appendComment((await domain.openCommentThread({ kind: "task", v: 1, taskId: "b1" })).id, {
      kind: "note",
      body: "Only about B",
    });
    await renderDetailWithPanel();
    const boxA = await within(panel()).findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(boxA, { target: { value: "Draft for A" } });

    await select("b1");
    await preview("Only about B");
    expect(within(panel()).queryByText("Only about A")).toBeNull();
    expect(screen.getByRole("heading", { name: "Write notes" })).toBeTruthy();
    expect(
      (within(panel()).getByRole("textbox", { name: "Comment on TH-2" }) as HTMLTextAreaElement).value,
    ).toBe("");
    expect(within(panel()).queryByDisplayValue("Draft for A")).toBeNull();

    await select("a1");
    await preview("Only about A");
    expect(within(panel()).queryByText("Only about B")).toBeNull();
    expect(
      (within(panel()).getByRole("textbox", { name: "Comment on TH-1" }) as HTMLTextAreaElement).value,
    ).toBe("Draft for A");
  });

  it("keeps the detail editor's own draft through comment refreshes", async () => {
    install();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Plan release"));
    fireEvent.change(title(), { target: { value: "Plan the release well" } });
    expect(screen.getByText("Unsaved")).toBeTruthy();

    await act(async () => {
      await domain.appendComment(thread.id, { kind: "note", body: "From another window" });
    });
    expect(screen.queryByRole("region", { name: /^(Task|Ticket) comments$/ })).toBeNull();
    expect(title().value).toBe("Plan the release well");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    expect(backend.table.get("a1")?.title).toBe("Plan release");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await preview("From another window");
  });

  it("saves a comment here without sending it anywhere", async () => {
    install();
    await renderDetailWithPanel();
    const box = await within(panel()).findByRole("textbox", { name: "Start a comment thread" });
    const before = backend.state.calls.length;
    fireEvent.change(box, { target: { value: "Check the totals" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await expandPreview("Check the totals");
    expect(within(panel()).getByTitle("Saved here. Not sent to an agent yet.")).toBeTruthy();
    const commands = backend.state.calls.slice(before).map((call) => call.command);
    expect(commands).toContain("comments.entry_append");
    expect(commands.filter((command) => /send|admit|relay|receipt|deliver|chat\./.test(command))).toEqual([]);
  });

  it("keeps the detail editor working when the comments port fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    install({
      ...domainCommentsRuntime(),
      listThreads: () => {
        throw new Error("comments store is offline");
      },
    } as ReturnType<typeof createTestRuntime>["comments"]);
    await renderDetailWithPanel();
    const alert = await within(panel()).findByRole("alert");
    expect(alert.textContent).toContain("Could not load comments.");
    expect(alert.textContent).toContain("comments store is offline");

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Plan release"));
    fireEvent.change(title(), { target: { value: "Still editable" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(backend.table.get("a1")?.title).toBe("Still editable"));
  });
});

// Sending from the task detail (C40 "Sending to an agent"), end to end in the
// renderer: the Action Board detail, the host door's delivery hook, the REAL
// Nexus project binding over a real NexusUi (only its backend invoke, the IPC
// to the plugin's Python verbs, is faked) and the comments backend fake.
describe("Action Board task detail: sending a comment to the task's agent", () => {
  const GATEWAY = "http://127.0.0.1:4100";
  const AGENT_LINK = {
    id: "link-triage",
    project_id: "p1",
    kind: "nexus-agent",
    source: GATEWAY,
    target_id: "a_triage",
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: "triage (stored)" },
    provider_id: "lens.nexus",
    integration_id: "nexus",
  };
  let unregister: (() => void) | null = null;

  async function registerNexus(dm: (args: unknown) => unknown) {
    const { NexusUi } = await import("../../../plugins/lens.nexus/ui/runtime");
    const { createProjectNexusIntegrationBinding } = await import(
      "../../../plugins/lens.nexus/ui/ProjectNexusIntegration"
    );
    const { registerBundledExtension, unregisterExtension } = await import("@/stores/extensions/extensionHost");
    const invoke = vi.fn(async (verb: string, args?: unknown) => {
      if (verb === "status") return { configured: true, connected: true, gatewayUrl: GATEWAY, recordingMode: "gateway" };
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        return { members: [{ agentId: "a_triage", name: "triage", sessionId: "s_t", agent: "claude", role: null, presence: "online", currentWork: null }] };
      }
      if (verb === "dm_agent") return dm(args);
      throw new Error(`unexpected verb ${verb}`);
    });
    const ui = new NexusUi({
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: { invoke },
      nav: { openSurface: vi.fn() },
      storage: { has: () => false, get: (_key: string, fallback?: unknown) => fallback, set: async () => undefined, delete: async () => undefined, keys: () => [], clear: async () => undefined },
      events: { on: () => () => undefined },
      fail: vi.fn(),
    } as never);
    const binding = createProjectNexusIntegrationBinding(ui);
    registerBundledExtension(
      { id: "lens.nexus", name: "Nexus", description: "d", status: "installed", Icon: () => null } as never,
      (host) => {
        host.projectIntegrations.register({
          id: "nexus",
          contract: "lens.project-nexus",
          version: 1,
          title: "Agents and channels",
          goToLabel: "Open",
          fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
          ...binding,
        } as never);
      },
    );
    unregister = () => unregisterExtension("lens.nexus");
    return invoke;
  }

  function installWithLinks({ hasManager = false } = {}) {
    installLensRuntime(
      createTestRuntime({
        actionItems: domainActionItemsRuntime(),
        comments: domainCommentsRuntime(),
        projects: {
          list: async () => ({ projects: [{ id: "p1", name: "Project One" }] }),
          get: async (id: string) => ({ project: { id }, runtime_links: id === "p1" ? [AGENT_LINK] : [] }),
          getManager: async (id: string) => ({
            project_id: id,
            status: hasManager ? "set" : "unset",
            link: hasManager ? {
              link_row_id: AGENT_LINK.id, kind: AGENT_LINK.kind, source: GATEWAY, target_id: AGENT_LINK.target_id,
            } : null,
          }),
        } as unknown as ReturnType<typeof createTestRuntime>["projects"],
      }),
    );
  }

  afterEach(() => {
    unregister?.();
    unregister = null;
    backend.comments.reset();
  });

  //: an unassigned task has no owner, and the project manager is no default: its
  // first comment reaches the manager over Nexus only when it @mentions them.
  it("addresses an unassigned task's first comment to its project manager over Nexus only when it mentions them", async () => {
    const invoke = await registerNexus(() => ({ status: "accepted", messageId: "m_pm", reason: "" }));
    installWithLinks({ hasManager: true });
    await renderDetailWithPanel();
    const field = within(panel()).getByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(field, { target: { value: "Please coordinate the review." } });
    // No owner, no mention: Save only, never the project manager by default.
    expect(await within(panel()).findByRole("button", { name: "Save comment" })).toBeTruthy();
    expect(within(panel()).queryByRole("button", { name: "Send to triage" })).toBeNull();
    fireEvent.change(field, { target: { value: "@triage Please coordinate the review." } });
    fireEvent.click(plainSend(await within(panel()).findByRole("button", { name: "Send to triage" }), "triage"));
    await expandPreview("Please coordinate the review.");
    const entry = await within(panel()).findByRole("listitem", { name: "Comment TH-1#1" });
    // simplified: Nexus's own answer, per recipient (no receipt line, no Retry).
    expect(await within(entry).findByText(/Sent to @triage/)).toBeTruthy();
    expect(invoke.mock.calls.filter(([verb]) => verb === "dm_agent")).toEqual([[
      "dm_agent", expect.objectContaining({
        agentId: AGENT_LINK.target_id, expectedGatewayUrl: GATEWAY, message: expect.stringContaining("Please coordinate the review."),
      }),
    ]]);
  });

  it("sends to the task's assignee agent over Nexus and shows the receipt, then the agent's reply", async () => {
    backend.table.set("a1", { ...task("a1", "T-1", "Plan release"), project: "p1", assignee: { type: "user", id: "a_triage" } } as PersistedActionItem);
    const invoke = await registerNexus(() => ({ status: "accepted", messageId: "m_77", reason: "" }));
    installWithLinks();
    render(
      <Bridge>
        <ActionBoardDetailSurface
          {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])}
        />
      </Bridge>,
    );
    await screen.findByRole("region", { name: /^(Task|Ticket) comments$/ });

    expect(await screen.findByTitle("Project: Project One")).toBeTruthy();
    expect(screen.queryByTitle("Project: p1")).toBeNull();

    // The target is explicit and visible before sending: the assignee's agent.
    await within(panel()).findByPlaceholderText("Comment or @mention…");

    fireEvent.change(within(panel()).getByRole("textbox", { name: "Start a comment thread" }), {
      target: { value: "Can you check the query string?" },
    });
    fireEvent.click(plainSend(within(panel()).getByRole("button", { name: "Send to triage" }), "triage"));

    await expandPreview("Can you check the query string?");
    const entry = await within(panel()).findByRole("listitem", { name: "Comment TH-1#1" });
    // simplified: Nexus's own answer, per recipient (no receipt line, no Retry).
    await waitFor(() => expect(within(entry).getByText(/Sent to @triage/)).toBeTruthy());
    const dms = invoke.mock.calls.filter((call) => call[0] === "dm_agent");
    expect(dms).toHaveLength(1);
    const sent = dms[0][1] as Record<string, string>;
    expect(sent).toMatchObject({
      agentId: "a_triage",
      name: "triage",
      expectedGatewayUrl: GATEWAY,
    });
    // One normal Nexus send: its own key per send (no Lens replay key).
    expect(sent.idempotencyKey).toMatch(/^lens-comment:\S+$/);
    // The shared store also names the message itself, for the agent only.
    const message = JSON.parse(sent.message);
    if (message.payload.address !== undefined) expect(message.payload.address).toBe("TH-1:001");
    delete message.payload.address;
    expect(message).toEqual({
      type: "message-thread",
      source: "action-board",
      payload: {
        //: the owner's @name leads the comment sent to them.
        id: "T-1/TH-1", type: "task", seq: 0, content: "@triage Can you check the query string?",
        reply: expect.stringMatching(/ reply T-1\/TH-1(:001)? "<your reply>"$/),
        history: expect.stringMatching(/ history T-1\/TH-1(:001)?$/),
      },
    });

    backend.comments.storeEntry("thread-1", {
      kind: "reply", source: "local_script", author: { type: "agent", id: "triage", label: "triage" },
      body: "Checked: the redirect drops it.",
    });
    // A direct write has no renderer event. Returning to the board polls the store.
    fireEvent(document, new Event("visibilitychange"));
    const reply = await within(panel()).findByRole("listitem", { name: "Comment TH-1#2" });
    expect(within(reply).getByText("Checked: the redirect drops it.")).toBeTruthy();
    expect(within(reply).getByRole("button", { name: "Posted with the comment thread reply script" })).toBeTruthy();
    expect(invoke.mock.calls.filter(([verb]) => verb === "dm_agent")).toHaveLength(1);
    const latest = (await preview("Checked: the redirect drops it.")).closest("li")!;
    expect(within(latest).getByText("triage")).toBeTruthy();
  });

  // (owner by name): the board's Owner picker is the real way a task gets its
  // owner. Whatever it stores must resolve the comment owner to exactly that agent: a task
  // given to manager from the picker sends its comments to manager, the owner chip first.
  it("a task given to coordinator from the Owner picker has coordinator as its comment owner", async () => {
    const invoke = await registerNexus(() => ({ status: "accepted", messageId: "m_own", reason: "" }));
    installWithLinks();
    await renderDetailWithPanel();
    await within(panel()).findByRole("button", { name: "Save comment" });
    fireEvent.keyDown(await screen.findByRole("button", { name: "Change owner: none" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "triage" }));
    await waitFor(() => expect(backend.table.get("a1")?.assignee.id).toBeTruthy());
    // The owner shows by the agent's name.
    expect(await screen.findByRole("button", { name: "Change owner: triage" })).toBeTruthy();
    // The comment owner is manager: her chip leads and a plain comment is sent to her.
    await within(panel()).findByPlaceholderText("Comment or @mention…");
    fireEvent.change(within(panel()).getByRole("textbox", { name: "Start a comment thread" }), { target: { value: "Ping" } });
    fireEvent.click(plainSend(await within(panel()).findByRole("button", { name: "Send to triage" }), "triage"));
    await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "dm_agent")).toHaveLength(1));
    expect(invoke.mock.calls.filter(([verb]) => verb === "dm_agent")[0]![1]).toMatchObject({ agentId: "a_triage" });
    // What the picker stored resolves to exactly that target: its exact id, never a name.
    expect(backend.table.get("a1")?.assignee).toEqual({ type: "user", id: "a_triage" });
  });

  it("does not preselect an unmatched assignee, and shows a Nexus refusal", async () => {
    backend.table.set("a1", { ...task("a1", "T-1", "Plan release"), assignee: { type: "user", id: "ghost" } } as PersistedActionItem);
    const invoke = await registerNexus(() => ({ status: "refused", messageId: null, reason: "Nexus refused the message (404): unknown agent" }));
    installWithLinks();
    render(
      <Bridge>
        <ActionBoardDetailSurface
          {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])}
        />
      </Bridge>,
    );
    await screen.findByRole("region", { name: /^(Task|Ticket) comments$/ });
    await within(panel()).findByRole("button", { name: "Save comment" });
    // slice 3: no recipient picker; an @mention chooses who it goes to.
    expect(within(panel()).queryByRole("button", { name: /^Change recipient/ })).toBeNull();
    const field = within(panel()).getByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    fireEvent.change(field, { target: { value: "Ping" } });
    // No owner (the assignee is not a target here): Save only, and no owner chip leads the field.
    expect(within(panel()).getByRole("button", { name: "Save comment" })).toBeTruthy();
    expect(field.closest(".lens-comments-mention-field")!.querySelector(".lens-comments-mention-chip[data-owner]")).toBeNull();

    fireEvent.change(field, { target: { value: "Ping @tri" } });
    field.setSelectionRange(9, 9);
    fireEvent.change(field, { target: { value: "Ping @tri" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("Ping @triage ");
    fireEvent.click(plainSend(within(panel()).getByRole("button", { name: "Send to triage" }), "triage"));

    await expandPreview("Ping @triage");
    const entry = await within(panel()).findByRole("listitem", { name: "Comment TH-1#1" });
    // Nexus's error text, shown as Nexus returned it; no Retry, and nothing is sent again.
    await waitFor(() =>
      expect(within(entry).getByText("Not sent to @triage: Nexus refused the message (404): unknown agent")).toBeTruthy(),
    );
    expect(within(panel()).queryByRole("button", { name: /Retry/ })).toBeNull();
    expect(invoke.mock.calls.filter((call) => call[0] === "dm_agent")).toHaveLength(1);
  });

  it("resolves a unique name-based assignee to that linked agent", async () => {
    backend.table.set("a1", { ...task("a1", "T-1", "Plan release"), assignee: { type: "user", id: "triage" } } as PersistedActionItem);
    const invoke = await registerNexus(() => ({ status: "accepted", messageId: "m_name_owner" }));
    installWithLinks();
    render(
      <Bridge>
        <ActionBoardDetailSurface
          {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])}
        />
      </Bridge>,
    );
    await screen.findByRole("region", { name: /^(Task|Ticket) comments$/ });
    const field = await within(panel()).findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    fireEvent.change(field, { target: { value: "Ping by name" } });
    fireEvent.click(plainSend(await within(panel()).findByRole("button", { name: "Send to triage" }), "triage"));
    await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "dm_agent")).toHaveLength(1));
    expect(invoke.mock.calls.filter(([verb]) => verb === "dm_agent")[0]![1]).toMatchObject({ agentId: "a_triage" });
  });
});
