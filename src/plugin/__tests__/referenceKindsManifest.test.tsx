// @vitest-environment jsdom
// Declared reference kinds (Owner 2026-11-25, the Nexus native links): a plugin
// declares `contributes.referenceKinds` (a host grammar and the surface it
// opens) and binds an owner for each with `ctx.references.bind`. The host
// registers the kind while that activation is current, opens only the
// declared surface with the params the owner confirms, and unbinds it when
// the plugin is deactivated: plain text again, no stale opener.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  listRegisteredExtensions,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import {
  isScopedReferenceKind,
  openScopedReference,
  referenceFor,
  resolveScopedReference,
} from "@/ui/features/references/references";
import { loadManifests } from "../loadManifests";
import { __resetPluginActivations, registerManifestPlugins } from "../registerManifestPlugins";
import type { LensPlugin } from "../plugin";
import type { PluginContext } from "../context";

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

  it("refuses params that are not plain values, and opens nothing", async () => {
    await activate(manifest([AGENT]), plugin((ctx) => refs(ctx).bind("agent", owner(() => ({ target: { nested: true } })))));
    const ref = referenceFor("@triage")!;
    const scope = { gateway: "http://g" };
    expect(openScopedReference(ref, resolveScopedReference(ref, scope)!, scope)).toBe(false);
    expect(opens).toEqual([]);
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
});
