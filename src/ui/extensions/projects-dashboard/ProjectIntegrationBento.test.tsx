// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectIntegrationContribution,
  ProjectRuntimeLinkActions,
} from "@/ports";
import {
  ActionBoardProjectIntegrationView,
  createActionBoardProjectIntegration,
} from "../action-board/ActionBoardProjectIntegration";
import { EMPTY_DRAFT, type ActionItem } from "../action-board/actionBoardModel";
import { projectTabBoardScope, resetProjectTabBoardScopesForTest } from "../action-board/actionBoardStore";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { ProjectIntegrationBento } from "./ProjectIntegrationBento";

/** Where the Action Board keeps the Overview panel's view (its own extension storage). */
const PANEL_VIEW_KEY = "lens:extension:action-board:overview-panel:view:v1";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("ProjectIntegrationBento", () => {
  it("forwards the current project's runtime links to the integration", () => {
    const Render = vi.fn(() => null);
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: { ...integration, Render },
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[
          runtimeLink("nexus-thread", "thread-one"),
        ]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={() => undefined}
      />,
    );

    expect(Render).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeLinks: [
          runtimeLink("nexus-thread", "thread-one"),
        ],
      }),
      expect.anything(),
    );
  });

  it("separates inline expansion from explicit navigation", () => {
    const onToggle = vi.fn();
    const onNavigate = vi.fn();
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: integration,
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={onToggle}
        onNavigate={onNavigate}
      />,
    );

    const expand = screen.getByRole("button", { name: "Expand Action Board" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expand);
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();

    const goTo = screen.getByRole("button", { name: "Go to Action Board" });
    expect(goTo.title).toBe("Go to Action Board");
    expect(goTo.querySelector(".lens-project-integration-goto-label")?.textContent).toBe(goTo.title);
    fireEvent.click(goTo);
    expect(onNavigate).toHaveBeenCalledWith({
      extensionId: "lens.action-board",
      surfaceId: "action-board",
      params: { projectId: "project-7" },
    });
  });

  it("selects the project page's own tab instead of opening when the host hands it a go-to", () => {
    const onGoTo = vi.fn();
    const onNavigate = vi.fn();
    const open = vi.fn();
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: { ...integration, open },
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId="a1"
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={onNavigate}
        onGoTo={onGoTo}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(onGoTo).toHaveBeenCalledWith("a1");
    expect(open).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("collapses on Escape and renders reduced states without dead actions", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <ProjectIntegrationBento
        state={{ status: "activating", pluginId: "lens.nexus" }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={onToggle}
        onNavigate={() => undefined}
      />,
    );
    expect(screen.getByText("Activating lens.nexus…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();

    rerender(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: integration,
        }}
        expanded
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={onToggle}
        onNavigate={() => undefined}
      />,
    );
    fireEvent.keyDown(screen.getByTestId("project-integration-bento"), {
      key: "Escape",
    });
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("restores focus to the expand control when Escape collapses content", () => {
    const onToggle = vi.fn();
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: {
            ...integration,
            Render: () => <button type="button">Inside contribution</button>,
          },
        }}
        expanded
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={onToggle}
        onNavigate={() => undefined}
      />,
    );
    const inside = screen.getByRole("button", { name: "Inside contribution" });
    inside.focus();

    fireEvent.keyDown(inside, { key: "Escape" });

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Collapse Action Board" }),
    );
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("contains a contribution render failure inside its own bento", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ThrowingRender = () => {
      throw new Error("provider exploded");
    };
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: { ...integration, Render: ThrowingRender },
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={() => undefined}
      />,
    );

    expect(screen.getByRole("alert").textContent).toContain("provider exploded");
    expect(screen.getByRole("button", { name: "Expand Action Board" })).toBeTruthy();
    consoleError.mockRestore();
  });
});

describe("ProjectIntegrationBento in an Overview slot (no onToggle)", () => {
  function renderFixed(props: Partial<React.ComponentProps<typeof ProjectIntegrationBento>> = {}) {
    return render(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract: integration }}
        expanded
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onNavigate={() => undefined}
        {...props}
      />,
    );
  }

  it("is a section named by its title heading, in the form the host gives, with no expand control", () => {
    const { rerender } = renderFixed();
    const region = screen.getByRole("region", { name: "Action Board" });
    expect(within(region).getByRole("heading", { level: 2, name: "Action Board" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^(Expand|Collapse) / })).toBeNull();
    expect(screen.getByText("expanded content")).toBeTruthy();
    rerender(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract: integration }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onNavigate={() => undefined}
      />,
    );
    expect(screen.getByText("summary content")).toBeTruthy();
    // Go to stays the explicit navigation.
    expect(screen.getByRole("button", { name: "Go to Action Board" })).toBeTruthy();
  });

  it("leaves Escape to the content and the page", () => {
    renderFixed();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    screen.getByTestId("project-integration-bento").dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
  });

  it("names a reduced state by the integration's title and draws the host's header end", () => {
    render(
      <ProjectIntegrationBento
        state={{ status: "missing", pluginId: "lens.nexus" }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onNavigate={() => undefined}
        headerEnd={<button type="button">Remove Agents and channels widget</button>}
      />,
    );
    const region = screen.getByRole("region", { name: "Agents and channels" });
    expect(region.textContent).toContain("lens.nexus adds this view.");
    const header = region.querySelector("header")!;
    expect(within(header).getByRole("button", { name: "Remove Agents and channels widget" })).toBeTruthy();
  });
});

describe("ProjectIntegrationBento runtime link door and open seat", () => {
  const actions: ProjectRuntimeLinkActions = {
    add: vi.fn(),
    remove: vi.fn(),
  };
  const nexusIntegration: ProjectIntegrationContribution = {
    id: "nexus",
    contract: "lens.project-nexus",
    version: 1,
    title: "Agents and channels",
    goToLabel: "Open",
    runtimeLinkWrite: { kinds: ["nexus-thread"] },
    Render: () => null,
    open: ({ projectId }) => ({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { projectId },
    }),
  };

  function renderBento(
    contract: ProjectIntegrationContribution,
    props: Partial<React.ComponentProps<typeof ProjectIntegrationBento>> = {},
  ) {
    return render(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.nexus", version: "1", contract }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={() => undefined}
        {...props}
      />,
    );
  }

  it("passes runtime link actions only to a contribution that declares writes", () => {
    const NexusRender = vi.fn(() => null);
    renderBento({ ...nexusIntegration, Render: NexusRender }, { runtimeLinkActions: actions });
    expect(NexusRender).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeLinkActions: actions }),
      expect.anything(),
    );
    cleanup();

    const ActionBoardRender = vi.fn((_props: Record<string, unknown>) => null);
    renderBento(
      { ...createActionBoardProjectIntegration(), Render: ActionBoardRender },
      { runtimeLinkActions: actions },
    );
    expect(ActionBoardRender).toHaveBeenCalled();
    for (const [props] of ActionBoardRender.mock.calls) {
      expect(props).not.toHaveProperty("runtimeLinkActions");
    }
  });

  it("shows and opens only the rendered project's runtime links", () => {
    const Render = vi.fn((_props: Record<string, unknown>) => null);
    const open = vi.fn(nexusIntegration.open);
    const onNavigate = vi.fn();
    const own = runtimeLink("nexus-thread", "ops");
    const foreign = { ...runtimeLink("nexus-thread", "elsewhere"), project_id: "project-8" };
    renderBento(
      { ...nexusIntegration, Render, open },
      {
        selection: "runtime-link",
        runtimeLinks: [own, foreign],
        selectedId: own.id,
        onNavigate,
      },
    );

    expect(Render).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeLinks: [own] }),
      expect.anything(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(open).toHaveBeenCalledWith({
      projectId: "project-7",
      selectedId: own.id,
      runtimeLinks: [own],
    });
    expect(onNavigate).toHaveBeenCalledWith({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { projectId: "project-7" },
    });
  });

  it("navigates nowhere when the host refuses the open (null)", () => {
    const open = vi.fn(() => null);
    const onNavigate = vi.fn();
    renderBento({ ...nexusIntegration, open }, { onNavigate });

    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(open).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it.each(["opened", "refocused"] as const)(
    "navigates nowhere when the host acknowledges a side open from Open (%s)",
    (status) => {
      const open = vi.fn(() => ({ status, surfaceId: "side-1" }));
      const onNavigate = vi.fn();
      renderBento({ ...nexusIntegration, open }, { onNavigate });

      fireEvent.click(screen.getByRole("button", { name: "Open" }));

      expect(open).toHaveBeenCalledOnce();
      expect(onNavigate).not.toHaveBeenCalled();
    },
  );

  it("opens a selected runtime link row at once, and never moves the dashboard", () => {
    const own = runtimeLink("nexus-agent", "a_alpha");
    const onSelect = vi.fn();
    const onNavigate = vi.fn();
    const results: Array<ReturnType<ProjectIntegrationContribution["open"]>> = [
      { status: "opened", surfaceId: "side-1" },
      { status: "refocused", surfaceId: "side-1" },
      null,
      { extensionId: "lens.nexus", surfaceId: "nexus", params: { projectId: "project-7" } },
    ];
    const open = vi.fn(() => results.shift() ?? null);
    const Render = ({ onSelect: select }: { onSelect(id: string): void }) => (
      <button type="button" onClick={() => select(own.id)}>
        ada
      </button>
    );
    renderBento(
      { ...nexusIntegration, Render, open },
      { selection: "runtime-link", runtimeLinks: [own], onSelect, onNavigate },
    );

    for (let click = 0; click < 4; click += 1) {
      fireEvent.click(screen.getByRole("button", { name: "alpha" }));
    }

    expect(onSelect).toHaveBeenCalledTimes(4);
    expect(onSelect).toHaveBeenCalledWith(own.id);
    expect(open).toHaveBeenCalledTimes(4);
    expect(open).toHaveBeenCalledWith({ projectId: "project-7", selectedId: own.id, runtimeLinks: [own] });
    // A side acknowledgement is done, a refusal was already reported, and a
    // main target from a row never navigates the centre.
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("opens nothing when a row selects a link that is not this project's, or for item selection", () => {
    const open = vi.fn(() => null);
    const foreign = { ...runtimeLink("nexus-agent", "elsewhere"), project_id: "project-8" };
    const Render = ({ onSelect: select }: { onSelect(id: string): void }) => (
      <button type="button" onClick={() => select(foreign.id)}>
        row
      </button>
    );
    renderBento(
      { ...nexusIntegration, Render, open },
      { selection: "runtime-link", runtimeLinks: [foreign] },
    );
    fireEvent.click(screen.getByRole("button", { name: "row" }));
    cleanup();
    renderBento({ ...nexusIntegration, Render, open }, { runtimeLinks: [foreign] });
    fireEvent.click(screen.getByRole("button", { name: "row" }));

    expect(open).not.toHaveBeenCalled();
  });

  it("does not open a runtime link selection that is not a link of this project", () => {
    const open = vi.fn(nexusIntegration.open);
    const onNavigate = vi.fn();
    const foreign = { ...runtimeLink("nexus-thread", "elsewhere"), project_id: "project-8" };
    for (const selectedId of ["ops", foreign.id]) {
      renderBento(
        { ...nexusIntegration, open },
        {
          selection: "runtime-link",
          runtimeLinks: [runtimeLink("nexus-thread", "ops"), foreign],
          selectedId,
          onNavigate,
        },
      );
      const goTo = screen.getByRole("button", { name: "Open" }) as HTMLButtonElement;
      expect(goTo.disabled).toBe(true);
      fireEvent.click(goTo);
      cleanup();
    }
    expect(open).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("keeps Action Board item selection and its open unchanged", () => {
    const onNavigate = vi.fn();
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: { ...createActionBoardProjectIntegration(), Render: () => null },
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[runtimeLink("nexus-thread", "ops")]}
        selectedId="action-9"
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(onNavigate).toHaveBeenCalledWith({
      extensionId: "lens.action-board",
      surfaceId: "action-board",
      params: { projectId: "project-7", detail: "action-9" },
    });
  });
});

describe("ProjectIntegrationBento: Action Board cards expand in place", () => {
  const items: ActionItem[] = [
    task("a1", "Wire it", "todo", 3),
    task("a2", "Ship it", "in_progress", 2),
  ];

  // The detail is the board's own; with no backend here it shows no task.
  beforeEach(() => installLensRuntime(createTestRuntime()));
  afterEach(() => resetProjectTabBoardScopesForTest());

  // The real Action Board card view inside the real bento; only the items
  // are given (no store read). The detail's own content is covered on the
  // real store in src/runtime/agui/actionBoardOverviewPanel.test.tsx.
  function renderCards(
    mode: "summary" | "expanded",
    props: Partial<React.ComponentProps<typeof ProjectIntegrationBento>> = {},
  ) {
    const open = vi.fn(createActionBoardProjectIntegration().open);
    const contract: ProjectIntegrationContribution = {
      ...createActionBoardProjectIntegration(),
      open,
      Render: (renderProps) => <ActionBoardProjectIntegrationView {...renderProps} items={items} />,
    };
    const onSelect = vi.fn();
    const onNavigate = vi.fn();
    const onGoTo = vi.fn();
    const onToggle = vi.fn();
    const view = render(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract }}
        expanded={mode === "expanded"}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={onSelect}
        onToggle={onToggle}
        onNavigate={onNavigate}
        onGoTo={onGoTo}
        {...props}
      />,
    );
    return { ...view, open, onSelect, onNavigate, onGoTo, onToggle };
  }

  // The open task's region, named by its row (the task's title).
  const TASK_REGION = { name: /^(Wire it|Ship it)$/ };
  const detail = () => screen.queryByRole("region", TASK_REGION);
  const panelRoot = () => screen.getByTestId("project-integration-bento").querySelector(".lens-project-action-panel")!;

  it.each([
    ["Board", "expanded"],
    ["List", "expanded"],
    ["collapsed rows", "summary"],
  ] as const)(
    "expands the task of a card in place, without leaving the Overview (%s)",
    (view, mode) => {
      if (view === "List") window.localStorage.setItem(PANEL_VIEW_KEY, "list");
      const { open, onSelect, onNavigate, onGoTo } = renderCards(mode);
      if (mode === "expanded") {
        expect(screen.getByRole("button", { name: `${view} view` }).getAttribute("aria-pressed")).toBe("true");
      }
      expect(detail()).toBeNull();
      expect(panelRoot().classList.contains("lens-project-action-panel-open")).toBe(false);
      const title = screen.getByRole("button", { name: "Open Ship it" });
      expect(title.getAttribute("aria-expanded")).toBe("false");

      fireEvent.click(title);

      const region = detail()!;
      expect(region).toBeTruthy();
      expect(title.getAttribute("aria-expanded")).toBe("true");
      expect(title.getAttribute("aria-controls")).toBe(region.id);
      expect(screen.getByRole("button", { name: "Close Ship it" })).toBe(title);
      // Focus moves into the detail; the open card is marked; so is the panel.
      expect(region.contains(document.activeElement)).toBe(true);
      expect(title.closest("[data-selected]")?.getAttribute("data-selected")).toBe("true");
      expect(panelRoot().classList.contains("lens-project-action-panel-open")).toBe(true);
      // The panel reports its open task as its selection (Go to opens the same task).
      expect(onSelect).toHaveBeenCalledWith("a2");
      expect(onGoTo).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(onNavigate).not.toHaveBeenCalled();
    },
  );

  it("shows one task at a time and collapses on a second click, then on Escape, returning focus to the card", () => {
    const { onToggle } = renderCards("expanded");
    fireEvent.click(screen.getByRole("button", { name: "Open Wire it" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Ship it" }));
    expect(screen.getAllByRole("region", TASK_REGION)).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Open Wire it" }).getAttribute("aria-expanded")).toBe("false");
    const ship = screen.getByRole("button", { name: "Close Ship it" });
    expect(detail()!.id).toBe(ship.getAttribute("aria-controls"));

    fireEvent.click(ship);
    expect(detail()).toBeNull();
    expect(ship.getAttribute("aria-expanded")).toBe("false");
    expect(ship.hasAttribute("aria-controls")).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open Ship it" }));
    expect(panelRoot().classList.contains("lens-project-action-panel-open")).toBe(false);

    fireEvent.click(ship);
    // Escape inside the detail closes the task, not the expanded panel.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(detail()).toBeNull();
    expect(onToggle).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open Ship it" }));
    // With no task open, Escape collapses the panel as before.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("leaves an Escape a control inside the detail already consumed", () => {
    const { onToggle } = renderCards("expanded");
    fireEvent.click(screen.getByRole("button", { name: "Open Wire it" }));
    const region = detail()!;
    const consumed = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    consumed.preventDefault();
    region.dispatchEvent(consumed);
    expect(detail()).toBeTruthy();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("keeps the card's status chip apart from the expand; the title comes first in tab order", () => {
    const { onSelect } = renderCards("expanded");
    const title = screen.getByRole("button", { name: "Open Wire it" }) as HTMLButtonElement;
    const chip = screen.getByRole("button", { name: "Change status of Wire it: Todo" });
    // A real button (Enter and Space activate it natively), then the chip.
    expect(title.tagName).toBe("BUTTON");
    expect(title.type).toBe("button");
    expect(title.disabled).toBe(false);
    expect(title.tabIndex).toBe(0);
    const card = title.closest("article")!;
    expect(Array.from(card.querySelectorAll("button, select, a[href], input, textarea, [tabindex]"))).toEqual([
      title,
      chip,
    ]);
    title.focus();
    expect(document.activeElement).toBe(title);

    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Done" }));
    expect(detail()).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();

    // The move re-files the card under its new stage; its title still opens it.
    fireEvent.click(screen.getByRole("button", { name: "Open Wire it" }));
    expect(detail()).toBeTruthy();
  });

  it("keeps the open task in memory for its project and reports it again when the panel returns", () => {
    const view = renderCards("expanded");
    fireEvent.click(screen.getByRole("button", { name: "Open Wire it" }));
    view.unmount();
    // The Overview comes back (from the Action Board tab, say) with no selection.
    const again = renderCards("summary");
    expect(screen.getByRole("button", { name: "Close Wire it" }).getAttribute("aria-expanded")).toBe("true");
    expect(detail()).toBeTruthy();
    expect(again.onSelect).toHaveBeenCalledWith("a1");
    again.unmount();
    // Another project's panel has its own (none).
    renderCards("summary", { projectId: "project-8" });
    expect(detail()).toBeNull();
  });
});

describe("ProjectIntegrationBento: the Action Board panel's views", () => {
  const items: ActionItem[] = [
    task("a1", "Wire it", "todo", 3),
    task("a2", "Ship it", "in_progress", 2),
    task("a3", "Shipped", "done", 1),
  ];

  beforeEach(() => installLensRuntime(createTestRuntime()));
  afterEach(() => resetProjectTabBoardScopesForTest());

  function renderPanel(mode: "summary" | "expanded", projectId = "project-7") {
    const contract: ProjectIntegrationContribution = {
      ...createActionBoardProjectIntegration(),
      Render: (renderProps) => <ActionBoardProjectIntegrationView {...renderProps} items={items} />,
    };
    return render(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract }}
        expanded={mode === "expanded"}
        projectId={projectId}
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={() => undefined}
        onGoTo={() => undefined}
      />,
    );
  }

  const header = () => within(screen.getByTestId("project-integration-bento").querySelector("header")!);
  const pressed = (name: string) => header().getByRole("button", { name }).getAttribute("aria-pressed");
  const workflowLabels = ["Backlog", "Todo", "In Progress", "In Review", "Blocked", "Done"];
  const columns = () => screen.queryAllByRole("heading", { level: 4 }).map((node) => node.textContent);

  it("is supplied by the contribution as host-only header controls", () => {
    expect(typeof createActionBoardProjectIntegration().HeaderControls).toBe("function");
  });

  it("offers List and Board in the expanded panel's header, Board first chosen, and switches the content", () => {
    renderPanel("expanded");
    // In the header between the expand control and Go to, in tab order.
    expect(header().getAllByRole("button").map((node) => node.getAttribute("aria-label") ?? node.textContent)).toEqual([
      "Collapse Action Board",
      "List view",
      "Board view",
      "Open Calendar on the Action Board tab",
      "Go to Action Board",
    ]);
    expect(pressed("Board view")).toBe("true");
    expect(pressed("List view")).toBe("false");
    expect(columns()).toEqual(workflowLabels);
    expect(header().queryByRole("button", { name: "Calendar view" })).toBeNull();

    fireEvent.click(header().getByRole("button", { name: "List view" }));
    expect(pressed("List view")).toBe("true");
    expect(pressed("Board view")).toBe("false");
    expect(columns()).toEqual([]);
    // Every task of the panel, done included, appears in the compact list.
    const list = screen.getByTestId("project-integration-bento").querySelector(".lens-project-action-list")!;
    expect(list).toBeTruthy();
    expect(within(list as HTMLElement).getAllByRole("button").map((node) => node.getAttribute("aria-label"))).toEqual([
      "Open Wire it",
      "Open Ship it",
      "Open Shipped",
    ]);

    fireEvent.click(header().getByRole("button", { name: "Board view" }));
    expect(columns()).toEqual(workflowLabels);
  });

  it("offers Calendar as a link to the Action Board tab: it opens the tab in its Calendar view, never the panel's", () => {
    const onGoTo = vi.fn();
    const contract: ProjectIntegrationContribution = {
      ...createActionBoardProjectIntegration(),
      Render: (renderProps) => <ActionBoardProjectIntegrationView {...renderProps} items={items} />,
    };
    render(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract }}
        expanded
        projectId="project-7"
        runtimeLinks={[]}
        selectedId="a1"
        onSelect={() => undefined}
        onNavigate={() => undefined}
        onGoTo={onGoTo}
      />,
    );
    const calendar = header().getByRole("button", { name: "Open Calendar on the Action Board tab" });
    expect(calendar.hasAttribute("aria-pressed")).toBe(false);
    fireEvent.click(calendar);
    // The tab opens with no selection, in its own Calendar view.
    expect(onGoTo).toHaveBeenCalledWith(null);
    expect(projectTabBoardScope("project-7").readParams().view).toBe("calendar");
    // The panel keeps its own view (Board) and stores nothing for Calendar.
    expect(pressed("Board view")).toBe("true");
    expect(window.localStorage.getItem(PANEL_VIEW_KEY)).toBeNull();
  });

  it("has no Calendar entry when the page has no Action Board tab", () => {
    const contract: ProjectIntegrationContribution = {
      ...createActionBoardProjectIntegration(),
      Render: (renderProps) => <ActionBoardProjectIntegrationView {...renderProps} items={items} />,
    };
    render(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract }}
        expanded
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onNavigate={() => undefined}
      />,
    );
    expect(header().getByRole("button", { name: "Board view" })).toBeTruthy();
    expect(header().queryByRole("button", { name: /Calendar/ })).toBeNull();
  });

  it("shows no view switch while the panel is collapsed", () => {
    renderPanel("summary");
    expect(header().queryByRole("button", { name: "List view" })).toBeNull();
    expect(header().queryByRole("button", { name: "Board view" })).toBeNull();
  });

  it("keeps cards openable in both views, and the open task across a switch", () => {
    renderPanel("expanded");
    fireEvent.click(header().getByRole("button", { name: "List view" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Shipped" }));
    expect(screen.getByRole("region", { name: "Shipped" })).toBeTruthy();
    fireEvent.click(header().getByRole("button", { name: "Board view" }));
    expect(screen.getByRole("region", { name: "Shipped" })).toBeTruthy();
    const card = screen.getByRole("button", { name: "Close Shipped" });
    expect(card.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(card);
    expect(screen.queryByRole("region", { name: "Shipped" })).toBeNull();
  });

  it("stores the view as the panel's own, so it is back on the next visit, in every project's panel", () => {
    const view = renderPanel("expanded");
    fireEvent.click(header().getByRole("button", { name: "List view" }));
    expect(window.localStorage.getItem(PANEL_VIEW_KEY)).toBe("list");
    view.unmount();
    // A later visit (or a restart): the in-memory panel state is gone, the stored view is read.
    resetProjectTabBoardScopesForTest();
    const again = renderPanel("expanded");
    expect(pressed("List view")).toBe("true");
    expect(columns()).toEqual([]);
    again.unmount();
    const other = renderPanel("expanded", "project-8");
    expect(pressed("List view")).toBe("true");
    fireEvent.click(header().getByRole("button", { name: "Board view" }));
    expect(window.localStorage.getItem(PANEL_VIEW_KEY)).toBe("kanban");
    other.unmount();
    // Only the view is stored: never the open task, nor the global `selected` key.
    expect(Object.keys(window.localStorage)).toEqual([PANEL_VIEW_KEY]);
  });

  it("reads a stored value it does not know, or a storage it cannot read, as Board", () => {
    for (const unknown of ["calendar", "projects", "kanban ", "", "LIST", '"list"', '{"view":"list"}']) {
      window.localStorage.setItem(PANEL_VIEW_KEY, unknown);
      const shown = renderPanel("expanded");
      expect(pressed("Board view")).toBe("true");
      expect(pressed("List view")).toBe("false");
      expect(columns()).toEqual(workflowLabels);
      shown.unmount();
    }
    window.localStorage.setItem(PANEL_VIEW_KEY, "list");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    renderPanel("expanded");
    expect(pressed("Board view")).toBe("true");
    expect(columns()).toEqual(workflowLabels);
  });

  it("keeps a choice the storage refused for this session and logs it", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage full");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    renderPanel("expanded");
    fireEvent.click(header().getByRole("button", { name: "List view" }));
    expect(pressed("List view")).toBe("true");
    expect(columns()).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    vi.mocked(Storage.prototype.setItem).mockRestore();
    expect(window.localStorage.getItem(PANEL_VIEW_KEY)).toBeNull();
  });
});


function task(id: string, title: string, status: ActionItem["status"], updatedAt: number): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title,
    status,
    egregoreProjectId: "project-7",
    createdAt: 1,
    updatedAt,
    metadata: {},
  };
}

const integration: ProjectIntegrationContribution = {
  id: "action-board",
  contract: "lens.project-action-board",
  version: 1,
  title: "Action Board",
  goToLabel: "Go to Action Board",
  Render: ({ mode }) => <div>{mode} content</div>,
  open: ({ projectId, selectedId }) => ({
    extensionId: "lens.action-board",
    surfaceId: "action-board",
    params: { projectId, ...(selectedId ? { detail: selectedId } : {}) },
  }),
};

function runtimeLink(kind: string, target_id: string) {
  return {
    id: `link-${target_id}`,
    project_id: "project-7",
    kind,
    source: null,
    target_id,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    provider_id: null,
    integration_id: null,
  };
}
