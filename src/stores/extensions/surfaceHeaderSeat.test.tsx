// @vitest-environment jsdom
// C36 surface header seat: the instance-bound handle host, its commit-owned
// lifetime and isolation, and rendering THROUGH the auto-generated extension
// header fallback (docs/contracts/surface-header-descriptor.md).
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { StrictMode, type ComponentType } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExtensionSurfaceContribution,
  RegisteredExtension,
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderHandle,
  SurfaceHeaderInstance,
} from "@/ports";
import {
  createDefaultLayout,
  createIdFactory,
  resolvePaneContribution,
  type PaneContributionHeaderProps,
  type SurfaceInstance,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { serializeLayout } from "@/stores/workbench/layout/persistence";
import { Identicon } from "@/plugin/presentation/identicon";
import { registerBundledExtension } from "./extensionHost";
import { chooseExtensionTitleSeat } from "./ExtensionTitleSeat";
import "./extensionPaneContributions";

const Icon: ComponentType<{ className?: string }> = ({ className }) => (
  <svg data-icon="ext" className={className} />
);
const registered: RegisteredExtension[] = [];
afterEach(async () => {
  cleanup();
  while (registered.length > 0) await registered.pop()?.dispose();
});

// The auto-generated fallback header exactly as rendered at 8882dfb9
// (captured before this seat existed), for title "# Team <Leaders> & co".
const FALLBACK_TITLED =
  '<div class="u-row u-flex-1 u-min-w-0" style="height:100%;overflow:hidden"><div class="u-min-w-0 u-flex-1"></div><div class="lens-header-chip u-row u-min-w-0 u-shrink-0 u-gap-1" style="padding:0 var(--lens-space-2);border-radius:calc(var(--lens-radius-md) - 2px)" title="# Team &lt;Leaders&gt; &amp; co"><svg data-icon="ext" class="lens-shell-glyph-sm u-shrink-0"></svg><span class="u-truncate"># Team &lt;Leaders&gt; &amp; co</span></div></div>';
const FALLBACK_LABEL =
  '<div class="u-row u-flex-1 u-min-w-0" style="height:100%;overflow:hidden"><div class="u-min-w-0 u-flex-1"></div><div class="lens-header-chip u-row u-min-w-0 u-shrink-0 u-gap-1" style="padding:0 var(--lens-space-2);border-radius:calc(var(--lens-radius-md) - 2px)" title="Plain label"><svg data-icon="ext" class="lens-shell-glyph-sm u-shrink-0"></svg><span class="u-truncate">Plain label</span></div></div>';

type FakeHandle = {
  instance: SurfaceHeaderInstance;
  snapshot: SurfaceHeaderDescriptor | null;
  listeners: Set<() => void>;
  /** Every listener ever passed to subscribe, kept to fire late notifications. */
  captured: Array<() => void>;
  getSnapshotCalls: number;
  unsubscribed: number;
  disposed: number;
};

function fakeProvider(
  describe: (instance: SurfaceHeaderInstance) => SurfaceHeaderDescriptor | null,
  overrides: Partial<{
    factory: (instance: SurfaceHeaderInstance) => SurfaceHeaderHandle;
    getSnapshot: (handle: FakeHandle) => SurfaceHeaderDescriptor | null;
    subscribe: (handle: FakeHandle, listener: () => void) => () => void;
    unsubscribe: (handle: FakeHandle) => void;
    dispose: (handle: FakeHandle) => void;
  }> = {},
) {
  const handles: FakeHandle[] = [];
  const factory = vi.fn<SurfaceHeaderFactory>((instance) => {
    if (overrides.factory) return overrides.factory(instance);
    const handle: FakeHandle = {
      instance,
      snapshot: describe(instance),
      listeners: new Set(),
      captured: [],
      getSnapshotCalls: 0,
      unsubscribed: 0,
      disposed: 0,
    };
    handles.push(handle);
    return {
      getSnapshot: () => {
        handle.getSnapshotCalls += 1;
        return overrides.getSnapshot ? overrides.getSnapshot(handle) : handle.snapshot;
      },
      subscribe: (listener) => {
        if (overrides.subscribe) return overrides.subscribe(handle, listener);
        handle.listeners.add(listener);
        handle.captured.push(listener);
        return () => {
          handle.unsubscribed += 1;
          handle.listeners.delete(listener);
          overrides.unsubscribe?.(handle);
        };
      },
      dispose: () => {
        handle.disposed += 1;
        overrides.dispose?.(handle);
      },
    };
  });
  const set = (handle: FakeHandle, next: SurfaceHeaderDescriptor | null) => {
    act(() => {
      handle.snapshot = next;
      for (const listener of [...handle.listeners]) listener();
    });
  };
  const live = () => handles.filter((handle) => handle.disposed === 0);
  return { factory, handles, set, live };
}

let extensionCounter = 0;
function registerSurface(
  surface: Partial<ExtensionSurfaceContribution>,
): RegisteredExtension {
  extensionCounter += 1;
  const extension = registerBundledExtension(
    {
      id: `lens.c36.seat-${extensionCounter}`,
      name: "C36 Seat",
      description: "Header seat fixture",
      status: "installed",
      Icon,
    },
    (host) => {
      host.surfaces.register({
        id: "conversation",
        label: "Plain label",
        description: "Conversation surface",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        Render: () => <div />,
        ...surface,
      });
    },
    { source: "manifest" },
  );
  registered.push(extension);
  return extension;
}

function pane(
  extension: RegisteredExtension,
  surfaceId: string,
  extra: Partial<WorkbenchPane> = {},
): WorkbenchPane {
  return {
    ["active"]: true,
    chrome: "main",
    id: surfaceId,
    kind: "extension",
    slot: "main",
    title: "# Team <Leaders> & co",
    extensionId: extension.id,
    extensionSurfaceId: "conversation",
    surfaceId,
    ...extra,
  };
}

function headerFor(target: WorkbenchPane): ComponentType<PaneContributionHeaderProps> {
  const HeaderControls = resolvePaneContribution(target)?.HeaderControls;
  if (!HeaderControls) throw new Error("no synthesized HeaderControls");
  return HeaderControls;
}

function Header({ target, onParams }: { target: WorkbenchPane; onParams?: () => void }) {
  const HeaderControls = headerFor(target);
  return (
    <HeaderControls
      pane={target}
      paneId={target.id}
      slot="main"
      updatePaneParams={onParams ?? (() => {})}
    />
  );
}

/** The fallback as jsdom serializes it, from a non-participating surface. */
function mountedFallback(title = "# Team <Leaders> & co"): string {
  const plain = registerSurface({});
  const view = render(<Header target={pane(plain, "s-reference", { title })} />);
  const html = view.container.innerHTML;
  view.unmount();
  return html;
}

function chipText(container: HTMLElement): string {
  return container.querySelector(".lens-header-chip")?.textContent ?? "";
}

describe("C36 title seat precedence", () => {
  it("prefers explicit HeaderControls, then a declared descriptor, then the fallback", () => {
    const Explicit = () => null;
    const factory = () => ({ getSnapshot: () => null, subscribe: () => () => undefined });
    expect(chooseExtensionTitleSeat({ HeaderControls: Explicit, headerFactory: factory })).toBe("explicit");
    expect(chooseExtensionTitleSeat({ HeaderControls: Explicit })).toBe("explicit");
    expect(chooseExtensionTitleSeat({ headerFactory: factory })).toBe("descriptor");
    expect(chooseExtensionTitleSeat({})).toBe("fallback");
  });

  it("renders a non-participating surface byte for byte as before", () => {
    const extension = registerSurface({});
    const target = pane(extension, "s-plain");
    expect(renderToStaticMarkup(<Header target={target} />)).toBe(FALLBACK_TITLED);
    expect(renderToStaticMarkup(<Header target={{ ...target, title: "  " }} />)).toBe(FALLBACK_LABEL);
    // Mounted (effects run) it is the same element tree.
    const view = render(<Header target={target} />);
    expect(view.container.querySelector(".lens-header-chip")?.outerHTML).toContain('title="# Team <Leaders> &amp; co"');
  });

  it("keeps an explicit custom HeaderControls seat", () => {
    const extension = registerSurface({
      HeaderControls: ({ pane: current }) => <div data-explicit={current.id}>custom</div>,
    });
    const view = render(<Header target={pane(extension, "s-explicit")} />);
    expect(view.container.innerHTML).toBe('<div data-explicit="s-explicit">custom</div>');
  });

  it("renders exactly the fallback while a declared descriptor is absent", () => {
    const provider = fakeProvider(() => null);
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const view = render(<Header target={pane(extension, "s-absent")} />);
    expect(provider.factory).toHaveBeenCalledTimes(1);
    expect(view.container.innerHTML).toBe(mountedFallback());
  });

  it("never invokes the factory during render (an abandoned render creates nothing)", () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const markup = renderToStaticMarkup(<Header target={pane(extension, "s-ssr")} />);
    expect(provider.factory).not.toHaveBeenCalled();
    expect(markup).toBe(FALLBACK_TITLED);
  });
});

describe("C36 descriptor rendering through the fallback seat", () => {
  it("fills title, avatar, subtitle and status; avatar decorative, status labelled", () => {
    const provider = fakeProvider(() => ({
      title: "bravo",
      leading: { kind: "avatar", seed: "a_bravo" },
      subtitle: "claude",
      status: { tone: "positive", label: "online" },
    }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const view = render(<Header target={pane(extension, "s-full")} />);
    const chip = view.container.querySelector(".lens-header-chip") as HTMLElement;
    expect(chip.getAttribute("title")).toBe("bravo");
    expect(chip.querySelector('[data-icon="ext"]')).toBeNull();
    const avatar = chip.querySelector('[data-surface-header="avatar"]') as HTMLElement;
    expect(avatar.getAttribute("aria-hidden")).toBe("true");
    expect(avatar.innerHTML).toBe(
      renderToStaticMarkup(<Identicon seed="a_bravo" className="lens-shell-glyph-sm u-shrink-0" />),
    );
    expect(chip.querySelector('[data-surface-header="title"]')?.textContent).toBe("bravo");
    expect(chip.querySelector('[data-surface-header="subtitle"]')?.textContent).toBe("claude");
    const status = screen.getByRole("img", { name: "Status: online" });
    expect(status.closest('[data-surface-header="status"]')?.getAttribute("data-tone")).toBe("positive");
    expect(chip.querySelector('[data-surface-header="status"]')?.textContent).toBe("online");
  });

  it("draws an allowlisted glyph and falls back field by field", () => {
    const provider = fakeProvider((instance) =>
      instance.params.case === "glyph"
        ? { leading: { kind: "glyph", id: "terminal" } }
        : { subtitle: "only a subtitle" },
    );
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const glyph = render(<Header target={pane(extension, "s-glyph", { params: { case: "glyph" } })} />);
    const glyphChip = glyph.container.querySelector(".lens-header-chip") as HTMLElement;
    // No title: the existing instance title. Glyph leading replaces the logo.
    expect(glyphChip.querySelector('[data-surface-header="title"]')?.textContent).toBe("# Team <Leaders> & co");
    expect(glyphChip.querySelector('[data-icon="ext"]')).toBeNull();
    expect(glyphChip.querySelector('[data-surface-header-glyph="terminal"]')?.getAttribute("aria-hidden")).toBe("true");
    const sub = render(<Header target={pane(extension, "s-sub", { title: " ", params: { case: "sub" } })} />);
    const subChip = sub.container.querySelector(".lens-header-chip") as HTMLElement;
    // No title and a blank instance title: the surface label; no leading: the logo.
    expect(subChip.querySelector('[data-surface-header="title"]')?.textContent).toBe("Plain label");
    expect(subChip.querySelector('[data-icon="ext"]')).not.toBeNull();
    expect(subChip.querySelector('[data-surface-header="subtitle"]')?.textContent).toBe("only a subtitle");
  });

  it.each([
    ["an over-bound title", { title: "t".repeat(121) }],
    ["an over-bound subtitle", { subtitle: "s".repeat(81) }],
    ["an over-bound status label", { status: { tone: "neutral", label: "l".repeat(41) } }],
    ["an over-bound seed", { leading: { kind: "avatar", seed: "a".repeat(257) } }],
    ["an aggregate over 1 KiB", {
      title: "雪".repeat(120),
      subtitle: "雪".repeat(80),
      leading: { kind: "avatar", seed: "雪".repeat(256) },
    }],
    ["an unknown glyph id", { leading: { kind: "glyph", id: "rocket" } }],
    ["an extra field", { title: "bravo", html: "<b>bravo</b>" }],
    ["a malformed status", { status: "online" }],
  ])("treats %s as absent: exactly the fallback", (_label, raw) => {
    const provider = fakeProvider(() => raw as unknown as SurfaceHeaderDescriptor);
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const view = render(<Header target={pane(extension, "s-bad")} />);
    expect(view.container.innerHTML).toBe(mountedFallback());
  });

  it("updates when the provider notifies and keeps a stable snapshot otherwise", () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const view = render(<Header target={pane(extension, "s-live")} />);
    expect(chipText(view.container)).toBe("bravo");
    provider.set(provider.handles[0]!, { title: "robert" });
    expect(chipText(view.container)).toBe("robert");
    provider.set(provider.handles[0]!, null);
    expect(view.container.innerHTML).toBe(mountedFallback());
  });
});

describe("C36 instance-bound handle lifetime", () => {
  it("gives panes A and B of one surface their own descriptors, never each other's", () => {
    const provider = fakeProvider((instance) => ({ title: `who:${instance.params.target}` }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const a = render(<Header target={pane(extension, "s-a", { params: { target: "alice" } })} />);
    const b = render(<Header target={pane(extension, "s-b", { params: { target: "bravo" } })} />);
    expect(chipText(a.container)).toBe("who:alice");
    expect(chipText(b.container)).toBe("who:bravo");
    expect(provider.factory.mock.calls.map(([instance]) => instance)).toEqual([
      { surfaceInstanceId: "s-a", params: { target: "alice" } },
      { surfaceInstanceId: "s-b", params: { target: "bravo" } },
    ]);
    provider.set(provider.handles[0]!, { title: "alice renamed" });
    expect(chipText(a.container)).toBe("alice renamed");
    expect(chipText(b.container)).toBe("who:bravo");
  });

  it("passes a frozen string-only params snapshot", () => {
    const provider = fakeProvider(() => null);
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    render(<Header target={pane(extension, "s-params", { params: { target: "x", count: 2, flag: true } })} />);
    const instance = provider.factory.mock.calls[0]![0];
    expect(instance.params).toEqual({ target: "x" });
    expect(Object.isFrozen(instance)).toBe(true);
    expect(Object.isFrozen(instance.params)).toBe(true);
  });

  it("retires each generation exactly once on rapid retarget and fences late notifications", () => {
    const provider = fakeProvider((instance) => ({ title: `gen:${instance.params.target}` }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const view = render(<Header target={pane(extension, "s-r", { params: { target: "1" } })} />);
    view.rerender(<Header target={pane(extension, "s-r", { params: { target: "2" } })} />);
    view.rerender(<Header target={pane(extension, "s-r", { params: { target: "3" } })} />);
    expect(provider.factory).toHaveBeenCalledTimes(3);
    const [first, second, third] = provider.handles;
    expect([first!.unsubscribed, first!.disposed]).toEqual([1, 1]);
    expect([second!.unsubscribed, second!.disposed]).toEqual([1, 1]);
    expect([third!.unsubscribed, third!.disposed]).toEqual([0, 0]);
    expect(chipText(view.container)).toBe("gen:3");
    // A retired generation's late notification is ignored entirely.
    const reads = first!.getSnapshotCalls;
    act(() => {
      first!.snapshot = { title: "stale" };
      first!.captured[0]!();
    });
    expect(first!.getSnapshotCalls).toBe(reads);
    expect(chipText(view.container)).toBe("gen:3");
    // Same params again is still a NEW generation, not the retired one.
    view.rerender(<Header target={pane(extension, "s-r", { params: { target: "1" } })} />);
    expect(provider.factory).toHaveBeenCalledTimes(4);
    expect(chipText(view.container)).toBe("gen:1");
    view.unmount();
    expect(provider.handles.map((handle) => [handle.unsubscribed, handle.disposed])).toEqual([
      [1, 1], [1, 1], [1, 1], [1, 1],
    ]);
  });

  it("retires the inactive pane and creates a new generation when it is active again", () => {
    const provider = fakeProvider((instance) => ({ title: `pane:${instance.surfaceInstanceId}` }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    // The H0 seat renders the ACTIVE main pane: switching tabs swaps the pane.
    const view = render(<Header target={pane(extension, "s-one")} />);
    view.rerender(<Header target={pane(extension, "s-two")} />);
    expect(chipText(view.container)).toBe("pane:s-two");
    view.rerender(<Header target={pane(extension, "s-one")} />);
    expect(chipText(view.container)).toBe("pane:s-one");
    expect(provider.handles.map((handle) => [handle.instance.surfaceInstanceId, handle.disposed])).toEqual([
      ["s-one", 1], ["s-two", 1], ["s-one", 0],
    ]);
  });

  it("unsubscribes and disposes exactly once on unmount", () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const view = render(<Header target={pane(extension, "s-u")} />);
    view.unmount();
    expect([provider.handles[0]!.unsubscribed, provider.handles[0]!.disposed]).toEqual([1, 1]);
    expect(provider.factory).toHaveBeenCalledTimes(1);
  });

  it("keeps one live owner under StrictMode double invocation", () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const view = render(
      <StrictMode>
        <Header target={pane(extension, "s-strict")} />
      </StrictMode>,
    );
    expect(provider.live()).toHaveLength(1);
    expect(provider.handles.every((handle) => handle.disposed <= 1 && handle.unsubscribed <= 1)).toBe(true);
    expect(provider.live()[0]!.listeners.size).toBe(1);
    expect(chipText(view.container)).toBe("bravo");
    view.unmount();
    expect(provider.live()).toHaveLength(0);
    expect(provider.handles.every((handle) => handle.disposed === 1 && handle.unsubscribed === 1)).toBe(true);
  });

  it("shares one owner when the same pane is rendered twice in the chrome", () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const target = pane(extension, "s-twice");
    const first = render(<Header target={target} />);
    const second = render(<Header target={target} />);
    expect(provider.factory).toHaveBeenCalledTimes(1);
    expect(chipText(first.container)).toBe("bravo");
    expect(chipText(second.container)).toBe("bravo");
    first.unmount();
    expect(provider.handles[0]!.disposed).toBe(0);
    provider.set(provider.handles[0]!, { title: "still one owner" });
    expect(chipText(second.container)).toBe("still one owner");
    second.unmount();
    expect([provider.handles[0]!.unsubscribed, provider.handles[0]!.disposed]).toEqual([1, 1]);
  });

  function reRegister(extensionId: string, factory: SurfaceHeaderFactory): RegisteredExtension {
    // Same extension id: the registry REPLACES the previous registration.
    const again = registerBundledExtension(
      { id: extensionId, name: "C36 Seat", description: "again", status: "installed", Icon },
      (host) => host.surfaces.register({
        id: "conversation",
        label: "Plain label",
        description: "Conversation surface",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        header: "descriptor",
        headerFactory: factory,
        Render: () => <div />,
      }),
      { source: "manifest" },
    );
    registered.push(again);
    return again;
  }

  it("retires on registry removal with the seat still mounted and fences late notifications", async () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const target = pane(extension, "s-removed");
    // The chrome keeps rendering the seat it resolved; nothing re-resolves it.
    const Seat = headerFor(target);
    const view = render(<Seat pane={target} paneId={target.id} slot="main" />);
    expect(chipText(view.container)).toBe("bravo");
    const handle = provider.handles[0]!;
    // Real removal; the seat is NOT unmounted and no other UI event happens.
    await act(async () => {
      await registered.pop()!.dispose();
    });
    expect([handle.unsubscribed, handle.disposed]).toEqual([1, 1]);
    expect(chipText(view.container)).toBe("# Team <Leaders> & co");
    const reads = handle.getSnapshotCalls;
    act(() => {
      handle.snapshot = { title: "late removed provider" };
      handle.captured[0]!();
    });
    expect(handle.getSnapshotCalls).toBe(reads);
    expect(chipText(view.container)).toBe("# Team <Leaders> & co");
    // The stale seat never re-acquires the removed registration.
    const retargeted = { ...target, params: { target: "other" } };
    view.rerender(<Seat pane={retargeted} paneId={target.id} slot="main" />);
    expect(provider.factory).toHaveBeenCalledTimes(1);
    view.unmount();
    expect([handle.unsubscribed, handle.disposed]).toEqual([1, 1]);
  });

  it("retires on registry replacement and binds the replacement only through its own seat", () => {
    const first = fakeProvider(() => ({ title: "first registration" }));
    const extension = registerSurface({ header: "descriptor", headerFactory: first.factory });
    const target = pane(extension, "s-replaced");
    const stale = render(<Header target={target} />);
    expect(chipText(stale.container)).toBe("first registration");
    const second = fakeProvider(() => ({ title: "second registration" }));
    act(() => {
      reRegister(extension.id, second.factory);
    });
    expect([first.handles[0]!.unsubscribed, first.handles[0]!.disposed]).toEqual([1, 1]);
    expect(chipText(stale.container)).toBe("# Team <Leaders> & co");
    act(() => first.handles[0]!.captured[0]!());
    expect(chipText(stale.container)).toBe("# Team <Leaders> & co");
    const fresh = render(<Header target={target} />);
    expect(chipText(fresh.container)).toBe("second registration");
    expect(second.factory).toHaveBeenCalledTimes(1);
  });

  it("retires on replacement even when the SAME contribution object is registered again", () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    let contribution: ExtensionSurfaceContribution | null = null;
    const extension = registerBundledExtension(
      { id: "lens.c36.same-object", name: "C36 Seat", description: "d", status: "installed", Icon },
      (host) => {
        contribution = {
          id: "conversation",
          label: "Plain label",
          description: "Conversation surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          header: "descriptor",
          headerFactory: provider.factory,
          Render: () => <div />,
        };
        host.surfaces.register(contribution);
      },
      { source: "manifest" },
    );
    registered.push(extension);
    const target = pane(extension, "s-same-object");
    const stale = render(<Header target={target} />);
    expect(chipText(stale.container)).toBe("bravo");
    act(() => {
      registered.push(registerBundledExtension(
        { id: extension.id, name: "C36 Seat", description: "again", status: "installed", Icon },
        (host) => host.surfaces.register(contribution!),
        { source: "manifest" },
      ));
    });
    expect([provider.handles[0]!.unsubscribed, provider.handles[0]!.disposed]).toEqual([1, 1]);
    expect(chipText(stale.container)).toBe("# Team <Leaders> & co");
    const fresh = render(<Header target={target} />);
    expect(chipText(fresh.container)).toBe("bravo");
    expect(provider.factory).toHaveBeenCalledTimes(2);
    expect(provider.live()).toHaveLength(1);
    act(() => provider.handles[0]!.captured[0]!());
    expect(chipText(stale.container)).toBe("# Team <Leaders> & co");
  });

  it.each(["factory", "subscribe"] as const)(
    "cleans up exactly once when the registration retires during %s",
    (stage) => {
      let extension: RegisteredExtension | null = null;
      const dispose = vi.fn();
      const unsubscribe = vi.fn();
      let subscribed = 0;
      const factory: SurfaceHeaderFactory = () => {
        if (stage === "factory") void extension!.dispose();
        return {
          getSnapshot: () => ({ title: "unregistered" }),
          subscribe: () => {
            subscribed += 1;
            if (stage === "subscribe") void extension!.dispose();
            return unsubscribe;
          },
          dispose,
        };
      };
      extension = registerSurface({ header: "descriptor", headerFactory: factory });
      const view = render(<Header target={pane(extension, `s-retire-${stage}`)} />);
      expect(chipText(view.container)).toBe("# Team <Leaders> & co");
      // Retired before acquisition finished: the late handle is never adopted.
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(subscribed).toBe(stage === "factory" ? 0 : 1);
      expect(unsubscribe).toHaveBeenCalledTimes(subscribed);
      view.unmount();
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(unsubscribe).toHaveBeenCalledTimes(subscribed);
    },
  );

  it.each(["getSnapshot getter", "subscribe getter", "dispose getter", "getSnapshot call", "descriptor field getter"] as const)(
    "never adopts anything after the registration retires during a provider %s",
    (stage) => {
      let extension: RegisteredExtension | null = null;
      const retireNow = () => void extension!.dispose();
      const dispose = vi.fn();
      const unsubscribe = vi.fn();
      const subscribe = vi.fn(() => unsubscribe);
      const descriptor = stage === "descriptor field getter"
        ? Object.defineProperty({}, "title", { enumerable: true, get() { retireNow(); return "late title"; } })
        : { title: "late title" };
      const getSnapshot = () => {
        if (stage === "getSnapshot call") retireNow();
        return descriptor;
      };
      const factory: SurfaceHeaderFactory = () => ({
        get getSnapshot() {
          if (stage === "getSnapshot getter") retireNow();
          return getSnapshot;
        },
        get subscribe() {
          if (stage === "subscribe getter") retireNow();
          return subscribe;
        },
        get dispose() {
          if (stage === "dispose getter") retireNow();
          return dispose;
        },
      }) as unknown as SurfaceHeaderHandle;
      extension = registerSurface({ header: "descriptor", headerFactory: factory });
      const view = render(<Header target={pane(extension, `s-step-${stage.replace(/ /g, "-")}`)} />);
      expect(chipText(view.container)).toBe("# Team <Leaders> & co");
      expect(dispose).toHaveBeenCalledTimes(1);
      // Retired while reading the handle: no subscription at all.
      expect(subscribe).toHaveBeenCalledTimes(stage.endsWith("getter") && stage !== "descriptor field getter" ? 0 : 1);
      expect(unsubscribe).toHaveBeenCalledTimes(subscribe.mock.calls.length);
      view.unmount();
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(unsubscribe).toHaveBeenCalledTimes(subscribe.mock.calls.length);
    },
  );

  it("reads the seat's contribution fields once at build, not on every render", () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    const reads = { header: 0, headerFactory: 0, HeaderControls: 0 };
    const contribution = {
      id: "conversation",
      label: "Plain label",
      description: "Conversation surface",
      preferredChrome: "main",
      preferredSlot: "main",
      headerInset: "offset",
      Render: () => <div />,
      get header() { reads.header += 1; return "descriptor" as const; },
      get headerFactory() { reads.headerFactory += 1; return provider.factory; },
      get HeaderControls() { reads.HeaderControls += 1; return undefined; },
    } as unknown as ExtensionSurfaceContribution;
    const extension = registerBundledExtension(
      { id: "lens.c36.getter-contribution", name: "C36 Seat", description: "d", status: "installed", Icon },
      (host) => host.surfaces.register(contribution),
      { source: "manifest" },
    );
    registered.push(extension);
    // The registration gate read each field exactly once.
    expect(reads).toEqual({ header: 1, headerFactory: 1, HeaderControls: 1 });
    const target = pane(extension, "s-getter-contribution");
    const view = render(<Header target={target} />);
    const afterBuild = { ...reads };
    view.rerender(<Header target={{ ...target, title: "again" }} />);
    view.rerender(<Header target={{ ...target, title: "and again" }} />);
    expect(reads).toEqual(afterBuild);
    expect(chipText(view.container)).toBe("bravo");
  });

  it("retires on replacement even when the SAME factory is registered again", () => {
    const provider = fakeProvider(() => ({ title: "bravo" }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const target = pane(extension, "s-same-factory");
    const stale = render(<Header target={target} />);
    act(() => {
      reRegister(extension.id, provider.factory);
    });
    expect([provider.handles[0]!.unsubscribed, provider.handles[0]!.disposed]).toEqual([1, 1]);
    expect(chipText(stale.container)).toBe("# Team <Leaders> & co");
    const fresh = render(<Header target={target} />);
    expect(provider.factory).toHaveBeenCalledTimes(2);
    expect(chipText(fresh.container)).toBe("bravo");
  });

  it("contains a synchronous notification followed by a subscribe throw", () => {
    const provider = fakeProvider(() => ({ title: "must disappear" }), {
      subscribe: (handle, listener) => {
        handle.captured.push(listener);
        listener();
        throw new Error("subscribe failed");
      },
    });
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const view = render(<Header target={pane(extension, "s-sync-throw")} />);
    expect(view.container.innerHTML).toBe(mountedFallback());
    act(() => provider.handles[0]!.captured[0]!());
    expect(view.container.innerHTML).toBe(mountedFallback());
    view.unmount();
    expect(provider.handles[0]!.disposed).toBe(1);
  });
});

describe("C36 isolation", () => {
  const healthy = () => fakeProvider((instance) => ({ title: `ok:${instance.surfaceInstanceId}` }));

  function renderPair(factory: SurfaceHeaderFactory) {
    const broken = registerSurface({ header: "descriptor", headerFactory: factory });
    const good = healthy();
    const sibling = registerSurface({ header: "descriptor", headerFactory: good.factory });
    const brokenView = render(<Header target={pane(broken, "s-broken")} />);
    const goodView = render(<Header target={pane(sibling, "s-good")} />);
    return { brokenView, goodView, good };
  }

  it("a throwing factory shows the fallback; other panes are unaffected", () => {
    const { brokenView, goodView } = renderPair(() => {
      throw new Error("factory boom");
    });
    expect(brokenView.container.innerHTML).toBe(mountedFallback());
    expect(chipText(goodView.container)).toBe("ok:s-good");
  });

  it("a throwing getSnapshot shows the fallback; other panes are unaffected", () => {
    const provider = fakeProvider(() => ({ title: "x" }), {
      getSnapshot: () => {
        throw new Error("snapshot boom");
      },
    });
    const { brokenView, goodView } = renderPair(provider.factory);
    expect(brokenView.container.innerHTML).toBe(mountedFallback());
    expect(chipText(goodView.container)).toBe("ok:s-good");
    // A later notification that still throws stays contained.
    act(() => provider.handles[0]!.captured[0]!());
    expect(brokenView.container.innerHTML).toBe(mountedFallback());
  });

  it("a throwing subscribe shows the fallback and still disposes once", () => {
    const provider = fakeProvider(() => ({ title: "x" }), {
      subscribe: () => {
        throw new Error("subscribe boom");
      },
    });
    const { brokenView, goodView } = renderPair(provider.factory);
    expect(brokenView.container.innerHTML).toBe(mountedFallback());
    expect(chipText(goodView.container)).toBe("ok:s-good");
    brokenView.unmount();
    expect(provider.handles[0]!.disposed).toBe(1);
  });

  it("a throwing unsubscribe or dispose cannot break the retire or a sibling", () => {
    const provider = fakeProvider((instance) => ({ title: `gen:${instance.params.target}` }), {
      unsubscribe: () => {
        throw new Error("unsubscribe boom");
      },
      dispose: () => {
        throw new Error("dispose boom");
      },
    });
    const broken = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const good = healthy();
    const sibling = registerSurface({ header: "descriptor", headerFactory: good.factory });
    const view = render(<Header target={pane(broken, "s-throwy", { params: { target: "1" } })} />);
    const goodView = render(<Header target={pane(sibling, "s-good")} />);
    view.rerender(<Header target={pane(broken, "s-throwy", { params: { target: "2" } })} />);
    expect(chipText(view.container)).toBe("gen:2");
    expect([provider.handles[0]!.unsubscribed, provider.handles[0]!.disposed]).toEqual([1, 1]);
    view.unmount();
    expect([provider.handles[1]!.unsubscribed, provider.handles[1]!.disposed]).toEqual([1, 1]);
    expect(chipText(goodView.container)).toBe("ok:s-good");
  });

  it("a malformed handle is absent", () => {
    const { brokenView, goodView } = renderPair(
      () => ({ getSnapshot: "nope" }) as unknown as SurfaceHeaderHandle,
    );
    expect(brokenView.container.innerHTML).toBe(mountedFallback());
    expect(chipText(goodView.container)).toBe("ok:s-good");
  });
});

describe("C36 registration gate", () => {
  const factory = () => ({ getSnapshot: () => null, subscribe: () => () => undefined });

  it("rejects explicit HeaderControls together with a descriptor", () => {
    expect(() =>
      registerSurface({ header: "descriptor", headerFactory: factory, HeaderControls: () => null }),
    ).toThrow(/both an explicit HeaderControls title seat and a header descriptor/);
  });

  it("rejects a declaration without a factory", () => {
    expect(() => registerSurface({ header: "descriptor" })).toThrow(/supplies no headerFactory/);
  });

  it("rejects an undeclared factory", () => {
    expect(() => registerSurface({ headerFactory: factory })).toThrow(
      /headerFactory without declaring header "descriptor"/,
    );
  });
});

describe("C36 presentation state stays out of layout", () => {
  it("writes nothing to the layout or surface params", () => {
    const provider = fakeProvider(() => ({
      title: "descriptor-only-title",
      subtitle: "descriptor-only-subtitle",
      leading: { kind: "avatar", seed: "descriptor-only-seed" },
      status: { tone: "positive", label: "descriptor-only-status" },
    }));
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    const surface: SurfaceInstance = {
      id: "s-layout",
      kind: "extension",
      title: "Stored title",
      closePolicy: "close-leaf",
      regionAffinity: "main",
      extensionId: extension.id,
      extensionSurfaceId: "conversation",
      params: { target: "bravo" },
    };
    const base = createDefaultLayout(createIdFactory());
    const layout = { ...base, surfaces: { ...base.surfaces, [surface.id]: surface } };
    const before = serializeLayout(layout);
    const updatePaneParams = vi.fn();
    const view = render(<Header target={surfaceToPane(surface, true)} onParams={updatePaneParams} />);
    expect(chipText(view.container)).toContain("descriptor-only-title");
    expect(updatePaneParams).not.toHaveBeenCalled();
    const after = serializeLayout(layout);
    expect(after).toBe(before);
    expect(after).not.toContain("descriptor-only");
    expect(surface.title).toBe("Stored title");
    expect(surface.params).toEqual({ target: "bravo" });
  });
});

describe("C36 status tone colours resolve to shipped theme tokens", () => {
  // The two theme scopes of the shipped foundation: dark is :root, light is
  // :root plus its [data-theme="light"] overrides.
  function themeTokens(): Record<"dark" | "light", Map<string, string>> {
    const css = readFileSync(
      resolvePath(process.cwd(), "src/ui/design/foundations/tokens.css"),
      "utf8",
    );
    const scopeTokens = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      if (start < 0) throw new Error(`missing ${selector}`);
      const body = css.slice(start, css.indexOf("\n  }", start));
      return new Map(
        [...body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]),
      );
    };
    const dark = scopeTokens(":root");
    const light = new Map([...dark, ...scopeTokens(':root[data-theme="light"]')]);
    return { dark, light };
  }

  it.each(["neutral", "positive", "warning", "danger"] as const)(
    "the %s dot colour is a token defined in light and dark",
    (tone) => {
      const provider = fakeProvider(() => ({ title: "t", status: { tone, label: tone } }));
      const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
      const view = render(<Header target={pane(extension, `s-tone-${tone}`)} />);
      const dot = screen.getByRole("img", { name: `Status: ${tone}` });
      const value = dot.style.background || dot.style.backgroundColor;
      const token = /^var\((--[a-z0-9-]+)\)$/.exec(value)?.[1];
      expect(token, `background ${value}`).toBeDefined();
      const themes = themeTokens();
      expect(themes.dark.get(token!), `${token} in dark`).toBeTruthy();
      expect(themes.light.get(token!), `${token} in light`).toBeTruthy();
      view.unmount();
    },
  );
});

describe("C36 Amendment 1: subtitle mark in the header", () => {
  const ONLINE = { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } as const;
  const OFFLINE = { id: "codex", label: "Codex, offline", tooltip: "Offline", emphasis: "muted" } as const;

  function renderDescriptor(descriptor: Record<string, unknown>, id: string) {
    const provider = fakeProvider(() => descriptor as SurfaceHeaderDescriptor);
    const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
    return { view: render(<Header target={pane(extension, id)} />), provider };
  }

  it("replaces the subtitle text with the drawn mark: no duplicated harness text", () => {
    const { view } = renderDescriptor({ title: "bravo", subtitle: "codex", subtitleMark: ONLINE }, "s-mark-known");
    const chip = view.container.querySelector(".lens-header-chip") as HTMLElement;
    expect(chip.querySelector('[data-surface-header="subtitle"]')).toBeNull();
    const mark = screen.getByRole("img", { name: "Codex, online" });
    expect(mark.closest('[data-surface-header="subtitle-mark"]')).not.toBeNull();
    expect(mark.querySelector("svg")).not.toBeNull();
    expect(chip.textContent).toBe("bravo");
  });

  it("shows the subtitle text for an unknown mark id, with the same name and tooltip", async () => {
    const { view } = renderDescriptor({ title: "bravo", subtitle: "codex", subtitleMark: { ...ONLINE, id: "codex:gpt-5" } }, "s-mark-unknown");
    const mark = screen.getByRole("img", { name: "Codex, online" });
    expect(mark.querySelector("svg")).toBeNull();
    expect(view.container.querySelector(".lens-header-chip")?.textContent).toBe("bobcodex");
    act(() => mark.focus());
    expect((await screen.findByRole("tooltip")).textContent).toBe("Online");
  });

  it("keeps the plain subtitle when the mark is malformed, without discarding the header", () => {
    const { view } = renderDescriptor({ title: "bravo", subtitle: "codex", subtitleMark: { ...ONLINE, src: "x" } }, "s-mark-bad");
    expect(view.container.querySelector('[data-surface-header="title"]')?.textContent).toBe("bravo");
    expect(view.container.querySelector('[data-surface-header="subtitle"]')?.textContent).toBe("codex");
    expect(screen.queryByRole("img", { name: "Codex, online" })).toBeNull();
  });

  it("is a keyboard tab stop whose focus shows the tooltip; never a button", async () => {
    renderDescriptor({ title: "bravo", subtitle: "codex", subtitleMark: OFFLINE }, "s-mark-focus");
    const mark = screen.getByRole("img", { name: "Codex, offline" });
    expect(mark.getAttribute("tabindex")).toBe("0");
    expect(document.querySelector(".lens-header-chip button")).toBeNull();
    act(() => mark.focus());
    expect((await screen.findByRole("tooltip")).textContent).toBe("Offline");
  });

  it("draws normal and muted emphasis without touching the title's contrast", () => {
    renderDescriptor({ title: "bravo", subtitle: "codex", subtitleMark: ONLINE }, "s-mark-normal");
    renderDescriptor({ title: "atlas", subtitle: "codex", subtitleMark: OFFLINE }, "s-mark-muted");
    const normal = screen.getByRole("img", { name: "Codex, online" });
    const muted = screen.getByRole("img", { name: "Codex, offline" });
    expect(normal.getAttribute("data-emphasis")).toBe("normal");
    expect(normal.style.filter).toBe("");
    expect(muted.getAttribute("data-emphasis")).toBe("muted");
    expect(muted.style.filter).toBe("grayscale(1)");
    expect(muted.style.opacity).toBe("var(--lens-mark-muted-opacity)");
    for (const title of document.querySelectorAll('[data-surface-header="title"]')) {
      expect((title as HTMLElement).getAttribute("style")).toBeNull();
    }
  });

  it("adds no core rule hiding a provider's status beside a mark", () => {
    renderDescriptor({ title: "bravo", subtitle: "codex", subtitleMark: ONLINE, status: { tone: "positive", label: "online" } }, "s-mark-status");
    expect(screen.getByRole("img", { name: "Status: online" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Codex, online" })).toBeTruthy();
  });
});

it("renders verified avatars on inactive tabs and restores the fallback when their identity is lost", () => {
  const provider = fakeProvider(instance => ({
    leading: { kind: "avatar", seed: instance.params.agentId! },
  }));
  const extension = registerSurface({ header: "descriptor", headerFactory: provider.factory });
  const tab = pane(extension, "inactive", { active: false, params: { agentId: "agent-a" } });
  const Mark = resolvePaneContribution(tab)!.TabMark!;
  const view = render(<Mark pane={tab} fallback={<Icon />} />);
  expect(view.container.innerHTML).toBe(
    renderToStaticMarkup(<Identicon seed="agent-a" className="lens-pane-tab-avatar u-shrink-0" />),
  );
  provider.set(provider.live()[0]!, null);
  expect(view.container.querySelector('[data-icon="ext"]')).toBeTruthy();
  view.rerender(<Mark pane={{ ...tab, params: { agentId: "agent-b" } }} fallback={<Icon />} />);
  expect(view.container.innerHTML).toBe(
    renderToStaticMarkup(<Identicon seed="agent-b" className="lens-pane-tab-avatar u-shrink-0" />),
  );
});
