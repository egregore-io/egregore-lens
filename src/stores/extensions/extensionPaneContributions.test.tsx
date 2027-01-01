import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentType } from "react";
import type {
  SurfaceInstance,
  WorkbenchPane,
} from "@/ui/workbench/protocol";
import { resolvePane } from "@/ui/workbench/routing";
import {
  createDefaultLayout,
  createIdFactory,
  resolvePaneContribution,
} from "@/ui/workbench/protocol";
import {
  buildChatContract,
  buildSurfaceContractFromInstance,
  createUnavailableChatAddOns,
  type SurfaceContract,
  type SurfaceInstanceStateContract,
} from "@/ui/workbench/contracts";
import {
  createSurfaceStateStore,
  type SurfaceStateStore,
} from "@/stores/workbench/engine";
import type { RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "./extensionHost";
import { EXTENSION_PANE_ADAPTER_FIELD_POLICY } from "./extensionPaneAdapterContract";
import "./extensionPaneContributions";

const Icon: ComponentType<{ className?: string }> = () => null;
const registered: RegisteredExtension[] = [];

afterEach(async () => {
  while (registered.length > 0) {
    await registered.pop()?.dispose();
  }
});

describe("extension pane contributions", () => {
  it("isolates manifest extension state by rendered surface id", () => {
    const observed = new Map<string, SurfaceContract>();
    const extension = registerBundledExtension(
      {
        id: "lens.c31.instance-state",
        name: "C31 Instance State",
        description: "Scoped extension state fixture",
        status: "installed",
        Icon,
      },
      (host) => {
        host.surfaces.register({
          id: "stateful",
          label: "Stateful",
          description: "Stateful surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          instanceState: { create: () => ({ count: 0 }) },
          Render: ({ contract, pane }) => {
            observed.set(pane.id, contract);
            return <div data-state={String(contract.instanceState.snapshot.count)} />;
          },
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);
    const paneA = extensionPane({
      extensionId: extension.id,
      extensionSurfaceId: "stateful",
      id: "pane-a",
      surfaceId: "surface-a",
    });
    const paneB = extensionPane({
      extensionId: extension.id,
      extensionSurfaceId: "stateful",
      id: "pane-b",
      surfaceId: "surface-b",
    });
    const surfaceA = extensionInstance(paneA, extension.id, "stateful");
    const surfaceB = extensionInstance(paneB, extension.id, "stateful");
    const store = createSurfaceStateStore();
    const layout = createDefaultLayout(createIdFactory());
    store.getState().reconcile(
      {
        ...layout,
        surfaces: { [surfaceA.id]: surfaceA, [surfaceB.id]: surfaceB },
      },
      (candidate) => ({
        create: () => ({ count: candidate.id === surfaceA.id ? 1 : 9 }),
      }),
    );
    const contractA = buildSurfaceContractFromInstance({
      active: true,
      instanceState: instanceStateFor(store, surfaceA.id),
      surface: surfaceA,
    });
    const contractB = buildSurfaceContractFromInstance({
      active: true,
      instanceState: instanceStateFor(store, surfaceB.id),
      surface: surfaceB,
    });

    renderToStaticMarkup(
      <>
        {resolvePane(paneA, undefined, contractA)}
        {resolvePane(paneB, undefined, contractB)}
      </>,
    );
    observed.get("pane-a")?.instanceState.patch({ count: 2 });

    expect(observed.get("pane-a")?.instanceState.snapshot).toEqual({ count: 2 });
    expect(observed.get("pane-b")?.instanceState.snapshot).toEqual({ count: 9 });
  });

  it("classifies every ExtensionSurfaceContribution field in the adapter policy", () => {
    expect(Object.keys(EXTENSION_PANE_ADAPTER_FIELD_POLICY).sort()).toEqual(
      [
        "HeaderControls",
        "HeaderRightControls",
        "Render",
        "TabSign",
        "header",
        "headerFactory",
        "cardinality",
        "companionOf",
        "description",
        "headerInPage",
        "headerInset",
        "id",
        "instanceState",
        "label",
        "listed",
        "preferredChrome",
        "preferredSlot",
        "presentation",
        "railBehavior",
        "regionClaim",
        "restorableParams",
        "wholeScreen",
      ].sort(),
    );
    expect(EXTENSION_PANE_ADAPTER_FIELD_POLICY.Render).toMatchObject({
      destination: "render-prop",
      required: true,
    });
    expect(
      EXTENSION_PANE_ADAPTER_FIELD_POLICY.HeaderRightControls,
    ).toMatchObject({
      destination: "pane-contribution",
      required: false,
    });
    // C36: the descriptor declaration and factory feed the synthesized
    // HeaderControls title seat.
    expect(EXTENSION_PANE_ADAPTER_FIELD_POLICY.header).toMatchObject({
      destination: "pane-contribution",
      required: false,
    });
    expect(EXTENSION_PANE_ADAPTER_FIELD_POLICY.headerFactory).toMatchObject({
      destination: "pane-contribution",
      required: false,
    });
    expect(EXTENSION_PANE_ADAPTER_FIELD_POLICY.headerInset).toMatchObject({
      destination: "pane-contribution",
      required: false,
    });
    expect(EXTENSION_PANE_ADAPTER_FIELD_POLICY.presentation).toMatchObject({
      destination: "open-input-only",
      required: false,
    });
    expect(EXTENSION_PANE_ADAPTER_FIELD_POLICY.cardinality).toMatchObject({
      destination: "pane-contribution",
      required: false,
    });
    expect(EXTENSION_PANE_ADAPTER_FIELD_POLICY.instanceState).toMatchObject({
      destination: "pane-contribution",
      required: false,
    });
  });

  it("forwards cardinality and instance state through the synthesized pane contribution", () => {
    const extension = registerBundledExtension(
      {
        id: "lens.c31.surface",
        name: "C31 Surface",
        description: "Cardinal extension fixture",
        status: "installed",
        Icon,
      },
      (host) => {
        host.surfaces.register({
          id: "cardinal",
          label: "Cardinal",
          description: "Cardinal surface",
          preferredChrome: "inspector",
          preferredSlot: "right",
          cardinality: 1,
          instanceState: { create: () => ({ open: true }) },
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const contribution = resolvePaneContribution(
      extensionPane({
        extensionId: extension.id,
        extensionSurfaceId: "cardinal",
        id: "pane-cardinal",
        surfaceId: "cardinal",
      }),
    );

    expect(contribution?.cardinality).toBe(1);
    expect(contribution?.instanceState?.create({
      regionId: "right",
      surface: {
        id: "surface-cardinal",
        kind: "extension",
        title: "Cardinal",
        closePolicy: "close-leaf",
        regionAffinity: "right",
        extensionId: extension.id,
        extensionSurfaceId: "cardinal",
      },
    })).toEqual({ open: true });
  });

  it("passes SurfaceContract and ChatContract to extension render props", () => {
    const extension = registerBundledExtension(
      {
        id: "lens.phase7.surface",
        name: "Phase 7 Surface",
        description: "Test extension",
        status: "installed",
        Icon,
      },
      (host) => {
        host.surfaces.register({
          id: "assistant",
          label: "Assistant",
          description: "Assistant surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: ({ chat, contract }) => (
            <div
              data-chat-addons={
                chat?.addOns.profile.available ? "profile" : "explicit-none"
              }
              data-chat-scope={chat?.core.identity.scope ?? "none"}
              data-project={
                contract.capabilities.project.available
                  ? contract.capabilities.project.projectId
                  : "none"
              }
              data-surface={contract.identity.surfaceId}
            />
          ),
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const pane = extensionPane({
      extensionId: extension.id,
      extensionSurfaceId: "assistant",
      id: "pane-assistant",
      params: { projectId: "p1" },
      surfaceId: "assistant",
    });
    const chat = buildChatContract({
      core: {
        identity: {
          chatId: "assistant-chat",
          scope: "extension-assistant",
          sessionId: "assistant-session",
          surfaceId: "assistant",
        },
        transcript: {
          hydrationStatus: "idle",
          messages: [],
          projectionMode: "current_surface",
          rows: [],
          snapshot: null,
          toolCalls: [],
          viewport: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit() {},
        },
        lifecycle: {
          activeSessionMeta: null,
          bootError: null,
          inFlight: false,
          ready: true,
          status: "ready",
        },
      },
      addOns: createUnavailableChatAddOns("extension assistant test"),
    });
    const surfaceContract = {
      ...buildSurfaceContractFromInstance({
        ["active"]: true,
        surface: {
          id: "surface-assistant",
          kind: "extension",
          title: "Assistant",
          closePolicy: "close-leaf",
          extensionId: extension.id,
          extensionSurfaceId: "assistant",
          params: { projectId: "p1" },
          regionAffinity: "main",
        },
      }),
      chat,
    };

    const markup = renderToStaticMarkup(
      <>{resolvePane(pane, undefined, surfaceContract)}</>,
    );

    expect(markup).toContain('data-surface="surface-assistant"');
    expect(markup).toContain('data-chat-scope="extension-assistant"');
    expect(markup).toContain('data-chat-addons="explicit-none"');
    expect(markup).toContain('data-project="p1"');
  });

  it("builds a fallback SurfaceContract for compatibility render paths", () => {
    const extension = registerBundledExtension(
      {
        id: "lens.phase7.compat",
        name: "Phase 7 Compat",
        description: "Test extension",
        status: "installed",
        Icon,
      },
      (host) => {
        host.surfaces.register({
          id: "compat",
          label: "Compat",
          description: "Compatibility surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: ({ contract, pane, updateParams }) => (
            <div
              data-can-update={
                typeof (updateParams as unknown) === "function" ? "yes" : "no"
              }
              data-chat={contract.chat ? "present" : "absent"}
              data-pane={pane.id}
              data-project={
                contract.capabilities.project.available
                  ? contract.capabilities.project.projectId
                  : "none"
              }
              data-surface={contract.identity.surfaceId}
            />
          ),
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const pane = extensionPane({
      extensionId: extension.id,
      extensionSurfaceId: "compat",
      id: "pane-compat",
      params: { projectId: "p2" },
      surfaceId: "compat-surface",
    });

    const markup = renderToStaticMarkup(<>{resolvePane(pane)}</>);

    expect(markup).toContain('data-surface="compat-surface"');
    expect(markup).toContain('data-pane="pane-compat"');
    expect(markup).toContain('data-project="p2"');
    expect(markup).toContain('data-chat="absent"');
    expect(markup).toContain('data-can-update="yes"');
  });

  it("uses the active pane title in the synthesized header chip", () => {
    const extension = registerBundledExtension(
      {
        id: "lens.phase7.header-title",
        name: "Phase 7 Header",
        description: "Test extension",
        status: "installed",
        Icon,
      },
      (host) => {
        host.surfaces.register({
          id: "conversation",
          label: "Nexus",
          description: "Conversation surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => <div />,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const pane = extensionPane({
      extensionId: extension.id,
      extensionSurfaceId: "conversation",
      id: "pane-conversation",
      surfaceId: "conversation-surface",
      title: "# Team Leaders",
    });
    const contribution = resolvePaneContribution(pane);
    const HeaderControls = contribution?.HeaderControls;

    const markup = HeaderControls
      ? renderToStaticMarkup(
          <HeaderControls
            pane={pane}
            paneId={pane.id}
            slot={pane.slot}
          />,
        )
      : "";

    expect(markup).toContain("# Team Leaders");
    expect(markup).not.toContain(">Nexus<");
  });

  it("forwards extension HeaderControls with the standard header props", () => {
    const extension = registerBundledExtension(
      {
        id: "lens.phase7.header-controls",
        name: "Phase 7 Header Controls",
        description: "Test extension",
        status: "installed",
        Icon,
      },
      (host) => {
        host.surfaces.register({
          id: "conversation",
          label: "Nexus",
          description: "Conversation surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          HeaderControls: ({ active, contract, pane, paneId, slot, updateParams }) => (
            <div
              data-active={active ? "yes" : "no"}
              data-can-update={typeof updateParams === "function" ? "yes" : "no"}
              data-pane={pane.id}
              data-pane-id={paneId}
              data-slot={slot}
              data-surface={contract?.identity.surfaceId ?? "none"}
            />
          ),
          Render: () => <div />,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const pane = extensionPane({
      extensionId: extension.id,
      extensionSurfaceId: "conversation",
      id: "pane-conversation",
      surfaceId: "conversation-surface",
    });
    const contribution = resolvePaneContribution(pane);
    const HeaderControls = contribution?.HeaderControls;
    const contract = buildSurfaceContractFromInstance({
      active: true,
      surface: {
        id: "conversation-surface",
        kind: "extension",
        title: "Nexus",
        closePolicy: "close-leaf",
        extensionId: extension.id,
        extensionSurfaceId: "conversation",
        regionAffinity: "main",
      },
    });

    const markup = HeaderControls
      ? renderToStaticMarkup(
          <HeaderControls
            contract={contract}
            pane={pane}
            paneId={pane.id}
            slot={pane.slot}
            updatePaneParams={() => {}}
          />,
        )
      : "";

    expect(markup).toContain('data-active="yes"');
    expect(markup).toContain('data-pane="pane-conversation"');
    expect(markup).toContain('data-pane-id="pane-conversation"');
    expect(markup).toContain('data-slot="main"');
    expect(markup).toContain('data-surface="conversation-surface"');
    expect(markup).toContain('data-can-update="yes"');
  });

  it("forwards extension HeaderRightControls with the standard header props", () => {
    const extension = registerBundledExtension(
      {
        id: "lens.phase7.header-right",
        name: "Phase 7 Header Right",
        description: "Test extension",
        status: "installed",
        Icon,
      },
      (host) => {
        host.surfaces.register({
          id: "conversation",
          label: "Nexus",
          description: "Conversation surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          HeaderRightControls: ({ pane, paneId, slot, updateParams }) => (
            <div
              data-can-update={typeof updateParams === "function" ? "yes" : "no"}
              data-pane={pane.id}
              data-pane-id={paneId}
              data-slot={slot}
            />
          ),
          Render: () => <div />,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const pane = extensionPane({
      extensionId: extension.id,
      extensionSurfaceId: "conversation",
      id: "pane-conversation",
      surfaceId: "conversation-surface",
    });
    const contribution = resolvePaneContribution(pane);
    const HeaderRightControls = contribution?.HeaderRightControls;

    const markup = HeaderRightControls
      ? renderToStaticMarkup(
          <HeaderRightControls
            pane={pane}
            paneId={pane.id}
            slot={pane.slot}
            updatePaneParams={() => {}}
          />,
        )
      : "";

    expect(markup).toContain('data-pane="pane-conversation"');
    expect(markup).toContain('data-pane-id="pane-conversation"');
    expect(markup).toContain('data-slot="main"');
    expect(markup).toContain('data-can-update="yes"');
  });

  it("does not seat right-zone controls for an extension surface that declares none", () => {
    const extension = registerBundledExtension(
      {
        id: "lens.phase7.no-header-right",
        name: "Phase 7 No Header Right",
        description: "Test extension",
        status: "installed",
        Icon,
      },
      (host) => {
        host.surfaces.register({
          id: "plain",
          label: "Plain",
          description: "Plain surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => <div />,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const pane = extensionPane({
      extensionId: extension.id,
      extensionSurfaceId: "plain",
      id: "pane-plain",
      surfaceId: "plain-surface",
    });
    const contribution = resolvePaneContribution(pane);

    expect(contribution?.HeaderRightControls).toBeUndefined();
  });
});

function extensionPane(
  partial: Partial<WorkbenchPane> &
    Pick<WorkbenchPane, "extensionId" | "extensionSurfaceId">,
): WorkbenchPane {
  return {
    ["active"]: true,
    chrome: "main",
    id: partial.id ?? "pane-extension",
    kind: "extension",
    slot: "main",
    title: partial.title ?? "Extension",
    ...(partial.extensionId !== undefined
      ? { extensionId: partial.extensionId }
      : {}),
    ...(partial.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: partial.extensionSurfaceId }
      : {}),
    ...(partial.params !== undefined ? { params: partial.params } : {}),
    ...(partial.surfaceId !== undefined ? { surfaceId: partial.surfaceId } : {}),
  };
}

function extensionInstance(
  pane: WorkbenchPane,
  extensionId: string,
  extensionSurfaceId: string,
): SurfaceInstance {
  return {
    id: pane.surfaceId ?? pane.id,
    kind: "extension",
    title: pane.title,
    closePolicy: "close-leaf",
    regionAffinity: pane.slot,
    extensionId,
    extensionSurfaceId,
  };
}

function instanceStateFor(
  store: SurfaceStateStore,
  surfaceId: string,
): SurfaceInstanceStateContract {
  return {
    get snapshot() {
      const record = store.getState().records[surfaceId];
      if (!record) throw new Error(`missing test state: ${surfaceId}`);
      return record.snapshot;
    },
    patch: (patch) => store.getState().patch(surfaceId, patch),
    reset: () => store.getState().reset(surfaceId),
  };
}
