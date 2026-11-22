// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "./store";
import type { NexusMember, NexusStatus, NexusThread } from "./model";
import type {
  ProjectIntegrationRuntimeLink,
  ProjectRuntimeLinkActions,
  RuntimeLinkResult,
} from "./plugin-api";
import {
  ProjectNexusIntegrationView,
  createProjectNexusIntegrationBinding,
  dedupeProjectThreadMessages,
  gatewaySourceProblem,
  projectNexusLinks,
  THREAD_LINK_UNAVAILABLE,
  type ProjectNexusUi,
} from "./ProjectNexusIntegration";
import nexusManifest from "../lens-plugin.json";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:7777";
const OTHER_GATEWAY = "http://localhost:7777";

describe("Nexus project integration: threads", () => {
  // Changed: thread links no longer resolve (thread routes are not source-
  // fenced), so they list in stored order as unavailable, never "resolved".
  it("lists stored thread links as refused and never matches a legacy link by name", () => {
    const threads: NexusThread[] = [
      { name: "older", members: [], lastAt: 2 },
      { name: "other", members: [], lastAt: 10 },
      { name: "newer", members: [], lastAt: 8 },
      { name: "legacy", members: [], lastAt: 12 },
    ];
    const listed = projectNexusLinks(
      [
        runtimeLink("nexus-thread", "older"),
        runtimeLink("nexus-thread", "newer"),
        runtimeLink("session", "other"),
        runtimeLink("nexus-thread", "legacy", { source: null }),
      ],
      snapshotWith({ threads }),
      "project-7",
    );
    expect(
      listed.threads.map((entry) => [entry.link.target_id, entry.resolution.state]),
    ).toEqual([
      ["older", "unavailable"],
      ["newer", "unavailable"],
      ["legacy", "unresolved"],
    ]);
  });

  it("omits real threads without an authoritative nexus-thread runtime link", () => {
    render(view({ runtimeLinks: [runtimeLink("nexus-thread", "thread-one")] }));

    expect(screen.getByText("thread-one")).toBeTruthy();
    expect(screen.queryByText("unlinked-thread")).toBeNull();
  });

  it("deduplicates message redelivery by canonical row key", () => {
    expect(
      dedupeProjectThreadMessages([
        message("m1", "first"),
        message("m1", "duplicate"),
        message("m2", "second"),
      ]).map((row) => row.body),
    ).toEqual(["first", "second"]);
  });

  // Changed (was "renders title-only summary and the selected link's
  // conversation when expanded"): a source-matching linked thread is listed
  // with the refusal text and has no button, selection or history preview.
  it.each(["summary", "expanded"] as const)(
    "lists a source-matching linked thread as refused, with no open and no history in %s mode",
    async (mode) => {
      const ui = fakeUi();
      const onSelect = vi.fn();
      render(
        view({
          ui,
          mode,
          runtimeLinks: [runtimeLink("nexus-thread", "thread-one")],
          selectedId: "link-thread-one",
          onSelect,
        }),
      );
      await act(async () => {});
      expect(screen.getByText(THREAD_LINK_UNAVAILABLE)).toBeTruthy();
      expect(screen.queryByRole("button", { name: /thread-one/ })).toBeNull();
      expect(ui.conversationRows).not.toHaveBeenCalled();
      expect(screen.queryByText("message body")).toBeNull();
      expect(onSelect).not.toHaveBeenCalled();
    },
  );

  // Kept from "never substitutes the first thread" (Amendment 5): no
  // selection, null or unknown, ever loads a thread.
  it.each([null, "missing-link"])("never substitutes a thread when the selection is %s", async (selectedId) => {
    const ui = fakeUi();
    const onSelect = vi.fn();
    render(
      view({ ui, mode: "expanded", runtimeLinks: [runtimeLink("nexus-thread", "thread-one")], selectedId, onSelect }),
    );
    await act(async () => {});
    expect(onSelect).not.toHaveBeenCalled();
    expect(ui.conversationRows).not.toHaveBeenCalled();
  });

  // Changed (was "reloads an expanded conversation when its store revision
  // changes"): a store revision for the thread never triggers a history read.
  it("never reads linked thread history, even when the thread's store revision changes", async () => {
    const harness = mutableUi();
    render(
      view({
        ui: harness.ui,
        mode: "expanded",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one")],
        selectedId: "link-thread-one",
      }),
    );
    act(() => harness.bumpConversation("thread:thread-one"));
    await act(async () => {});
    expect(harness.ui.conversationRows).not.toHaveBeenCalled();
  });

  it("shows a legacy thread link as unresolved, with no preview and no selection", async () => {
    const ui = fakeUi();
    render(
      view({
        ui,
        mode: "expanded",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one", { source: null })],
        selectedId: "link-thread-one",
      }),
    );
    expect(screen.getByText("Unresolved source — relink required")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /thread-one/ })).toBeNull();
    await act(async () => {});
    expect(ui.conversationRows).not.toHaveBeenCalled();
  });

  it("offers no Link thread control in this slice", () => {
    render(view({ runtimeLinkActions: fakeActions() }));
    expect(screen.queryByRole("button", { name: /link thread/i })).toBeNull();
  });
});

describe("Nexus project integration: linking agents", () => {
  it("lists only agents with a Gateway identity on the connected Gateway, once each", () => {
    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "ada", agentId: "a_ada", sessionId: "s_ada_1" }),
            member({ name: "ada", agentId: "a_ada", sessionId: "s_ada_2", presence: "offline" }),
            member({ name: "human", agentId: null, sessionId: "s_human", agent: "human" }),
            member({ name: "staged", agentId: "", sessionId: "s_staged" }),
            member({ name: "internal", agentId: "a_internal", sessionId: "s_int", agent: "egregore" }),
            member({ name: "bo", agentId: "a_bo", sessionId: "s_bo" }),
          ],
        }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    const picker = screen.getByRole("combobox", { name: "Agent to link" });
    expect(
      within(picker)
        .getAllByRole("option")
        .map((option) => [(option as HTMLOptionElement).value, option.textContent]),
    ).toEqual([
      ["", "Choose an agent"],
      ["a_ada", "ada"],
      ["a_bo", "bo"],
    ]);
  });

  it("tells two agents with the same name apart in the picker", () => {
    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "ada", agentId: "a_ada_one", sessionId: "s1" }),
            member({ name: "ada", agentId: "a_ada_two", sessionId: "s2" }),
          ],
        }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    const labels = within(screen.getByRole("combobox", { name: "Agent to link" }))
      .getAllByRole("option")
      .slice(1)
      .map((option) => option.textContent);
    expect(labels).toEqual(["ada (a_ada_one)", "ada (a_ada_two)"]);
  });

  it("links the chosen agent by its Gateway identity and the exact Gateway URL", async () => {
    const actions = fakeActions();
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
        runtimeLinkActions: actions,
      }),
    );
    linkAgent("a_ada");
    await waitFor(() => expect(actions.add).toHaveBeenCalledTimes(1));
    expect(actions.add).toHaveBeenCalledWith({
      kind: "nexus-agent",
      source: GATEWAY,
      targetId: "a_ada",
      metadata: { label: "ada" },
    });
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", "   "],
    ["over 512 characters", `http://127.0.0.1:7777/${"x".repeat(512)}`],
    ["a control character", "http://127.0.0.1:7777\u0007"],
    ["userinfo", "http://user:pass@127.0.0.1:7777"],
    ["a query", "http://127.0.0.1:7777?token=1"],
    ["an empty query", "http://127.0.0.1:7777?"],
    ["a fragment", "http://127.0.0.1:7777#x"],
    ["a non-http scheme", "ws://127.0.0.1:7777"],
    ["no host", "http://"],
    ["a non-loopback host", "http://10.0.0.5:7777"],
  ])("refuses a source with %s before calling add", async (_label, gatewayUrl) => {
    const actions = fakeActions();
    render(
      view({
        ui: fakeUi({
          status: { configured: true, connected: true, gatewayUrl },
          members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })],
        }),
        runtimeLinkActions: actions,
      }),
    );
    expect(screen.getByText(/can't be saved as a link source/)).toBeTruthy();
    const button = screen.getByRole("button", { name: "Link agent" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await act(async () => {});
    expect(actions.add).not.toHaveBeenCalled();
  });

  it("checks the raw source without normalising it", () => {
    expect(gatewaySourceProblem("http://127.0.0.1:7777")).toBeNull();
    expect(gatewaySourceProblem("http://localhost:7777/")).toBeNull();
    expect(gatewaySourceProblem("https://[::1]:7777")).toBeNull();
    expect(gatewaySourceProblem("http://LOCALHOST:7777")).toBeNull();
    expect(gatewaySourceProblem(" http://127.0.0.1:7777")).not.toBeNull();
    expect(gatewaySourceProblem("http://127.0.0.1:7777/p@th")).toBeNull();
    expect(gatewaySourceProblem("http://a@127.0.0.1:7777")).not.toBeNull();
    expect(gatewaySourceProblem(null)).not.toBeNull();
  });

  it.each<[RuntimeLinkResult, string]>([
    [refusal("owner_conflict"), "This agent is already linked to this project from somewhere else; nothing was changed."],
    [refusal("invalid"), "Projects refused the link as invalid; nothing was saved."],
    [refusal("unavailable"), "Projects is unavailable; nothing was saved."],
    [refusal("kind_not_declared"), "This panel is not allowed to link agents; nothing was saved."],
    [{ status: "refused", code: "retired", committed: false, message: "x" }, "This view closed before the link was sent; nothing was saved."],
    [{ status: "refused", code: "retired", committed: true, message: "x" }, "The link was saved, but this view closed before the result returned."],
    [refusal("unknown"), "Outcome unknown, not retried."],
  ])("renders the %s refusal and never retries", async (result, text) => {
    const actions = fakeActions({ add: result });
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
        runtimeLinkActions: actions,
      }),
    );
    linkAgent("a_ada");
    expect(await screen.findByText(text)).toBeTruthy();
    await act(async () => {});
    expect(actions.add).toHaveBeenCalledTimes(1);
  });

  it("has no link control when the host gives no writer", () => {
    render(view({ ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s1" })] }) }));
    expect(screen.queryByRole("combobox", { name: "Agent to link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Link agent" })).toBeNull();
  });

  it("disables the link control with a reason when no Gateway is connected", () => {
    render(
      view({
        ui: fakeUi({ status: { configured: true, connected: false, gatewayUrl: GATEWAY } }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByText("Connect to a Nexus Gateway to link agents.")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Link agent" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("Nexus project integration: linked agents", () => {
  it("resolves a link by agent id, so a renamed agent shows its current name and presence", () => {
    render(
      view({
        ui: fakeUi({
          members: [member({ name: "ada-renamed", agentId: "a_ada", sessionId: "s_ada", presence: "busy" })],
        }),
        runtimeLinks: [agentLink("a_ada", { metadata: { label: "ada" } })],
      }),
    );
    const row = screen.getByRole("button", { name: /ada-renamed/ });
    expect(row.textContent).toContain("busy");
    expect(screen.queryByText("ada")).toBeNull();
  });

  it("never matches a different agent with the same name", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_other", sessionId: "s_other" })] }),
        runtimeLinks: [agentLink("a_ada", { metadata: { label: "ada" } })],
      }),
    );
    expect(screen.queryByRole("button", { name: /ada/ })).toBeNull();
    expect(screen.getByText("Not on this Gateway")).toBeTruthy();
  });

  it("shows the same agent id linked on another Gateway as unavailable", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
        runtimeLinks: [agentLink("a_ada", { source: OTHER_GATEWAY, metadata: { label: "ada" } })],
      }),
    );
    expect(screen.queryByRole("button", { name: /ada/ })).toBeNull();
    expect(screen.getByText("Linked on another Gateway")).toBeTruthy();
  });

  it("shows a null-source agent link as unresolved with no remove and no open", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
        runtimeLinks: [agentLink("a_ada", { source: null, metadata: { label: "ada" } })],
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByText("Unresolved source — relink required")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /unlink/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^ada/ })).toBeNull();
  });

  it("lists a link created outside this panel without an Unlink control", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
        runtimeLinks: [agentLink("a_ada", { provider_id: null, integration_id: null })],
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByRole("button", { name: /^ada/ })).toBeTruthy();
    expect(screen.getByText("Linked outside this panel")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /unlink/i })).toBeNull();
  });

  it("removes its own link by id and explains a not_found refusal", async () => {
    const actions = fakeActions({ remove: refusal("not_found") });
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
        runtimeLinks: [agentLink("a_ada")],
        runtimeLinkActions: actions,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Unlink ada" }));
    expect(
      await screen.findByText("This link was not created here and can't be removed from this panel."),
    ).toBeTruthy();
    expect(actions.remove).toHaveBeenCalledTimes(1);
    expect(actions.remove).toHaveBeenCalledWith({ id: "link-a_ada" });
    expect(screen.getByRole("button", { name: /^ada/ })).toBeTruthy();
  });

  it("selects an agent by its link id", () => {
    const onSelect = vi.fn();
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
        runtimeLinks: [agentLink("a_ada")],
        onSelect,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /ada/ }));
    expect(onSelect).toHaveBeenCalledWith("link-a_ada");
  });
});

describe("Nexus project integration: compact rows", () => {
  /** Visible words only: visually hidden labels removed. */
  const visibleText = (node: Element) => {
    const copy = node.cloneNode(true) as Element;
    copy.querySelectorAll(".nx-project-sr").forEach((hidden) => hidden.remove());
    return copy.textContent ?? "";
  };

  it("draws a linked agent as its avatar, name and presence dot; the presence word is its hover and hidden label", () => {
    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "paul", agentId: "a_paul", sessionId: "s_paul", presence: "online" }),
            member({ name: "ray", agentId: "a_ray", sessionId: "s_ray", presence: "offline" }),
          ],
        }),
        runtimeLinks: [agentLink("a_paul"), agentLink("a_ray")],
      }),
    );
    const paul = screen.getByRole("button", { name: "paul, online" });
    expect(paul.querySelector("svg.nx-identicon")).toBeTruthy();
    expect(paul.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("online");
    expect(paul.getAttribute("title")).toBe("online");
    expect(visibleText(paul)).toBe("paul");
    const ray = screen.getByRole("button", { name: "ray, offline" });
    expect(ray.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("offline");
    expect(visibleText(ray)).toBe("ray");
  });

  it("keeps a link's reason, a link made elsewhere and Unlink as glyphs with names, not inline words", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
        runtimeLinks: [
          agentLink("a_ada"),
          agentLink("a_gone", { metadata: { label: "gone" } }),
          agentLink("a_ext", { provider_id: null, integration_id: null, metadata: { label: "ext" } }),
        ],
        runtimeLinkActions: fakeActions(),
      }),
    );
    const unlink = screen.getByRole("button", { name: "Unlink ada" });
    expect(visibleText(unlink)).toBe("");
    expect(unlink.querySelector("svg")).toBeTruthy();
    const gone = screen.getByText("gone").closest(".nx-project-link-main")!;
    expect(gone.getAttribute("title")).toBe("Not on this Gateway");
    expect(visibleText(gone)).toBe("gone");
    const note = document.querySelector(".nx-project-link-note")!;
    expect(note.getAttribute("title")).toBe("Linked outside this panel");
    expect(visibleText(note)).toBe("");
  });

  it("lists a linked thread as a link glyph and its name, its reason on hover", () => {
    render(view({ runtimeLinks: [runtimeLink("nexus-thread", "Lens Team")] }));
    const row = screen.getByText("Lens Team").parentElement!;
    expect(row.querySelector("svg")).toBeTruthy();
    expect(row.getAttribute("title")).toBe(THREAD_LINK_UNAVAILABLE);
    expect(visibleText(row)).toBe("Lens Team");
  });

  it("says no agent or thread is linked in one quiet line each, and keeps why linking is off behind hover", () => {
    render(
      view({
        ui: fakeUi({ status: { configured: true, connected: false } as NexusStatus }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByText("No agents linked")).toBeTruthy();
    expect(screen.getByText("No threads linked")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Link agent" });
    const reason = document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(reason.textContent).toBe("Connect to a Nexus Gateway to link agents.");
    expect(reason.classList.contains("nx-project-sr")).toBe(true);
    expect(button.closest("[title]")?.getAttribute("title")).toBe("Connect to a Nexus Gateway to link agents.");
  });
});

describe("Nexus project integration: open", () => {
  const HOME = {
    extensionId: "lens.nexus",
    surfaceId: "nexus",
    params: { projectId: "project-7" },
  };

  // Changed (was the centre `nexus-conversation`): an agent link opens the
  // agent's chat as its own right-panel tab, bound to the exact identity.
  it("opens an agent link as a side chat bound to the captured current session and Gateway", () => {
    const harness = mutableUi({
      members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada_1" })],
    });
    const binding = createProjectNexusIntegrationBinding(harness.ui);
    harness.setMembers([member({ name: "ada-renamed", agentId: "a_ada", sessionId: "s_ada_2" })]);

    expect(
      binding.open({
        projectId: "project-7",
        selectedId: "link-a_ada",
        runtimeLinks: [agentLink("a_ada")],
      }),
    ).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-side-chat",
      params: {
        mode: "session",
        target: "ada-renamed",
        agentId: "a_ada",
        sessionId: "s_ada_2",
        gatewayUrl: GATEWAY,
        projectId: "project-7",
      },
      title: "ada-renamed",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "session", gatewayUrl: GATEWAY, agentId: "a_ada", sessionId: "s_ada_2" },
        bindingRef: {
          subject: { kind: "lens.plugins.nexus.agent", id: "a_ada", label: "ada-renamed" },
          title: "ada-renamed",
        },
      },
    });
  });

  it("opens a link made outside this panel the same way, by its exact agent", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })] }),
    );
    const external = agentLink("a_ada", { provider_id: null, integration_id: null });
    const own = agentLink("a_ada");
    const open = (link: typeof own) =>
      binding.open({ projectId: "project-7", selectedId: link.id, runtimeLinks: [link] });
    expect(open(external)).toEqual(open(own));
    expect(open(external)).toMatchObject({ surfaceId: "nexus-side-chat" });
  });

  it.each<[string, Parameters<ReturnType<typeof createProjectNexusIntegrationBinding>["open"]>[0], Partial<NexusSnapshot>?]>([
    ["no selection", { projectId: "project-7", selectedId: null, runtimeLinks: [agentLink("a_ada")] }],
    ["an unknown link id", { projectId: "project-7", selectedId: "link-missing", runtimeLinks: [agentLink("a_ada")] }],
    ["no runtime links in the input", { projectId: "project-7", selectedId: "link-a_ada" }],
    [
      "a link of another project",
      { projectId: "project-7", selectedId: "link-a_ada", runtimeLinks: [agentLink("a_ada", { project_id: "project-8" })] },
    ],
    [
      "a source mismatch",
      { projectId: "project-7", selectedId: "link-a_ada", runtimeLinks: [agentLink("a_ada", { source: OTHER_GATEWAY })] },
    ],
    ["a null source", { projectId: "project-7", selectedId: "link-a_ada", runtimeLinks: [agentLink("a_ada", { source: null })] }],
    [
      "a missing member",
      { projectId: "project-7", selectedId: "link-a_ada", runtimeLinks: [agentLink("a_ada")] },
      { members: [member({ name: "ada", agentId: "a_other", sessionId: "s_other" })] },
    ],
    [
      "an ambiguous member",
      { projectId: "project-7", selectedId: "link-a_ada", runtimeLinks: [agentLink("a_ada")] },
      {
        members: [
          member({ name: "ada", agentId: "a_ada", sessionId: "s1" }),
          member({ name: "ada", agentId: "a_ada", sessionId: "s2" }),
        ],
      },
    ],
    [
      "a disconnected Gateway",
      { projectId: "project-7", selectedId: "link-a_ada", runtimeLinks: [agentLink("a_ada")] },
      { status: { configured: true, connected: false, gatewayUrl: GATEWAY } },
    ],
    [
      "a link kind this integration does not own",
      { projectId: "project-7", selectedId: "link-a_ada", runtimeLinks: [agentLink("a_ada", { kind: "session" })] },
    ],
  ])("opens no conversation for %s", (_label, input, overrides) => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [member({ name: "ada", agentId: "a_ada", sessionId: "s_ada" })],
        ...overrides,
      }),
    );
    expect(binding.open(input)).toEqual(HOME);
  });

  // Changed (was "opens a source-matching thread link by its exact name"):
  // a stored thread link opens no thread conversation, only the Nexus home.
  it("opens no thread conversation for a stored thread link, matching or legacy", () => {
    const binding = createProjectNexusIntegrationBinding(fakeUi());
    expect(
      binding.open({
        projectId: "project-7",
        selectedId: "link-thread-one",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one")],
      }),
    ).toEqual(HOME);
    expect(
      binding.open({
        projectId: "project-7",
        selectedId: "link-thread-one",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one", { source: null })],
      }),
    ).toEqual(HOME);
  });

  it("keeps session provenance", () => {
    const binding = createProjectNexusIntegrationBinding(fakeUi());
    expect([...binding.sessionProvenance!(["s1", "s2"])]).toEqual(["s1"]);
  });
});

describe("Nexus project integration: fleet source", () => {
  it("projects linked agents over the existing store: presence, positive offline, unavailable and unresolved", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [
          member({ name: "ada-renamed", agentId: "a_ada", sessionId: "s1", presence: "busy", currentWork: "reviewing" }),
          member({ name: "bo", agentId: "a_bo", sessionId: "s2", presence: "offline" }),
          member({ name: "cy", agentId: "a_cy", sessionId: "s3", presence: "stale" }),
          member({ name: "ada", agentId: "a_imposter", sessionId: "s4" }),
        ],
      }),
    );
    expect(
      binding.fleet!.getSnapshot([
        agentLink("a_ada", { metadata: { label: "ada" } }),
        agentLink("a_bo"),
        agentLink("a_cy"),
        agentLink("a_gone", { metadata: { label: "gone" } }),
        agentLink("a_elsewhere", { source: OTHER_GATEWAY, metadata: { label: "elsewhere" } }),
        agentLink("a_legacy", { source: null, metadata: { label: "legacy" } }),
        runtimeLink("nexus-thread", "thread-one"),
      ]),
    ).toEqual([
      // Amendment 1: the mark carries harness + state; the detail is its fallback.
      { linkId: "link-a_ada", label: "ada-renamed", state: "online", detail: "codex", detailMark: { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } },
      { linkId: "link-a_bo", label: "bo", state: "offline", detail: "codex", detailMark: { id: "codex", label: "Codex, offline", tooltip: "Offline", emphasis: "muted" } },
      { linkId: "link-a_cy", label: "cy", state: "unavailable", detail: "codex", detailMark: { id: "codex", label: "Codex, status unknown", tooltip: "Status unknown", emphasis: "muted" } },
      { linkId: "link-a_gone", label: "gone", state: "unavailable" },
      { linkId: "link-a_elsewhere", label: "elsewhere", state: "unavailable" },
      { linkId: "link-a_legacy", label: "legacy", state: "unresolved" },
    ]);
  });

  it("words the detail like the members list harness chip, and gives none without a harness", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [
          member({ name: "cl", agentId: "a_cl", sessionId: "s1", agent: "claude" }),
          member({ name: "odd", agentId: "a_odd", sessionId: "s2", agent: "something-new" }),
          member({ name: "none", agentId: "a_none", sessionId: "s3", agent: "" }),
        ],
      }),
    );
    expect(
      binding.fleet!.getSnapshot([agentLink("a_cl"), agentLink("a_odd"), agentLink("a_none")]),
    ).toEqual([
      { linkId: "link-a_cl", label: "cl", state: "online", detail: "claude", detailMark: { id: "claude-code", label: "Claude, online", tooltip: "Online", emphasis: "normal" } },
      // No mark for an unmapped harness: the plain text stays.
      { linkId: "link-a_odd", label: "odd", state: "online", detail: "other" },
      { linkId: "link-a_none", label: "none", state: "online" },
    ]);
  });

  it("maps only claude, codex and opencode to marks; other harnesses keep their text", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [
          member({ name: "oc", agentId: "a_oc", sessionId: "s1", agent: "opencode" }),
          member({ name: "he", agentId: "a_he", sessionId: "s2", agent: "hermes" }),
          member({ name: "pi", agentId: "a_pi", sessionId: "s3", agent: "pi" }),
        ],
      }),
    );
    expect(
      binding.fleet!.getSnapshot([agentLink("a_oc"), agentLink("a_he"), agentLink("a_pi")]),
    ).toEqual([
      { linkId: "link-a_oc", label: "oc", state: "online", detail: "opencode", detailMark: { id: "opencode", label: "OpenCode, online", tooltip: "Online", emphasis: "normal" } },
      { linkId: "link-a_he", label: "he", state: "online", detail: "hermes" },
      { linkId: "link-a_pi", label: "pi", state: "online", detail: "pi" },
    ]);
  });

  it("gives no mark from a roster that was not read from the link's source", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [member({ name: "ada", agentId: "a_ada", sessionId: "s1" })],
        errors: { members: "roster unavailable" },
      }),
    );
    const [row] = binding.fleet!.getSnapshot([agentLink("a_ada")])!;
    expect(row).not.toHaveProperty("detailMark");
    expect(row?.detail).toBe("codex");
  });

  it("is unavailable, never offline, while no Gateway is connected", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        status: { configured: true, connected: false, gatewayUrl: GATEWAY },
        members: [member({ name: "ada", agentId: "a_ada", sessionId: "s1", presence: "offline" })],
      }),
    );
    expect(binding.fleet!.getSnapshot([agentLink("a_ada", { metadata: { label: "ada" } })])).toEqual([
      { linkId: "link-a_ada", label: "ada", state: "unavailable" },
    ]);
  });

  it("reuses the store's own subscription and refresh, with no poller of its own", async () => {
    const refresh = vi.fn(async () => undefined);
    const subscribe = vi.fn(() => () => undefined);
    const ui = fakeUi({ members: [member({ name: "ada", agentId: "a_ada", sessionId: "s1" })] });
    const binding = createProjectNexusIntegrationBinding({
      ...ui,
      store: { ...ui.store, refresh, subscribe },
    });
    const listener = () => undefined;
    binding.fleet!.subscribe(listener);
    expect(subscribe).toHaveBeenCalledWith(listener);
    await expect(binding.fleet!.refresh([agentLink("a_ada")])).resolves.toEqual([
      { linkId: "link-a_ada", label: "ada", state: "online", detail: "codex", detailMark: { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } },
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("Nexus project integration: manifest entry", () => {
  it("declares the panel labels, the writable link kinds and the Fleet kinds", () => {
    expect(nexusManifest.contributes.projectIntegrations).toEqual([
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Agents and threads",
        goToLabel: "Open",
        runtimeLinks: { write: ["nexus-agent", "nexus-thread"] },
        fleet: { kinds: ["nexus-agent"], label: "Nexus agent" },
      },
    ]);
  });
});

// --- fakes --------------------------------------------------------------------

function member(overrides: Partial<NexusMember> & { name: string; sessionId: string }): NexusMember {
  return {
    agent: "codex",
    role: null,
    presence: "online",
    currentWork: null,
    ...overrides,
  };
}

function snapshotWith(overrides: Partial<NexusSnapshot> = {}): NexusSnapshot {
  return {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY } as NexusStatus,
    threads: [
      { name: "thread-one", members: ["agent"], lastAt: 9 },
      { name: "unlinked-thread", members: [], lastAt: 10 },
    ],
    members: [member({ name: "agent", sessionId: "s1" })],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    ...overrides,
  };
}

function fakeUi(overrides: Partial<NexusSnapshot> = {}): ProjectNexusUi & {
  conversationRows: ReturnType<typeof vi.fn>;
} {
  const snapshot = snapshotWith(overrides);
  return {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
      refresh: async () => undefined,
    },
    conversationRows: vi.fn(async () => [message("m1", "message body")]),
  };
}

function mutableUi(overrides: Partial<NexusSnapshot> = {}) {
  const base = fakeUi(overrides);
  let snapshot = base.store.getSnapshot();
  const listeners = new Set<() => void>();
  const ui = {
    ...base,
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      refresh: async () => undefined,
    },
  };
  const commit = (next: NexusSnapshot) => {
    snapshot = next;
    listeners.forEach((listener) => listener());
  };
  return {
    ui,
    setMembers(members: NexusMember[]) {
      commit({ ...snapshot, members });
    },
    bumpConversation(key: string) {
      commit({
        ...snapshot,
        conversationRevisions: {
          ...snapshot.conversationRevisions,
          [key]: (snapshot.conversationRevisions[key] ?? 0) + 1,
        },
      });
    },
  };
}

function fakeActions(results: { add?: RuntimeLinkResult; remove?: RuntimeLinkResult } = {}) {
  const committed = (id: string): RuntimeLinkResult => ({
    status: "committed",
    receipt: {
      id,
      kind: "nexus-agent",
      source: GATEWAY,
      targetId: "a_ada",
      role: "related",
      createdAt: 1,
      updatedAt: 1,
    },
  });
  return {
    add: vi.fn(async () => results.add ?? committed("link-new")),
    remove: vi.fn(async () => results.remove ?? committed("link-a_ada")),
  } satisfies ProjectRuntimeLinkActions;
}

function refusal(
  code: "owner_conflict" | "invalid" | "unavailable" | "unknown" | "not_found" | "kind_not_declared",
): RuntimeLinkResult {
  return { status: "refused", code, message: `host says ${code}` };
}

function view(
  props: Partial<Parameters<typeof ProjectNexusIntegrationView>[0]> = {},
) {
  return (
    <ProjectNexusIntegrationView
      ui={props.ui ?? fakeUi()}
      mode={props.mode ?? "summary"}
      projectId={props.projectId ?? "project-7"}
      runtimeLinks={props.runtimeLinks ?? []}
      selectedId={props.selectedId ?? null}
      onSelect={props.onSelect ?? (() => undefined)}
      {...(props.runtimeLinkActions ? { runtimeLinkActions: props.runtimeLinkActions } : {})}
    />
  );
}

function linkAgent(agentId: string) {
  fireEvent.change(screen.getByRole("combobox", { name: "Agent to link" }), {
    target: { value: agentId },
  });
  fireEvent.click(screen.getByRole("button", { name: "Link agent" }));
}

function runtimeLink(
  kind: string,
  target_id: string,
  overrides: Partial<ProjectIntegrationRuntimeLink> = {},
): ProjectIntegrationRuntimeLink {
  return {
    id: `link-${target_id}`,
    project_id: "project-7",
    kind,
    source: GATEWAY,
    target_id,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    provider_id: "lens.nexus",
    integration_id: "nexus",
    ...overrides,
  };
}

function agentLink(agentId: string, overrides: Partial<ProjectIntegrationRuntimeLink> = {}) {
  return runtimeLink("nexus-agent", agentId, overrides);
}

function message(key: string, body: string) {
  return {
    key,
    author: "agent",
    authorKind: "codex",
    sessionId: "s1",
    mine: false,
    when: 1,
    summary: null,
    body,
    presence: "online",
    currentWork: null,
    model: "gpt",
    replies: [],
  };
}
