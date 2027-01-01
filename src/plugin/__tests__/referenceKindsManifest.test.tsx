// @vitest-environment jsdom
// Declared reference kinds (the Nexus native links): a plugin
// declares `contributes.referenceKinds` (a host grammar and the surface it
// opens) and binds an owner for each with `ctx.references.bind`. The host
// registers the kind while that activation is current, opens only the
// declared surface with the params the owner confirms, and unbinds it when
// the plugin is deactivated: plain text again, no stale opener.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  listRegisteredExtensions,
  setRegisteredExtensionDisabled,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import {
  hasScopedChannelPeekSession,
  isScopedReferenceKind,
  openScopedChannelPeekSession,
  openScopedReference,
  referenceFor,
  resolveScopedReference,
  type ChannelPeekSession,
  type ReferenceScope as ReferenceScopeValue,
} from "@/ui/features/references/references";
import { ReferenceScope, ReferenceText } from "@/ui/features/references/ReferenceLink";
import { loadManifests } from "../loadManifests";
import { __resetPluginActivations, registerManifestPlugins } from "../registerManifestPlugins";
import { bindProjectIntegrationSideOpener } from "../projectIntegrationSideOpen";
import type { LensPlugin } from "../plugin";
import type { PluginContext } from "../context";

// Resolve the real lazy renderer before hover can start overlapping module loads.
beforeAll(async () => {
  await import("@/ui/features/chat/rendering/StreamdownMarkdown");
}, 30_000);

const PLUGIN_ID = "lens.testrefs";
const KIND = `${PLUGIN_ID}/agent`;

function manifest(referenceKinds: unknown[]): Record<string, unknown> {
  return {
    id: PLUGIN_ID,
    name: "Test references",
    version: "0.0.1",
    contributes: {
      surfaces: [{ id: "conversation", label: "Conversation", slot: "main", chrome: "main", headerInset: "offset" }],
      commands: [{ id: "start", title: "Start" }],
      referenceKinds,
    },
    capabilities: [],
  };
}

const AGENT = { id: "agent", title: "Agent", grammar: "at-name", surface: "conversation" };

type References = {
  bind(id: string, provider: {
    index(scope: { gateway?: string }): ReadonlyMap<string, { id: string; label: string }> | null;
    confirm(token: string, entry: { id: string; label: string }): Readonly<Record<string, unknown>> | null;
  }): void;
};
const refs = (ctx: PluginContext) => (ctx as unknown as { references: References }).references;

function plugin(bind: (ctx: PluginContext) => void): LensPlugin {
  return {
    activate(ctx) {
      ctx.surfaces.bind("conversation", () => null);
      ctx.commands.bind("start", () => {});
      bind(ctx);
    },
  };
}

async function activate(raw: Record<string, unknown>, lensPlugin: LensPlugin) {
  const result = registerManifestPlugins({
    manifests: loadManifests(() => [{ folder: PLUGIN_ID, raw }]),
    entries: { [PLUGIN_ID]: async () => ({ default: lensPlugin }) },
  });
  expect(result.failed).toEqual([]);
  const extension = listRegisteredExtensions().find((item) => item.id === PLUGIN_ID)!;
  await extension.commands[0]!.run({});
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const opens: unknown[] = [];
const onOpen = (event: Event) => {
  const detail = (event as CustomEvent).detail as { handled?: boolean };
  opens.push({ ...detail, handled: undefined });
  detail.handled = true;
};

beforeEach(() => {
  __resetPluginActivations();
  opens.length = 0;
  window.addEventListener("lens:plugin-nav-open-surface", onOpen);
});
afterEach(async () => {
  cleanup();
  setRegisteredExtensionDisabled(PLUGIN_ID, false);
  window.removeEventListener("lens:plugin-nav-open-surface", onOpen);
  for (const extension of listRegisteredExtensions()) {
    if (extension.id === PLUGIN_ID) await unregisterExtension(extension.id);
  }
});

const owner = (confirm: References["bind"] extends (id: string, p: infer P) => void ? P extends { confirm: infer C } ? C : never : never) => ({
  index: (scope: { gateway?: string }) => (scope.gateway === "http://g" ? new Map([["triage", { id: "a_triage", label: "triage" }]]) : null),
  confirm,
});

describe("declared reference kinds", () => {
  it("registers a bound kind while its activation is current and opens only the declared surface", async () => {
    await activate(manifest([AGENT]), plugin((ctx) => refs(ctx).bind("agent", owner(() => ({ target: "triage", agentId: "a_triage" })))));
    expect(isScopedReferenceKind(KIND)).toBe(true);
    const ref = referenceFor("@triage")!;
    expect(ref.kind).toBe(KIND);
    const scope = { gateway: "http://g" };
    const entry = resolveScopedReference(ref, scope)!;
    expect(entry).toEqual({ id: "a_triage", label: "triage" });
    expect(openScopedReference(ref, entry, scope)).toBe(true);
    expect(opens).toEqual([expect.objectContaining({
      extensionId: PLUGIN_ID, surfaceId: "conversation", params: { target: "triage", agentId: "a_triage" },
    })]);
  });

  it("hands an owner only its own lookup-only agent links, and never a project id with them", async () => {
    const seen: unknown[] = [];
    await activate(manifest([AGENT]), plugin((ctx) => refs(ctx).bind("agent", {
      index: (scope: unknown) => { seen.push(scope); return null; },
      confirm: () => null,
    })));
    const ref = referenceFor("@triage")!;
    resolveScopedReference(ref, {
      agentLinks: {
        projectId: "p1",
        links: [
          { provider: PLUGIN_ID, kind: "nexus-agent", source: "http://g", targetId: "a_triage" },
          { provider: "lens.other", kind: "nexus-agent", source: "http://g", targetId: "a_foreign" },
        ],
      },
    });
    expect(seen.at(-1)).toEqual({
      agentLinks: { projectId: "p1", links: [{ provider: PLUGIN_ID, kind: "nexus-agent", source: "http://g", targetId: "a_triage" }] },
    });
  });

  it("refuses params that are not plain values, and opens nothing", async () => {
    await activate(manifest([AGENT]), plugin((ctx) => refs(ctx).bind("agent", owner(() => ({ target: { nested: true } })))));
    const ref = referenceFor("@triage")!;
    const scope = { gateway: "http://g" };
    expect(openScopedReference(ref, resolveScopedReference(ref, scope)!, scope)).toBe(false);
    expect(opens).toEqual([]);
  });

  it("rejects a side chat outside the reference's declared surface or resolver ownership", async () => {
    const side = { id: "chat", label: "Chat", slot: "right", chrome: "inspector", restorableParams: ["mode"] };
    const raw = manifest([{ ...AGENT, surface: side.id }]);
    (raw.contributes as { surfaces: unknown[] }).surfaces.push(side);
    raw.capabilities = ["kernel:chat-plane"];
    const target = {
      extensionId: PLUGIN_ID, surfaceId: side.id, params: { mode: "session" },
      chatBinding: { resolverId: `${PLUGIN_ID}.chat`, target: { id: "triage" } },
    };
    let sideChat: unknown = target;
    await activate(raw, plugin(ctx => {
      ctx.surfaces.bind(side.id, () => null);
      ctx.chatPlane!.registerResolver({ id: target.chatBinding.resolverId, resolve: () => null });
      refs(ctx).bind("agent", owner(() => ({ sideChat })));
    }));
    const ref = referenceFor("@triage")!;
    const scope = { gateway: "http://g" };
    const entry = resolveScopedReference(ref, scope)!;
    const open = vi.fn(() => ({ status: "opened" as const, surfaceId: "tab" }));
    const unbind = bindProjectIntegrationSideOpener(open);
    try {
      for (const invalid of [
        { ...target, chatBinding: { ...target.chatBinding, resolverId: "lens.other.chat" } },
        { ...target, extensionId: "lens.other" },
        { ...target, surfaceId: "conversation" },
        { ...target, params: { undeclared: "no" } },
      ]) {
        sideChat = invalid;
        expect(openScopedReference(ref, entry, scope)).toBe(false);
        expect(openScopedReference(ref, entry, scope, "main")).toBe(false);
      }
      expect(open).not.toHaveBeenCalled();
      expect(opens).toEqual([]);
      sideChat = target;
      expect(openScopedReference(ref, entry, scope)).toBe(true);
      expect(open).toHaveBeenCalledOnce();
    } finally {
      unbind();
    }
  });

  // Reviewer hold R1: one owner whose cleanup throws must not keep any kind bound.
  it("unbinds every kind even when an owner's unsubscribe throws", async () => {
    const CHANNEL = { id: "channel", title: "Channel", grammar: "hash-name", surface: "conversation" };
    await activate(manifest([AGENT, CHANNEL]), plugin((ctx) => {
      const r = refs(ctx) as unknown as { bind(id: string, owner: Record<string, unknown>): void };
      r.bind("agent", { ...owner(() => null), subscribe: () => () => { throw new Error("cleanup failed"); } });
      r.bind("channel", { ...owner(() => null), subscribe: () => () => { throw new Error("cleanup failed"); } });
    }));
    expect(isScopedReferenceKind(KIND)).toBe(true);
    expect(isScopedReferenceKind(`${PLUGIN_ID}/channel`)).toBe(true);
    await unregisterExtension(PLUGIN_ID);
    expect(isScopedReferenceKind(KIND)).toBe(false);
    expect(isScopedReferenceKind(`${PLUGIN_ID}/channel`)).toBe(false);
    expect(referenceFor("@triage")).toBeNull();
    expect(referenceFor("#lens")).toBeNull();
  });

  it("is plain text again once the plugin is unregistered", async () => {
    await activate(manifest([AGENT]), plugin((ctx) => refs(ctx).bind("agent", owner(() => ({ target: "triage" })))));
    const ref = referenceFor("@triage")!;
    const scope = { gateway: "http://g" };
    const entry = resolveScopedReference(ref, scope)!;
    await unregisterExtension(PLUGIN_ID);
    expect(isScopedReferenceKind(KIND)).toBe(false);
    expect(referenceFor("@triage")).toBeNull();
    expect(openScopedReference(ref, entry, scope)).toBe(false);
    expect(opens).toEqual([]);
  });

  it("binding an undeclared kind, or leaving a declared one unbound, fails activation", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await activate(manifest([AGENT]), plugin((ctx) => refs(ctx).bind("channel", owner(() => null))));
      expect(isScopedReferenceKind(KIND)).toBe(false);
      expect(isScopedReferenceKind(`${PLUGIN_ID}/channel`)).toBe(false);
      const message = errors.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n");
      expect(message).toContain('references.bind("channel")');
      expect(message).toContain('reference kind "agent" is declared');
    } finally {
      errors.mockRestore();
    }
  });

  it("forwards openChannelPeekSession through registerManifestPlugins with own-scope filtering, mounted reply box, and disabled/replaced negatives", async () => {
    const CHANNEL = { id: "channel", title: "Channel", grammar: "hash-name", surface: "conversation" };
    const seenScopes: ReferenceScopeValue[] = [];
    const sent: string[] = [];
    const createSession = (): ChannelPeekSession => {
      const snapshot = {
        name: "Nexus",
        members: 3,
        messages: [{ from: "peer", when: 1000, text: "Channel ready" }],
        canSend: true,
        cannotSendReason: null,
        send: async (text: string) => { sent.push(text); },
      };
      return {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        setExpanded: () => {},
      };
    };
    const bindChannel = (label: string) =>
      plugin((ctx) => {
        const r = refs(ctx) as unknown as { bind(id: string, provider: Record<string, unknown>): void };
        r.bind("channel", {
          index: (scope: ReferenceScopeValue) =>
            scope.gateway === "http://g" ? new Map([["Nexus", { id: "ch_nexus", label }]]) : null,
          confirm: () => ({ target: "Nexus" }),
          openChannelPeekSession: (_token: string, _entry: unknown, scope: ReferenceScopeValue) => {
            seenScopes.push(scope);
            return createSession();
          },
        });
      });

    await activate(manifest([CHANNEL]), bindChannel("Nexus"));
    const ref = referenceFor("#Nexus")!;
    expect(ref.kind).toBe(`${PLUGIN_ID}/channel`);
    expect(hasScopedChannelPeekSession(ref)).toBe(true);

    const mixedScope: ReferenceScopeValue = {
      gateway: "http://g",
      links: [
        { provider: PLUGIN_ID, kind: "nexus", id: "own" } as never,
        { provider: "lens.other", kind: "other", id: "foreign" } as never,
      ],
    };
    const entry = resolveScopedReference(ref, mixedScope)!;
    const session = openScopedChannelPeekSession(ref, entry, mixedScope);
    expect(session).not.toBeNull();
    expect(seenScopes.at(-1)?.links).toEqual([{ provider: PLUGIN_ID, kind: "nexus", id: "own" }]);

    // Mounted control: hovering #Nexus renders the live ChannelPeekCard with reply input.
    render(
      <ReferenceScope value={mixedScope}>
        <ReferenceText text="Discuss in #Nexus" />
      </ReferenceScope>,
    );
    const chip = document.querySelector<HTMLElement>(".lens-refchip--channel")!;
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerMove(chip, { pointerType: "mouse" });
    const textbox = await screen.findByRole("textbox", { name: "Message #Nexus" }, { timeout: 2000 });
    fireEvent.change(textbox, { target: { value: "Hello from manifest door" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(sent).toEqual(["Hello from manifest door"]));

    // Disabled plugin negative: channel peek session refuses to open.
    setRegisteredExtensionDisabled(PLUGIN_ID, true);
    expect(openScopedChannelPeekSession(ref, entry, mixedScope)).toBeNull();
    setRegisteredExtensionDisabled(PLUGIN_ID, false);
    expect(openScopedChannelPeekSession(ref, entry, mixedScope)).not.toBeNull();

    // Replaced/unregistered activation negative: channel peek session refuses to open.
    await unregisterExtension(PLUGIN_ID);
    expect(hasScopedChannelPeekSession(ref)).toBe(false);
    expect(openScopedChannelPeekSession(ref, entry, mixedScope)).toBeNull();
  });
});
