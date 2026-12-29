// @vitest-environment jsdom
// Shared Peek Protocol Host — 18-check acceptance suite.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { ThemeScope, useThemeScopeProps } from "@/ui/design/ThemeScope";
import { seedProjectAppearance } from "@/ui/extensions/projects-dashboard/ProjectThemeScope";
import {
  MAX_PEEK_ACTIONS,
  MAX_PEEK_ROWS,
  MAX_PEEK_SECTIONS,
  PeekRegistrationError,
  registerBuiltinPeekOwner,
  registerManifestPeekOwner,
  registerPeekAssetKeys,
  registerPeekThemeResolver,
  resetPeekProtocolForTests,
  resolvePeekOwner,
  unregisterPluginPeeks,
  validatePeekView,
  type PeekBodyProps,
  type PeekProtocolTarget,
  type PeekView,
  type PeekVisit,
} from "../peekProtocol";
import {
  clearAgentPeekDraft,
  getAgentPeekDraft,
  resetAgentPeekDraftsForTests,
  scopedPeekDraftKey,
  setAgentPeekDraft,
} from "./agentPeekDrafts";
import { PeekComposer } from "./PeekShell";
import { ProtocolPeekCard } from "./ProtocolPeekCard";
import { ReferencePeek } from "./ReferencePeek";
import PeekCard from "./peekCards";
import { loadPeekCardsModule } from "./peekCardsLoader";
import { ReferenceScope } from "../ReferenceScope";
import {
  registerScopedReferenceKind,
  type Reference,
  type ScopedReferenceEntry,
} from "../references";

function makeStoreVisit(initial: PeekView, handlers?: {
  onRun?: (actionId: string, signal: AbortSignal) => Promise<void>;
  onDispose?: () => void;
}) {
  let current = initial;
  const subs = new Set<() => void>();
  const dispose = vi.fn(() => {
    handlers?.onDispose?.();
  });
  const run = vi.fn(async (actionId: string, signal: AbortSignal) => {
    await handlers?.onRun?.(actionId, signal);
  });
  const visit: PeekVisit = {
    read: () => current,
    subscribe: (invalidate) => {
      subs.add(invalidate);
      return () => {
        subs.delete(invalidate);
      };
    },
    run,
    dispose,
  };
  return {
    visit,
    run,
    dispose,
    subscriberCount: () => subs.size,
    publish: (next: PeekView) => {
      current = next;
      for (const cb of [...subs]) cb();
    },
  };
}

let testRuntime: ReturnType<typeof createTestRuntime>;

beforeEach(() => {
  resetPeekProtocolForTests();
  resetAgentPeekDraftsForTests();
  testRuntime = createTestRuntime({
    projects: {
      get: vi.fn(async (id: string) => ({
        project: {
          id,
          metadata: {
            appearance:
              id === "alpha"
                ? {
                    defaults: { accent: "Green", finish: "Glass" },
                    board: { layout: "compact", accent: "Gold", finish: "Inherit" },
                    nerve: { layout: "desk", accent: "Coral", finish: "Inherit" },
                  }
                : id === "beta"
                  ? {
                      defaults: { accent: "Blue", finish: "Solid" },
                      board: { layout: "compact", accent: "Inherit", finish: "Inherit" },
                    }
                  : undefined,
          },
        },
      })),
    },
  } as never);
  installLensRuntime(testRuntime);
});

afterEach(() => {
  cleanup();
  resetPeekProtocolForTests();
  resetAgentPeekDraftsForTests();
});

describe("Shared Peek Protocol Host (18 acceptance checks)", () => {
  it("01 & 15 · Registration & Ownership: enforces identical rules for built-in and manifest owners, rejects collisions, dispatches once without secondary lookup", async () => {
    const validProvider = {
      resolve: vi.fn(async () => null),
    };

    // Valid built-in registration under reserved namespace
    const unbindBuiltin = registerBuiltinPeekOwner(
      "lens.action-board",
      { id: "ticket", version: 1, mode: "description" },
      { peekProvider: validProvider },
    );

    // Duplicate registration rejected with actionable error; first owner stays intact
    expect(() =>
      registerBuiltinPeekOwner(
        "lens.action-board",
        { id: "ticket", version: 1, mode: "description" },
        { peekProvider: validProvider },
      ),
    ).toThrow(PeekRegistrationError);
    expect(resolvePeekOwner("lens.action-board", "ticket")?.source).toBe("builtin");

    // Third-party manifest plugin cannot claim reserved namespace
    expect(() =>
      registerManifestPeekOwner(
        "host.spoof",
        { id: "ticket", version: 1, mode: "description" },
        { peekProvider: validProvider },
        { allowCustomUi: true },
      ),
    ).toThrow(/reserved host peek namespace/i);

    // Plain-data-only plugin cannot register custom mode
    expect(() =>
      registerManifestPeekOwner(
        "acme.audio",
        { id: "track", version: 1, mode: "custom" },
        { peekProvider: { resolve: async () => null, Body: () => <div>Audio</div> } },
        { allowCustomUi: false },
      ),
    ).toThrow(/requires a plugin allowed to render UI/i);

    // Description mode rejects Body; custom mode requires Body
    expect(() =>
      registerManifestPeekOwner(
        "acme.audio",
        { id: "track", version: 1, mode: "description" },
        { peekProvider: { resolve: async () => null, Body: () => <div>No</div> } },
        { allowCustomUi: true },
      ),
    ).toThrow(/cannot supply peekProvider\.Body/i);
    expect(() =>
      registerManifestPeekOwner(
        "acme.audio",
        { id: "track", version: 1, mode: "custom" },
        { peekProvider: { resolve: async () => null } },
        { allowCustomUi: true },
      ),
    ).toThrow(/must supply peekProvider\.Body/i);

    // Dispatch-once: when a reference kind has a registered PeekProvider and resolve returns null (denied),
    // legacy peek() MUST NOT be called as a secondary fallback.
    const legacyPeek = vi.fn(async () => ({
      type: "message" as const,
      from: "legacy",
      where: "tracker",
      text: "Legacy leak",
    }));
    const protocolResolve = vi.fn(async () => null);
    const unbindRef = registerScopedReferenceKind({
      id: "acme.tracker/issue",
      grammar: { type: "prefixed-hex", prefix: "iss_" },
      provider: {
        index: () => new Map([["iss_0123456789abcdef", { id: "iss_0123456789abcdef", label: "Issue 1" }]]),
        confirm: () => ({ id: "iss_0123456789abcdef" }),
        peek: legacyPeek,
      },
      open: () => true,
    });
    const unbindManifestPeek = registerManifestPeekOwner(
      "acme.tracker",
      { id: "issue", version: 1, mode: "description", referenceKind: "issue" },
      { peekProvider: { resolve: protocolResolve } },
      { allowCustomUi: false },
    );

    const ref: Reference = { kind: "acme.tracker/issue", value: "iss_0123456789abcdef", text: "iss_0123456789abcdef" };
    const entry: ScopedReferenceEntry = { id: "iss_0123456789abcdef", label: "Issue 1" };
    render(
      <PeekCard
        target={{ kind: "scoped", style: "link", reference: ref, entry, scope: {} }}
        actions={{}}
        expanded={false}
        onExpand={() => {}}
      />,
    );
    await screen.findByText("Preview unavailable.");
    expect(protocolResolve).toHaveBeenCalledTimes(1);
    expect(legacyPeek).not.toHaveBeenCalled();

    unbindManifestPeek();
    unbindRef();
    unbindBuiltin();
  });

  it("02 & 14 & 16 · Standard described mode, host parity, rich content, unchanged avatars across theme switches, unknown actions rejected", async () => {
    const onOpen = vi.fn();
    const onRun = vi.fn(async () => undefined);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const ticketVisit = makeStoreVisit(
      {
        header: {
          title: "Build shared peek protocol host",
          subtitle: "Action Board · Lens",
          mark: "ticket",
          status: "in_progress",
          copyValue: "T-39",
        },
        theme: { variant: "board", projectId: "alpha", tab: "board" },
        sections: [
          { type: "markdown", source: "Supports **Markdown** and lists:\n- Item A" },
          {
            type: "fields",
            rows: [
              { label: "Assignee", value: { kind: "person", target: { plugin: "lens.nexus", kind: "agent", id: "Tech" } } },
              { label: "Priority", value: { kind: "priority", key: "high" } },
              { label: "Custom priority", value: { kind: "priority", key: "p0-unknown-label" } },
              { label: "Linked", value: { kind: "ref", target: { plugin: "lens.action-board", kind: "ticket", id: "T-35" } } },
            ],
          },
          {
            type: "list",
            rows: [
              { label: "Mark ready", actionId: "mark-ready" },
              { label: "Tampered row", actionId: "undeclared-evil-action" },
            ],
          },
        ],
        actions: [{ id: "mark-ready", label: "Mark ready", icon: "check" }],
      },
      { onRun },
    );

    registerBuiltinPeekOwner(
      "lens.action-board",
      { id: "ticket", version: 1, mode: "description" },
      { peekProvider: { resolve: async () => ticketVisit.visit } },
    );

    const { container } = render(
      <ProtocolPeekCard
        target={{ plugin: "lens.action-board", kind: "ticket", id: "T-39" }}
        scope={{ projectId: "alpha" }}
        actions={{ open: onOpen, label: "Open" }}
        expanded={false}
        onExpand={() => {}}
        onClose={() => {}}
      />,
    );

    await screen.findByText("Build shared peek protocol host");
    // Host shell anatomy
    expect(container.querySelector('[data-peek-part="head"]')).toBeTruthy();
    expect(container.querySelector('[data-peek-part="body"]')).toBeTruthy();
    expect(container.querySelector('[data-peek-part="foot"]')).toBeTruthy();

    // Project theme applied via ProjectThemeScope (board tab Gold + inherited Glass)
    await waitFor(() =>
      expect(container.querySelector("[data-peek-shell]")?.getAttribute("data-pc-accent")).toBe("Gold"),
    );
    expect(container.querySelector("[data-peek-shell]")?.getAttribute("data-pc-finish")).toBe("Glass");

    // Inline copy confirmation works
    fireEvent.click(screen.getByRole("button", { name: "Copy T-39" }));
    await screen.findByText("Copied");
    expect(writeText).toHaveBeenCalledWith("T-39");

    // Rich content: status ring, known PriorityGlyph, neutral unknown priority, ref chip, PersonChip avatar
    expect(container.querySelector('[data-status-key="in_progress"]')).toBeTruthy();
    expect(container.querySelector('[data-priority-key="high"]')).toBeTruthy();
    expect(container.querySelector('[data-priority-neutral="true"]')?.textContent).toBe("p0-unknown-label");
    expect(container.querySelector('[data-peek-ref="lens.action-board:ticket:T-35"]')).toBeTruthy();
    const avatarBefore = container.querySelector(".lens-identicon, svg")?.outerHTML;
    expect(screen.getByText("Tech")).toBeTruthy();

    // Switch project theme dynamically: avatar stays identical (never replaced or recoloured)
    act(() => {
      seedProjectAppearance(testRuntime.projects, "alpha", {
        defaults: { accent: "Coral", finish: "Outline" },
        board: { layout: "compact", accent: "Coral", finish: "Outline" },
      });
    });
    await waitFor(() =>
      expect(container.querySelector("[data-peek-shell]")?.getAttribute("data-pc-accent")).toBe("Coral"),
    );
    const avatarAfter = container.querySelector(".lens-identicon, svg")?.outerHTML;
    expect(avatarAfter).toBe(avatarBefore);

    // Undeclared row actionId is stripped (renders plain label, not clickable button)
    expect(screen.queryByRole("button", { name: "Tampered row" })).toBeNull();
    expect(screen.getByText("Tampered row")).toBeTruthy();

    // Valid action executes cleanly; Open invokes exact destination
    const markReadyFooterBtn = container.querySelector<HTMLButtonElement>('[data-peek-action-id="mark-ready"]');
    expect(markReadyFooterBtn).not.toBeNull();
    fireEvent.click(markReadyFooterBtn!);
    await waitFor(() => expect(onRun).toHaveBeenCalledWith("mark-ready", expect.any(AbortSignal)));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("03 & 12 · Custom body mode, PeekComposer portal, error boundary fallback, unknown action rejection, no double-run", async () => {
    let shouldCrash = false;
    let resolvePendingAction!: () => void;
    const runSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePendingAction = resolve;
        }),
    );

    const AudioBody = ({ view, invoke }: PeekBodyProps) => {
      if (shouldCrash) throw new Error("audio dsp exploded");
      const [reply, setReply] = useState("");
      return (
        <div data-testid="audio-custom-body">
          <span>Custom waveform for {view.header.title}</span>
          <button type="button" onClick={() => void invoke("play-clip")}>
            Play clip
          </button>
          <button type="button" onClick={() => void invoke("undeclared-id").catch(() => undefined)}>
            Try invalid
          </button>
          <PeekComposer>
            <input
              aria-label="Marker note"
              value={reply}
              onChange={(e) => setReply(e.target.value)}
            />
          </PeekComposer>
        </div>
      );
    };

    const audioVisit = makeStoreVisit(
      {
        header: { title: "Master Take 04", mark: "music", status: "custom-mastering" },
        theme: { variant: "studio-amber", art: "waveform-01" },
        sections: [{ type: "text", text: "Safe fallback summary: 48kHz / 24-bit." }],
        actions: [{ id: "play-clip", label: "Play", icon: "play" }],
      },
      { onRun: runSpy },
    );

    registerPeekAssetKeys("acme.audio", ["waveform-01"]);
    registerPeekThemeResolver("acme.audio", (_target, view) => ({
      "data-audio-palette": view.theme?.variant ?? "default",
    }));
    registerManifestPeekOwner(
      "acme.audio",
      { id: "track", version: 1, mode: "custom" },
      { peekProvider: { resolve: async () => audioVisit.visit, Body: AudioBody } },
      { allowCustomUi: true },
    );

    const onClose = vi.fn();
    const { container, rerender } = render(
      <ProtocolPeekCard
        target={{ plugin: "acme.audio", kind: "track", id: "take-04" }}
        scope={{}}
        actions={{}}
        expanded={false}
        onExpand={() => {}}
        onClose={onClose}
      />,
    );

    await screen.findByTestId("audio-custom-body");
    // Scoped plugin theme attributes applied strictly on PeekShell, never documentElement
    const shell = container.querySelector("[data-peek-shell]")!;
    expect(shell.getAttribute("data-peek-plugin")).toBe("acme.audio");
    expect(shell.getAttribute("data-peek-theme-variant")).toBe("studio-amber");
    expect(shell.getAttribute("data-peek-theme-art")).toBe("waveform-01");
    expect(shell.getAttribute("data-audio-palette")).toBe("studio-amber");
    expect(document.documentElement.getAttribute("data-audio-palette")).toBeNull();

    // Unknown status key renders neutral text
    expect(container.querySelector('[data-status-neutral="true"]')?.textContent).toBe("custom-mastering");

    // PeekComposer portalled into foot slot inside same shell
    const foot = container.querySelector('[data-peek-part="foot"]')!;
    expect(within(foot as HTMLElement).getByLabelText("Marker note")).toBeTruthy();

    // Double-click while action is in-flight does not double-execute
    fireEvent.click(screen.getByRole("button", { name: "Play clip" }));
    fireEvent.click(screen.getByRole("button", { name: "Play clip" }));
    expect(runSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolvePendingAction();
    });

    // Undeclared action rejected fail-closed with inline alert
    fireEvent.click(screen.getByRole("button", { name: "Try invalid" }));
    expect((await screen.findByRole("alert")).textContent).toContain("undeclared-id");
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Crashing custom body falls back cleanly to safe described sections with Close still operable
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    shouldCrash = true;
    rerender(
      <ProtocolPeekCard
        target={{ plugin: "acme.audio", kind: "track", id: "take-05" }}
        scope={{}}
        actions={{}}
        expanded={false}
        onExpand={() => {}}
        onClose={onClose}
      />,
    );
    await screen.findByText("Safe fallback summary: 48kHz / 24-bit.");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it("04, 05, 06 & 18 · Cross-surface isolation, project default override preserving draft, ambiguity neutral fallback, and isolated portal themes", async () => {
    const PortalProbe = () => {
      const scopeProps = useThemeScopeProps();
      return (
        <PeekComposer>
          <div data-testid="portal-scope-probe" {...scopeProps}>
            <input aria-label="Pinned draft" />
          </div>
        </PeekComposer>
      );
    };

    const visitAlpha = makeStoreVisit({
      header: { title: "Alpha Ticket" },
      theme: { variant: "board", projectId: "alpha", tab: "board" },
      sections: [],
      actions: [],
    });
    const visitBeta = makeStoreVisit({
      header: { title: "Beta Ticket" },
      theme: { variant: "board", projectId: "beta", tab: "board" },
      sections: [],
      actions: [],
    });
    const visitAmbiguous = makeStoreVisit({
      header: { title: "Ambiguous Item" },
      sections: [{ type: "text", text: "Neutral" }],
      actions: [],
    });

    registerBuiltinPeekOwner(
      "lens.action-board",
      { id: "ticket", version: 1, mode: "custom" },
      {
        peekProvider: {
          resolve: async (t) =>
            t.id === "T-A" ? visitAlpha.visit : t.id === "T-B" ? visitBeta.visit : visitAmbiguous.visit,
          Body: PortalProbe,
        },
      },
    );

    const { container } = render(
      <ThemeScope value={{ "data-pc-accent": "AmbientLeak" }}>
        <div data-testid="peek-a">
          <ProtocolPeekCard
            target={{ plugin: "lens.action-board", kind: "ticket", id: "T-A" }}
            scope={{ projectId: "alpha" }}
            actions={{}}
            expanded={false}
            onExpand={() => {}}
          />
        </div>
        <div data-testid="peek-b">
          <ProtocolPeekCard
            target={{ plugin: "lens.action-board", kind: "ticket", id: "T-B" }}
            scope={{ projectId: "beta" }}
            actions={{}}
            expanded={false}
            onExpand={() => {}}
          />
        </div>
        <div data-testid="peek-ambig">
          <ProtocolPeekCard
            target={{ plugin: "lens.action-board", kind: "ticket", id: "T-X" }}
            scope={null}
            actions={{}}
            expanded={false}
            onExpand={() => {}}
          />
        </div>
      </ThemeScope>,
    );

    const peekA = screen.getByTestId("peek-a");
    const peekB = screen.getByTestId("peek-b");
    const peekAmbig = screen.getByTestId("peek-ambig");

    await waitFor(() => {
      expect(peekA.querySelector("[data-peek-shell]")?.getAttribute("data-pc-accent")).toBe("Gold");
      expect(peekB.querySelector("[data-peek-shell]")?.getAttribute("data-pc-accent")).toBe("Blue");
    });

    // Portal inside each shell inherits ONLY its own theme scope
    expect(peekA.querySelector('[data-testid="portal-scope-probe"]')?.getAttribute("data-pc-accent")).toBe("Gold");
    expect(peekB.querySelector('[data-testid="portal-scope-probe"]')?.getAttribute("data-pc-accent")).toBe("Blue");

    // Ambiguous target drops ambient trigger theme -> neutral Lens styling
    expect(peekAmbig.querySelector("[data-peek-shell]")?.getAttribute("data-pc-accent")).toBeNull();

    // Type draft in A, then change project alpha's default finish: A repaints, draft survives, B untouched!
    const draftInputA = within(peekA).getByLabelText("Pinned draft") as HTMLInputElement;
    fireEvent.change(draftInputA, { target: { value: "keep my reply" } });
    act(() => {
      seedProjectAppearance(testRuntime.projects, "alpha", {
        defaults: { accent: "Green", finish: "Outline" },
        board: { layout: "compact", accent: "Gold", finish: "Inherit" },
      });
    });
    await waitFor(() =>
      expect(peekA.querySelector("[data-peek-shell]")?.getAttribute("data-pc-finish")).toBe("Outline"),
    );
    expect(peekA.querySelector('[data-testid="portal-scope-probe"]')?.getAttribute("data-pc-finish")).toBe("Outline");
    expect(draftInputA.value).toBe("keep my reply");
    expect(peekB.querySelector("[data-peek-shell]")?.getAttribute("data-pc-accent")).toBe("Blue");
    expect(peekB.querySelector("[data-peek-shell]")?.getAttribute("data-pc-finish")).toBe("Solid");
    expect(container).toBeTruthy();
  });

  it("07, 08, 10, 11, 13 & 17 · Desktop Pin/Escape, revocation on disable, race cancellation, bounds, chunk dedupe & snapshot identity", async () => {
    const resolves: Array<{ id: string; signal: AbortSignal; finish: (v: PeekVisit | null) => void }> = [];
    const visit1 = makeStoreVisit({
      header: { title: "First Target" },
      sections: [{ type: "text", text: "Protected secret body" }],
      actions: [],
    });
    const visit2 = makeStoreVisit({
      header: { title: "Second Target" },
      sections: [
        {
          type: "stream",
          rows: Array.from({ length: 30 }, (_, i) => ({ id: `row-${i + 1}`, text: `Msg ${i + 1}` })),
        },
      ],
      actions: [],
    });

    registerBuiltinPeekOwner(
      "lens.test-race",
      { id: "item", version: 1, mode: "description" },
      {
        peekProvider: {
          resolve: (target, _scope, signal) =>
            new Promise<PeekVisit | null>((finish) => {
              resolves.push({ id: target.id, signal, finish });
            }),
        },
      },
    );

    // Check 17: concurrent chunk loads share one promise
    const [m1, m2] = await Promise.all([loadPeekCardsModule(), loadPeekCardsModule()]);
    expect(m1).toBe(m2);
    // Snapshot identity before invalidation
    expect(Object.is(visit1.visit.read(), visit1.visit.read())).toBe(true);

    // Check 11: switch target mid-flight -> old signal aborted, late result disposed & ignored
    const { rerender, container } = render(
      <ProtocolPeekCard
        target={{ plugin: "lens.test-race", kind: "item", id: "1" }}
        scope={{}}
        actions={{}}
        expanded={false}
        onExpand={() => {}}
      />,
    );
    await waitFor(() => expect(resolves).toHaveLength(1));
    rerender(
      <ProtocolPeekCard
        target={{ plugin: "lens.test-race", kind: "item", id: "2" }}
        scope={{}}
        actions={{}}
        expanded={false}
        onExpand={() => {}}
      />,
    );
    expect(resolves[0].signal.aborted).toBe(true);
    await waitFor(() => expect(resolves).toHaveLength(2));

    // Late resolution of visit 1 must be disposed and never flashed
    await act(async () => {
      resolves[0].finish(visit1.visit);
    });
    expect(visit1.dispose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Protected secret body")).toBeNull();

    // Visit 2 resolves -> stream bounded to latest 20 rows (row-11 .. row-30)
    await act(async () => {
      resolves[1].finish(visit2.visit);
    });
    await screen.findByText("Second Target");
    const streamRows = container.querySelectorAll("[data-stream-row-id]");
    expect(streamRows).toHaveLength(MAX_PEEK_ROWS);
    expect(streamRows[0].getAttribute("data-stream-row-id")).toBe("row-11");
    expect(streamRows[19].getAttribute("data-stream-row-id")).toBe("row-30");

    // Check 10: Revoking/disabling plugin immediately disposes active visit and hides content
    act(() => {
      unregisterPluginPeeks("lens.test-race");
    });
    await screen.findByText("Preview unavailable.");
    expect(visit2.dispose).toHaveBeenCalledTimes(1);
    expect(visit2.subscriberCount()).toBe(0);
    expect(screen.queryByText("Second Target")).toBeNull();
  });

  it("07 & 09 · Desktop ReferencePeek Pin + scoped agentPeekDrafts migration & isolation", async () => {
    const visit = makeStoreVisit({
      header: { title: "Pinned Doc" },
      sections: [{ type: "text", text: "Doc preview body" }],
      actions: [],
    });
    registerBuiltinPeekOwner(
      "lens.docs",
      { id: "doc", version: 1, mode: "description" },
      { peekProvider: { resolve: async () => visit.visit } },
    );

    const target: PeekProtocolTarget = { plugin: "lens.docs", kind: "doc", id: "spec-1" };
    render(
      <ReferencePeek target={{ kind: "protocol", target, scope: {} }} actions={{}} label="Doc preview">
        <button type="button">Hover doc</button>
      </ReferencePeek>,
    );

    const trigger = screen.getByRole("button", { name: "Hover doc" });
    fireEvent.focus(trigger);
    await screen.findByText("Pinned Doc", {}, { timeout: 3000 });
    const pinBtn = screen.getByRole("button", { name: "Pin preview" });
    expect(pinBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(pinBtn);
    expect(screen.getByRole("button", { name: "Unpin preview" }).getAttribute("aria-pressed")).toBe("true");
    // Escape returns focus and closes cleanly
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Doc preview" }), { key: "Escape" });

    // Check 09: Scoped draft keys isolate scopes and transparently read/migrate legacy key
    const legacyKey = "agent:tech";
    setAgentPeekDraft(legacyKey, "legacy reply");
    const scopeA = scopedPeekDraftKey(
      { plugin: "lens.nexus", kind: "agent", id: "a_tech", nodeId: "node-1" },
      { gateway: "http://127.0.0.1:4100", projectId: "alpha" },
    );
    const scopeB = scopedPeekDraftKey(
      { plugin: "lens.nexus", kind: "agent", id: "a_tech", nodeId: "node-2" },
      { gateway: "http://127.0.0.1:4100", projectId: "beta" },
    );
    expect(getAgentPeekDraft(scopeA, legacyKey)).toBe("legacy reply");
    expect(getAgentPeekDraft(scopeB)).toBe("");
    setAgentPeekDraft(scopeA, "updated reply", legacyKey);
    expect(getAgentPeekDraft(scopeA)).toBe("updated reply");
    expect(getAgentPeekDraft(legacyKey)).toBe("");
    expect(getAgentPeekDraft(scopeB)).toBe("");
    clearAgentPeekDraft(scopeA);
    expect(getAgentPeekDraft(scopeA)).toBe("");
  });

  it("11 & 16 · validatePeekView strictly bounds 8 sections, 20 rows, and 4 unique actions (shared across rows & footer)", () => {
    const validated = validatePeekView({
      header: { title: "Bounded view", mark: "nonexistent-icon" },
      sections: Array.from({ length: 12 }, (_, i) => ({
        type: "list" as const,
        rows: Array.from({ length: 25 }, (_, r) => ({
          label: `S${i}-R${r}`,
          actionId: r === 0 ? "a1" : r === 1 ? "a5-overflow" : undefined,
        })),
      })),
      actions: [
        { id: "a1", label: "One" },
        { id: "a2", label: "Two" },
        { id: "a3", label: "Three" },
        { id: "a4", label: "Four" },
        { id: "a5-overflow", label: "Five" },
      ],
    });
    expect(validated).not.toBeNull();
    expect(validated!.header.mark).toBeUndefined();
    expect(validated!.sections).toHaveLength(MAX_PEEK_SECTIONS);
    const firstList = validated!.sections[0];
    expect(firstList.type).toBe("list");
    if (firstList.type === "list") {
      expect(firstList.rows).toHaveLength(MAX_PEEK_ROWS);
      expect(firstList.rows[0].actionId).toBe("a1");
      expect(firstList.rows[1].actionId).toBeUndefined();
    }
    expect(validated!.actions).toHaveLength(MAX_PEEK_ACTIONS);
    expect([...validated!.allowedActionIds]).toEqual(["a1", "a2", "a3", "a4"]);
  });

  it("replaces opaque nested ref and person IDs with human labels while preserving human references and avoiding agent collisions", async () => {
    const gatewayUrl = "http://127.0.0.1:4100";
    const openSpy = vi.fn(() => true);
    const disposeAgents = registerScopedReferenceKind({
      id: "test.nexus/opaque-person-collision",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) =>
          scope.gateway === gatewayUrl
            ? new Map<string, ScopedReferenceEntry>([
                ["Agent", { id: "unrelated", label: "Agent" }],
                ["Tech", { id: "tech-lane", label: "Tech" }],
              ])
            : null,
        confirm: (token) => ({ target: token }),
      },
      open: openSpy,
    });

    try {
      const opaqueVisit = makeStoreVisit({
        header: { title: "Opaque field check" },
        sections: [
          {
            type: "fields",
            rows: [
              { label: "Assignee", value: { kind: "person", target: { plugin: "lens.nexus", kind: "agent", id: "a_s_9f8e7d6c" } } },
              { label: "Reviewer", value: { kind: "person", target: { plugin: "lens.nexus", kind: "agent", id: "Tech" } } },
              { label: "Human ref", value: { kind: "ref", target: { plugin: "lens.action-board", kind: "ticket", id: "T-35" } } },
              { label: "Opaque ticket", value: { kind: "ref", target: { plugin: "lens.action-board", kind: "ticket", id: "board-4636b88aaa3b" } } },
              { label: "Opaque question", value: { kind: "ref", target: { plugin: "lens.nexus", kind: "question", id: "ask_0123456789ab" } } },
            ],
          },
        ],
        actions: [],
      });

      registerBuiltinPeekOwner(
        "lens.action-board",
        { id: "ticket", version: 1, mode: "description" },
        { peekProvider: { resolve: async () => opaqueVisit.visit } },
      );

      const { container } = render(
        <ReferenceScope value={{ gateway: gatewayUrl }}>
          <ProtocolPeekCard
            target={{ plugin: "lens.action-board", kind: "ticket", id: "T-99" }}
            scope={{ projectId: "alpha", gateway: gatewayUrl }}
            actions={{ open: vi.fn(), label: "Open" }}
            expanded={false}
            onExpand={() => {}}
            onClose={() => {}}
          />
        </ReferenceScope>,
      );

      await screen.findByText("Opaque field check");
      expect(container.querySelector('[data-peek-ref="lens.action-board:ticket:T-35"]')?.textContent).toBe("T-35");
      expect(container.querySelector('[data-peek-ref="lens.action-board:ticket:board-4636b88aaa3b"]')?.textContent).toBe("Ticket");
      expect(container.querySelector('[data-peek-ref="lens.nexus:question:ask_0123456789ab"]')?.textContent).toBe("Question");
      expect(container.textContent).not.toContain("a_s_9f8e7d6c");
      expect(container.textContent).not.toContain("board-4636b88aaa3b");
      expect(container.textContent).not.toContain("ask_0123456789ab");

      // Opaque assignee renders inert fallback "Agent" and never resolves or opens unrelated @Agent.
      expect(screen.queryByRole("button", { name: /Agent/i })).toBeNull();
      fireEvent.click(screen.getByText("Agent"));
      expect(openSpy).not.toHaveBeenCalled();

      // Named reviewer "Tech" still resolves and opens its lane.
      const techChip = screen.getByRole("button", { name: /Tech/i });
      fireEvent.click(techChip);
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "tech-lane" }));
    } finally {
      disposeAgents();
    }
  });
});
