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
  type ProjectNexusUi,
} from "./ProjectNexusIntegration";
import nexusManifest from "../lens-plugin.json";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:7777";
const OTHER_GATEWAY = "http://localhost:7777";

describe("Nexus project integration: threads", () => {
  // Changed (was "lists stored thread links as refused"): thread routes are
  // now source-fenced, so a thread link resolves by its EXACT name on its OWN
  // Gateway; anything else is unavailable, and a legacy row is unresolved.
  it("resolves a thread link by its exact name on its own Gateway, never by a near name or another source", () => {
    const threads: NexusThread[] = [
      { name: "older", members: [], lastAt: 2 },
      { name: "newer", members: ["a", "b"], lastAt: 8 },
      { name: "legacy", members: [], lastAt: 12 },
    ];
    const listed = projectNexusLinks(
      [
        runtimeLink("nexus-thread", "older"),
        runtimeLink("nexus-thread", "newer"),
        runtimeLink("session", "other"),
        runtimeLink("nexus-thread", "Older", { id: "link-case" }),
        runtimeLink("nexus-thread", "renamed-away"),
        runtimeLink("nexus-thread", "newer", { id: "link-elsewhere", source: OTHER_GATEWAY }),
        runtimeLink("nexus-thread", "legacy", { source: null }),
      ],
      snapshotWith({ threads }),
      "project-7",
    );
    expect(
      listed.threads.map(({ link, resolution }) => [
        link.id,
        resolution.state,
        resolution.state === "unavailable" ? resolution.reason : null,
      ]),
    ).toEqual([
      ["link-older", "resolved", null],
      ["link-newer", "resolved", null],
      ["link-case", "unavailable", "Not on this Gateway"],
      ["link-renamed-away", "unavailable", "Not on this Gateway"],
      ["link-elsewhere", "unavailable", "Linked on another Gateway"],
      ["link-legacy", "unresolved", null],
    ]);
  });

  it("is unavailable while no Gateway is connected", () => {
    const listed = projectNexusLinks(
      [runtimeLink("nexus-thread", "thread-one")],
      snapshotWith({ status: { configured: true, connected: false, gatewayUrl: GATEWAY } }),
      "project-7",
    );
    expect(listed.threads[0]!.resolution).toEqual({ state: "unavailable", reason: "Nexus is not connected" });
  });

  it("places Agents before Threads in the responsive column layout", () => {
    render(view());
    const sections = screen.getByRole("region", { name: "Linked threads" }).closest(".nx-project-columns");
    expect(sections?.closest(".nx-project")).toBeTruthy();
    expect(Array.from(sections!.children, (section) => section.getAttribute("aria-label"))).toEqual([
      "Linked agents",
      "Linked threads",
    ]);
  });

  it("omits real threads without an authoritative nexus-thread runtime link", () => {
    render(view({ runtimeLinks: [runtimeLink("nexus-thread", "thread-one")] }));

    expect(screen.getByRole("button", { name: /thread-one/ })).toBeTruthy();
    expect(screen.queryByText(/unlinked-thread/)).toBeNull();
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

  // Changed (was "lists a source-matching linked thread as refused"): the row
  // is a button that selects the link by its id (the host then opens it in
  // the right panel); the panel itself never reads thread history.
  it.each(["summary", "expanded"] as const)(
    "lists a source-matching linked thread as a button that selects it by link id, with no history read in %s mode",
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
          runtimeLinkActions: fakeActions(),
        }),
      );
      await act(async () => {});
      const row = screen.getByRole("button", { name: "#thread-one, 1 member" });
      expect(row.getAttribute("aria-pressed")).toBe("true");
      expect(row.textContent).toContain("#thread-one");
      expect(row.title).toContain("#thread-one");
      const count = within(row).getByText("1");
      expect(count.querySelector("svg")).toBeTruthy();
      const unlink = screen.getByRole("button", { name: "Unlink #thread-one" });
      expect(row.contains(unlink)).toBe(false);
      expect(unlink.querySelector("svg")).toBeTruthy();
      expect(unlink.textContent).toBe("");
      fireEvent.click(row);
      expect(onSelect).toHaveBeenCalledWith("link-thread-one");
      expect(ui.conversationRows).not.toHaveBeenCalled();
      expect(screen.queryByText("message body")).toBeNull();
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

  // Kept: a store revision for the thread never triggers a history read here.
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

  it("shows a legacy thread link as unresolved, with no button and no Unlink", async () => {
    const ui = fakeUi();
    const onSelect = vi.fn();
    render(
      view({
        ui,
        mode: "expanded",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one", { source: null })],
        selectedId: "link-thread-one",
        runtimeLinkActions: fakeActions(),
        onSelect,
      }),
    );
    expect(screen.getByText("Unresolved source — relink required")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /thread-one/ })).toBeNull();
    const row = screen.getByTitle(/Unresolved source — relink required/);
    expect(within(row).getByText("#thread-one")).toBeTruthy();
    fireEvent.click(row);
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => {});
    expect(ui.conversationRows).not.toHaveBeenCalled();
  });

  it("shows a thread linked on another Gateway by its stored name, unavailable, with Unlink but no button", () => {
    render(
      view({
        runtimeLinks: [
          runtimeLink("nexus-thread", "far-thread", { source: OTHER_GATEWAY, metadata: { label: "far-thread" } }),
        ],
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByText("#far-thread")).toBeTruthy();
    expect(screen.getByText("Linked on another Gateway")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^#far-thread/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Unlink #far-thread" })).toBeTruthy();
  });
});

describe("Nexus project integration: linking threads", () => {
  it("offers the connected Gateway's threads by name, sorted, without the ones already linked here", () => {
    render(
      view({
        ui: fakeUi({
          threads: [
            { name: "zeta", members: [], lastAt: 1 },
            { name: "alpha", members: [], lastAt: 2 },
            { name: "linked", members: [], lastAt: 3 },
          ],
        }),
        runtimeLinks: [
          runtimeLink("nexus-thread", "linked"),
          // Linked on ANOTHER Gateway: still offered here.
          runtimeLink("nexus-thread", "zeta", { id: "link-zeta-b", source: OTHER_GATEWAY }),
        ],
        runtimeLinkActions: fakeActions(),
      }),
    );
    const picker = screen.getByRole("combobox", { name: "Thread to link" });
    expect(
      within(picker)
        .getAllByRole("option")
        .map((option) => [(option as HTMLOptionElement).value, option.textContent]),
    ).toEqual([
      ["", "Choose a thread"],
      ["alpha", "#alpha"],
      ["zeta", "#zeta"],
    ]);
  });

  it("links the chosen thread by its exact name and the exact Gateway URL, with the name as its label", async () => {
    const actions = fakeActions();
    render(view({ runtimeLinkActions: actions }));
    linkThread("unlinked-thread");
    await waitFor(() => expect(actions.add).toHaveBeenCalledTimes(1));
    expect(actions.add).toHaveBeenCalledWith({
      kind: "nexus-thread",
      source: GATEWAY,
      targetId: "unlinked-thread",
      metadata: { label: "unlinked-thread" },
    });
    expect(await screen.findByText("Linked #unlinked-thread.")).toBeTruthy();
  });

  it("re-reads the store at the click: a thread gone since is not linked", async () => {
    const harness = mutableUi();
    const actions = fakeActions();
    render(view({ ui: harness.ui, runtimeLinkActions: actions }));
    fireEvent.change(screen.getByRole("combobox", { name: "Thread to link" }), {
      target: { value: "unlinked-thread" },
    });
    harness.setThreadsQuietly([{ name: "thread-one", members: [], lastAt: 1 }]);
    fireEvent.click(screen.getByRole("button", { name: "Link thread" }));
    expect(await screen.findByText("That thread is no longer on this Gateway; nothing was saved.")).toBeTruthy();
    expect(actions.add).not.toHaveBeenCalled();
  });

  it("shows a filter only for a long list, and filters by name", () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      name: index % 2 === 0 ? `ops-${index}` : `release-${index}`,
      members: [],
      lastAt: index,
    }));
    const { rerender } = render(view({ ui: fakeUi({ threads: many.slice(0, 3) }), runtimeLinkActions: fakeActions() }));
    expect(screen.queryByRole("searchbox", { name: "Filter threads" })).toBeNull();

    rerender(view({ ui: fakeUi({ threads: many }), runtimeLinkActions: fakeActions() }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter threads" }), { target: { value: "REL" } });
    const offered = within(screen.getByRole("combobox", { name: "Thread to link" }))
      .getAllByRole("option")
      .slice(1)
      .map((option) => (option as HTMLOptionElement).value);
    expect(offered).toEqual(["release-1", "release-11", "release-3", "release-5", "release-7", "release-9"]);
  });

  it("refuses a decorated source before calling add, with no second copy of the reason", async () => {
    const actions = fakeActions();
    render(
      view({
        ui: fakeUi({ status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:7777?token=1" } }),
        runtimeLinkActions: actions,
      }),
    );
    // The agent control above already says why; the thread control does not repeat it.
    expect(screen.getAllByText(/can't be saved as a link source/)).toHaveLength(1);
    const button = screen.getByRole("button", { name: "Link thread" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await act(async () => {});
    expect(actions.add).not.toHaveBeenCalled();
  });

  it("says so when every thread on this Gateway is already linked", () => {
    render(
      view({
        ui: fakeUi({ threads: [{ name: "thread-one", members: [], lastAt: 1 }] }),
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one")],
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByText("No other threads on this Gateway.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Link thread" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each<[RuntimeLinkResult, string]>([
    [refusal("owner_conflict"), "This thread is already linked to this project from somewhere else; nothing was changed."],
    [refusal("kind_not_declared"), "This panel is not allowed to link threads; nothing was saved."],
    [refusal("unknown"), "Outcome unknown, not retried."],
  ])("words the %s refusal for threads and never retries", async (result, text) => {
    const actions = fakeActions({ add: result });
    render(view({ runtimeLinkActions: actions }));
    linkThread("unlinked-thread");
    expect(await screen.findByText(text)).toBeTruthy();
    await act(async () => {});
    expect(actions.add).toHaveBeenCalledTimes(1);
  });

  it("unlinks a thread by its link id", async () => {
    const actions = fakeActions();
    render(view({ runtimeLinks: [runtimeLink("nexus-thread", "thread-one")], runtimeLinkActions: actions }));
    fireEvent.click(screen.getByRole("button", { name: "Unlink #thread-one" }));
    await waitFor(() => expect(actions.remove).toHaveBeenCalledWith({ id: "link-thread-one" }));
    expect(actions.remove).toHaveBeenCalledTimes(1);
  });

  it("has no thread control when the host gives no writer", () => {
    render(view());
    expect(screen.queryByRole("combobox", { name: "Thread to link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Link thread" })).toBeNull();
  });
});

describe("Nexus project integration: linking agents", () => {
  it("lists only agents with a Gateway identity on the connected Gateway, once each", () => {
    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha_1" }),
            member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha_2", presence: "offline" }),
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
      ["a_alpha", "alpha"],
      ["a_bo", "bo"],
    ]);
  });

  it("tells two agents with the same name apart in the picker", () => {
    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "alpha", agentId: "a_alpha_one", sessionId: "s1" }),
            member({ name: "alpha", agentId: "a_alpha_two", sessionId: "s2" }),
          ],
        }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    const labels = within(screen.getByRole("combobox", { name: "Agent to link" }))
      .getAllByRole("option")
      .slice(1)
      .map((option) => option.textContent);
    expect(labels).toEqual(["alpha (a_alpha_one)", "alpha (a_alpha_two)"]);
  });

  it("links the chosen agent by its Gateway identity and the exact Gateway URL", async () => {
    const actions = fakeActions();
    render(
      view({
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
        runtimeLinkActions: actions,
      }),
    );
    linkAgent("a_alpha");
    await waitFor(() => expect(actions.add).toHaveBeenCalledTimes(1));
    expect(actions.add).toHaveBeenCalledWith({
      kind: "nexus-agent",
      source: GATEWAY,
      targetId: "a_alpha",
      metadata: { label: "alpha" },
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
          members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })],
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
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
        runtimeLinkActions: actions,
      }),
    );
    linkAgent("a_alpha");
    expect(await screen.findByText(text)).toBeTruthy();
    await act(async () => {});
    expect(actions.add).toHaveBeenCalledTimes(1);
  });

  it("has no link control when the host gives no writer", () => {
    render(view({ ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s1" })] }) }));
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
          members: [member({ name: "alpha-renamed", agentId: "a_alpha", sessionId: "s_alpha", presence: "busy" })],
        }),
        runtimeLinks: [agentLink("a_alpha", { metadata: { label: "alpha" } })],
      }),
    );
    const row = screen.getByRole("button", { name: /ada-renamed/ });
    expect(row.textContent).toContain("busy");
    expect(screen.queryByText("alpha")).toBeNull();
  });

  it("never matches a different agent with the same name", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_other", sessionId: "s_other" })] }),
        runtimeLinks: [agentLink("a_alpha", { metadata: { label: "alpha" } })],
      }),
    );
    expect(screen.queryByRole("button", { name: /ada/ })).toBeNull();
    expect(screen.getByText("Not on this Gateway")).toBeTruthy();
  });

  it("shows the same agent id linked on another Gateway as unavailable", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
        runtimeLinks: [agentLink("a_alpha", { source: OTHER_GATEWAY, metadata: { label: "alpha" } })],
      }),
    );
    expect(screen.queryByRole("button", { name: /ada/ })).toBeNull();
    expect(screen.getByText("Linked on another Gateway")).toBeTruthy();
  });

  it("shows a null-source agent link as unresolved with no remove and no open", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
        runtimeLinks: [agentLink("a_alpha", { source: null, metadata: { label: "alpha" } })],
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
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
        runtimeLinks: [agentLink("a_alpha", { provider_id: null, integration_id: null })],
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
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
        runtimeLinks: [agentLink("a_alpha")],
        runtimeLinkActions: actions,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Unlink alpha" }));
    expect(
      await screen.findByText("This link was not created here and can't be removed from this panel."),
    ).toBeTruthy();
    expect(actions.remove).toHaveBeenCalledTimes(1);
    expect(actions.remove).toHaveBeenCalledWith({ id: "link-a_alpha" });
    expect(screen.getByRole("button", { name: /^ada/ })).toBeTruthy();
  });

  it("selects an agent by its link id", () => {
    const onSelect = vi.fn();
    render(
      view({
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
        runtimeLinks: [agentLink("a_alpha")],
        onSelect,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /ada/ }));
    expect(onSelect).toHaveBeenCalledWith("link-a_alpha");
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
            member({ name: "prism", agentId: "a_prism", sessionId: "s_prism", presence: "online" }),
            member({ name: "ray", agentId: "a_ray", sessionId: "s_ray", presence: "offline" }),
          ],
        }),
        runtimeLinks: [agentLink("a_prism"), agentLink("a_ray")],
      }),
    );
    const projectAgentButton = screen.getByRole("button", { name: "prism, online" });
    expect(projectAgentButton.querySelector("svg.nx-identicon")).toBeTruthy();
    expect(projectAgentButton.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("online");
    expect(projectAgentButton.getAttribute("title")).toBe("online");
    expect(visibleText(projectAgentButton)).toBe("prism");
    const ray = screen.getByRole("button", { name: "ray, offline" });
    expect(ray.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("offline");
    expect(visibleText(ray)).toBe("ray");
  });

  it("keeps a link's reason, a link made elsewhere and Unlink as glyphs with names, not inline words", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
        runtimeLinks: [
          agentLink("a_alpha"),
          agentLink("a_gone", { metadata: { label: "gone" } }),
          agentLink("a_ext", { provider_id: null, integration_id: null, metadata: { label: "ext" } }),
        ],
        runtimeLinkActions: fakeActions(),
      }),
    );
    const unlink = screen.getByRole("button", { name: "Unlink alpha" });
    expect(visibleText(unlink)).toBe("");
    expect(unlink.querySelector("svg")).toBeTruthy();
    const gone = screen.getByText("gone").closest(".nx-project-link-main")!;
    expect(gone.getAttribute("title")).toBe("Not on this Gateway");
    expect(visibleText(gone)).toBe("gone");
    const note = document.querySelector(".nx-project-link-note")!;
    expect(note.getAttribute("title")).toBe("Linked outside this panel");
    expect(visibleText(note)).toBe("");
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
      members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha_1" })],
    });
    const binding = createProjectNexusIntegrationBinding(harness.ui);
    harness.setMembers([member({ name: "alpha-renamed", agentId: "a_alpha", sessionId: "s_alpha_2" })]);

    expect(
      binding.open({
        projectId: "project-7",
        selectedId: "link-a_alpha",
        runtimeLinks: [agentLink("a_alpha")],
      }),
    ).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-side-chat",
      params: {
        mode: "session",
        target: "alpha-renamed",
        agentId: "a_alpha",
        sessionId: "s_alpha_2",
        gatewayUrl: GATEWAY,
        projectId: "project-7",
      },
      title: "alpha-renamed",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "session", gatewayUrl: GATEWAY, agentId: "a_alpha", sessionId: "s_alpha_2" },
        bindingRef: {
          subject: { kind: "lens.plugins.nexus.agent", id: "a_alpha", label: "alpha-renamed" },
          title: "alpha-renamed",
        },
      },
    });
  });

  it("opens a link made outside this panel the same way, by its exact agent", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })] }),
    );
    const external = agentLink("a_alpha", { provider_id: null, integration_id: null });
    const own = agentLink("a_alpha");
    const open = (link: typeof own) =>
      binding.open({ projectId: "project-7", selectedId: link.id, runtimeLinks: [link] });
    expect(open(external)).toEqual(open(own));
    expect(open(external)).toMatchObject({ surfaceId: "nexus-side-chat" });
  });

  it.each<[string, Parameters<ReturnType<typeof createProjectNexusIntegrationBinding>["open"]>[0], Partial<NexusSnapshot>?]>([
    ["no selection", { projectId: "project-7", selectedId: null, runtimeLinks: [agentLink("a_alpha")] }],
    ["an unknown link id", { projectId: "project-7", selectedId: "link-missing", runtimeLinks: [agentLink("a_alpha")] }],
    ["no runtime links in the input", { projectId: "project-7", selectedId: "link-a_alpha" }],
    [
      "a link of another project",
      { projectId: "project-7", selectedId: "link-a_alpha", runtimeLinks: [agentLink("a_alpha", { project_id: "project-8" })] },
    ],
    [
      "a source mismatch",
      { projectId: "project-7", selectedId: "link-a_alpha", runtimeLinks: [agentLink("a_alpha", { source: OTHER_GATEWAY })] },
    ],
    ["a null source", { projectId: "project-7", selectedId: "link-a_alpha", runtimeLinks: [agentLink("a_alpha", { source: null })] }],
    [
      "a missing member",
      { projectId: "project-7", selectedId: "link-a_alpha", runtimeLinks: [agentLink("a_alpha")] },
      { members: [member({ name: "alpha", agentId: "a_other", sessionId: "s_other" })] },
    ],
    [
      "an ambiguous member",
      { projectId: "project-7", selectedId: "link-a_alpha", runtimeLinks: [agentLink("a_alpha")] },
      {
        members: [
          member({ name: "alpha", agentId: "a_alpha", sessionId: "s1" }),
          member({ name: "alpha", agentId: "a_alpha", sessionId: "s2" }),
        ],
      },
    ],
    [
      "a disconnected Gateway",
      { projectId: "project-7", selectedId: "link-a_alpha", runtimeLinks: [agentLink("a_alpha")] },
      { status: { configured: true, connected: false, gatewayUrl: GATEWAY } },
    ],
    [
      "a link kind this integration does not own",
      { projectId: "project-7", selectedId: "link-a_alpha", runtimeLinks: [agentLink("a_alpha", { kind: "session" })] },
    ],
  ])("opens no conversation for %s", (_label, input, overrides) => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" })],
        ...overrides,
      }),
    );
    expect(binding.open(input)).toEqual(HOME);
  });

  // Changed (was "opens no thread conversation for a stored thread link"):
  // a source-matching thread link opens that thread as its own right-panel
  // tab, bound to its Gateway and exact name; a legacy link still opens home.
  it("opens a thread link as a side chat bound to its Gateway and exact name", () => {
    const binding = createProjectNexusIntegrationBinding(fakeUi());
    expect(
      binding.open({
        projectId: "project-7",
        selectedId: "link-thread-one",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one")],
      }),
    ).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-side-chat",
      params: { mode: "thread", target: "thread-one", gatewayUrl: GATEWAY, projectId: "project-7" },
      title: "# thread-one",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", gatewayUrl: GATEWAY, target: "thread-one" },
        bindingRef: {
          subject: { kind: "lens.plugins.nexus.thread", id: "thread-one", label: "#thread-one" },
          title: "# thread-one",
        },
      },
    });
  });

  it.each<[string, ProjectIntegrationRuntimeLink, Partial<NexusSnapshot>?]>([
    ["a legacy thread link", runtimeLink("nexus-thread", "thread-one", { source: null })],
    ["a thread linked on another Gateway", runtimeLink("nexus-thread", "thread-one", { source: OTHER_GATEWAY })],
    ["a thread no longer on this Gateway", runtimeLink("nexus-thread", "renamed-away", { id: "link-thread-one" })],
    [
      "a disconnected Gateway",
      runtimeLink("nexus-thread", "thread-one"),
      { status: { configured: true, connected: false, gatewayUrl: GATEWAY } },
    ],
  ])("opens no thread conversation for %s", (_label, link, overrides) => {
    const binding = createProjectNexusIntegrationBinding(fakeUi(overrides));
    expect(
      binding.open({ projectId: "project-7", selectedId: "link-thread-one", runtimeLinks: [link] }),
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
          member({ name: "alpha-renamed", agentId: "a_alpha", sessionId: "s1", presence: "busy", currentWork: "reviewing" }),
          member({ name: "bo", agentId: "a_bo", sessionId: "s2", presence: "offline" }),
          member({ name: "cy", agentId: "a_cy", sessionId: "s3", presence: "stale" }),
          member({ name: "alpha", agentId: "a_imposter", sessionId: "s4" }),
        ],
      }),
    );
    expect(
      binding.fleet!.getSnapshot([
        agentLink("a_alpha", { metadata: { label: "alpha" } }),
        agentLink("a_bo"),
        agentLink("a_cy"),
        agentLink("a_gone", { metadata: { label: "gone" } }),
        agentLink("a_elsewhere", { source: OTHER_GATEWAY, metadata: { label: "elsewhere" } }),
        agentLink("a_legacy", { source: null, metadata: { label: "legacy" } }),
        runtimeLink("nexus-thread", "thread-one"),
      ]),
    ).toEqual([
      // Amendment 1: the mark carries harness + state; the detail is its fallback.
      { linkId: "link-a_alpha", label: "alpha-renamed", state: "online", detail: "codex", detailMark: { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } },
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
        members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s1" })],
        errors: { members: "roster unavailable" },
      }),
    );
    const [row] = binding.fleet!.getSnapshot([agentLink("a_alpha")])!;
    expect(row).not.toHaveProperty("detailMark");
    expect(row?.detail).toBe("codex");
  });

  it("is unavailable, never offline, while no Gateway is connected", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        status: { configured: true, connected: false, gatewayUrl: GATEWAY },
        members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s1", presence: "offline" })],
      }),
    );
    expect(binding.fleet!.getSnapshot([agentLink("a_alpha", { metadata: { label: "alpha" } })])).toEqual([
      { linkId: "link-a_alpha", label: "alpha", state: "unavailable" },
    ]);
  });

  it("reuses the store's own subscription and refresh, with no poller of its own", async () => {
    const refresh = vi.fn(async () => undefined);
    const subscribe = vi.fn(() => () => undefined);
    const ui = fakeUi({ members: [member({ name: "alpha", agentId: "a_alpha", sessionId: "s1" })] });
    const binding = createProjectNexusIntegrationBinding({
      ...ui,
      store: { ...ui.store, refresh, subscribe },
    });
    const listener = () => undefined;
    binding.fleet!.subscribe(listener);
    expect(subscribe).toHaveBeenCalledWith(listener);
    await expect(binding.fleet!.refresh([agentLink("a_alpha")])).resolves.toEqual([
      { linkId: "link-a_alpha", label: "alpha", state: "online", detail: "codex", detailMark: { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } },
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("reports an exactly resolved agent's current-session working directory, on demand (C35)", async () => {
    const invoke = vi.fn(async (_command: string, args?: Record<string, unknown>) => {
      if (args?.agentId === "a_alpha") {
        return {
          runtimes: [
            { agentId: "a_alpha", runtimeId: "s0", active: false, presence: "offline", harness: "codex", cwd: "/old" },
            { agentId: "a_alpha", runtimeId: "s1", active: true, presence: "online", harness: "codex", cwd: "/work/lens-alpha" },
            { agentId: "a_other", runtimeId: "s9", presence: "online", harness: "codex", cwd: "/elsewhere" },
          ],
        };
      }
      if (args?.agentId === "a_bo") {
        return { runtimes: [{ agentId: "a_bo", runtimeId: "s2", presence: "online", harness: "codex", cwd: "relative/dir" }] };
      }
      throw new Error("not found");
    });
    const ui = fakeUi({
      members: [
        member({ name: "alpha", agentId: "a_alpha", sessionId: "s1" }),
        member({ name: "bo", agentId: "a_bo", sessionId: "s2" }),
        member({ name: "cy", agentId: "a_cy", sessionId: "s3" }),
      ],
    });
    const binding = createProjectNexusIntegrationBinding({ ...ui, ctx: { backend: { invoke: invoke as unknown as Invoke } } });
    await expect(
      binding.fleet!.workdirs!([
        agentLink("a_alpha"),
        agentLink("a_bo"),
        agentLink("a_cy"),
        agentLink("a_gone"),
        agentLink("a_elsewhere", { source: OTHER_GATEWAY }),
        runtimeLink("nexus-thread", "thread-one"),
      ]),
    ).resolves.toEqual([{ linkId: "link-a_alpha", path: "/work/lens-alpha" }]);
    // Only exactly resolved agents are read, through the existing command.
    expect(invoke.mock.calls).toEqual([
      ["agent_runtimes", { agentId: "a_alpha" }],
      ["agent_runtimes", { agentId: "a_bo" }],
      ["agent_runtimes", { agentId: "a_cy" }],
    ]);
  });

  it("reads no working directories without the backend door, and drops rows read across a Gateway change", async () => {
    const agentOption = member({ name: "alpha", agentId: "a_alpha", sessionId: "s1" });
    await expect(
      createProjectNexusIntegrationBinding(fakeUi({ members: [agentOption] })).fleet!.workdirs!([agentLink("a_alpha")]),
    ).resolves.toBeNull();

    let snapshot = snapshotWith({ members: [agentOption] });
    const invoke = vi.fn(async () => {
      snapshot = { ...snapshot, status: { ...snapshot.status!, gatewayUrl: OTHER_GATEWAY } };
      return { runtimes: [{ agentId: "a_alpha", runtimeId: "s1", active: true, presence: "online", harness: "codex", cwd: "/work" }] };
    });
    const binding = createProjectNexusIntegrationBinding({
      ...fakeUi(),
      store: { getSnapshot: () => snapshot, subscribe: () => () => undefined, refresh: async () => undefined },
      ctx: { backend: { invoke: invoke as unknown as Invoke } },
    });
    await expect(binding.fleet!.workdirs!([agentLink("a_alpha")])).resolves.toEqual([]);
  });
});

describe("Nexus project integration: manifest entry", () => {
  it("declares the panel labels and the write, Fleet and project manager kinds", () => {
    expect(nexusManifest.contributes.projectIntegrations).toEqual([
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Agents and threads",
        goToLabel: "Open",
        runtimeLinks: { write: ["nexus-agent", "nexus-thread"] },
        projectManagerKind: "nexus-agent",
        fleet: { kinds: ["nexus-agent"], label: "Nexus agent" },
      },
    ]);
  });
});

// --- fakes --------------------------------------------------------------------

type Invoke = NonNullable<ProjectNexusUi["ctx"]>["backend"]["invoke"];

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
    /** Changes the store without notifying, like a refresh still in flight. */
    setThreadsQuietly(threads: NexusThread[]) {
      snapshot = { ...snapshot, threads };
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
      targetId: "a_alpha",
      role: "related",
      createdAt: 1,
      updatedAt: 1,
    },
  });
  return {
    add: vi.fn(async () => results.add ?? committed("link-new")),
    remove: vi.fn(async () => results.remove ?? committed("link-a_alpha")),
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

function linkThread(name: string) {
  fireEvent.change(screen.getByRole("combobox", { name: "Thread to link" }), {
    target: { value: name },
  });
  fireEvent.click(screen.getByRole("button", { name: "Link thread" }));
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
