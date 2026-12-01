import type {
  ChatContract,
  CompositionBusEvent,
  CompositionBusContract,
  CompositionStorageContract,
  SurfaceActions,
  SurfaceAssociation,
  SurfaceCapabilities,
  SurfaceContract,
  SurfaceContractRegistry,
  SurfaceTenancyContract,
  WorkbenchHeaderChrome,
} from "./types";
import {
  buildChatContract,
  createUnavailableChatAddOns,
} from "./buildChatContract";
import { DEFAULT_HEADER_CHROME } from "./buildChromeContract";
import { mergeSurfaceAssociations } from "./scaffoldAssociations";
import { createUnavailableCapabilities } from "./types";
import type { PaneParams } from "../protocol/panes";
import type {
  RegionId,
  SurfaceInstance,
  SurfaceKind,
  SurfaceOpenInput,
  SurfaceUpdateOptions,
  TileDirection,
  WorkbenchLayoutState,
} from "../protocol/tiling";
import type { SurfaceInstanceStateContract } from "./surfaceInstanceState";

export type BuildSurfaceTenancyInput = Partial<SurfaceTenancyContract>;
export type SurfaceFrameKind = SurfaceContract["chrome"]["frame"];

export type SurfaceContractLayoutActions = {
  openSurface?(input: SurfaceOpenInput): string;
  updateSurfaceParams?(
    surfaceId: string,
    params: PaneParams,
    options?: SurfaceUpdateOptions,
  ): void;
  focusSurface?(surfaceId: string): void;
  closeSurface?(surfaceId: string): void;
  splitSurface?(
    sourceSurfaceId: string,
    direction: TileDirection,
    input: SurfaceOpenInput,
  ): string;
  floatSurface?(surfaceId: string): void;
  openNativeSurfaceWindow?(input: {
    surfaceId: string;
    title?: string;
  }): Promise<void>;
};

export type BuildSurfaceContractInput = {
  identity: {
    surfaceId: string;
    kind: SurfaceKind;
    extensionId?: string;
    extensionSurfaceId?: string;
    chatBinding?: SurfaceInstance["chatBinding"];
    sessionId?: string;
  };
  instanceState?: SurfaceInstanceStateContract;
  title: string;
  active: boolean;
  params?: PaneParams;
  chrome: SurfaceContract["chrome"];
  associations?: SurfaceAssociation[];
  /** Defaults to a shared, non-companion surface when omitted. */
  tenancy?: BuildSurfaceTenancyInput;
  chat?: SurfaceContract["chat"];
  capabilities: SurfaceCapabilities;
  actions: SurfaceActions;
  bus: SurfaceContract["bus"];
  storage: SurfaceContract["storage"];
};

export type BuildSurfaceContractFromInstanceInput = {
  surface: SurfaceInstance;
  instanceState?: SurfaceInstanceStateContract;
  active: boolean;
  frame?: SurfaceFrameKind;
  regionId?: RegionId;
  header?: WorkbenchHeaderChrome;
  safeAreaClassName?: string;
  associations?: SurfaceAssociation[];
  capabilities?: Partial<SurfaceCapabilities>;
  layoutActions?: SurfaceContractLayoutActions;
  bus?: CompositionBusContract;
  storage?: CompositionStorageContract;
  splitDirection?: TileDirection;
};

export type BuildSurfaceContractRegistryInput = Omit<
  BuildSurfaceContractFromInstanceInput,
  "active" | "frame" | "regionId" | "surface"
> & {
  layout: WorkbenchLayoutState;
  frameForSurface?: (surface: SurfaceInstance) => SurfaceFrameKind;
};

export function buildSurfaceContract(
  input: BuildSurfaceContractInput,
): SurfaceContract {
  return {
    identity: input.identity,
    instanceState:
      input.instanceState ??
      unavailableSurfaceInstanceState(input.identity.surfaceId),
    title: input.title,
    active: input.active,
    params: input.params ?? {},
    chrome: input.chrome,
    associations: input.associations ?? [],
    tenancy: buildSurfaceTenancy(input.chrome.regionId, input.tenancy),
    ...(input.chat !== undefined ? { chat: input.chat } : {}),
    capabilities: input.capabilities,
    actions: {
      ...input.actions,
      canClose: input.actions.canClose ?? false,
    },
    bus: input.bus,
    storage: input.storage,
  };
}

export function buildSurfaceContractFromInstance(
  input: BuildSurfaceContractFromInstanceInput,
): SurfaceContract {
  const { surface } = input;
  const header = input.header ?? DEFAULT_HEADER_CHROME;
  const regionId = input.regionId ?? surface.regionAffinity;
  const frame = input.frame ?? "tile";
  const associations = mergeSurfaceAssociations(
    surface.associations,
    input.associations,
  );
  return buildSurfaceContract({
    identity: {
      surfaceId: surface.id,
      kind: surface.kind,
      ...(surface.extensionId !== undefined
        ? { extensionId: surface.extensionId }
        : {}),
      ...(surface.extensionSurfaceId !== undefined
        ? { extensionSurfaceId: surface.extensionSurfaceId }
        : {}),
      ...(surface.chatBinding !== undefined
        ? { chatBinding: surface.chatBinding }
        : {}),
      ...(surface.sessionId !== undefined ? { sessionId: surface.sessionId } : {}),
    },
    ...(input.instanceState !== undefined
      ? { instanceState: input.instanceState }
      : {}),
    title: surface.title,
    active: input.active,
    params: surface.params,
    chrome: {
      frame,
      header,
      regionId,
      safeAreaClassName:
        input.safeAreaClassName ?? header.safeAreaClassName,
    },
    associations,
    tenancy: {
      regionAffinity: surface.regionAffinity,
      closePolicy: surface.closePolicy,
      regionClaim: surface.regionClaim ?? "shared",
      ...(surface.companionOf !== undefined
        ? { companionOf: surface.companionOf }
        : {}),
    },
    ...(surface.kind === "chat"
      ? { chat: buildChatContractForSurface(surface, frame) }
      : {}),
    capabilities: surfaceCapabilities({
      associations,
      capabilities: input.capabilities,
      layoutActions: input.layoutActions,
      surface,
    }),
    actions: surfaceActions({
      frame,
      layoutActions: input.layoutActions,
      splitDirection: input.splitDirection ?? "row",
      surface,
    }),
    bus: input.bus ?? createNoopCompositionBus(),
    storage: input.storage ?? memoryCompositionStorage(surface.id),
  });
}

const EMPTY_SURFACE_INSTANCE_STATE = Object.freeze({});

export function unavailableSurfaceInstanceState(
  surfaceId: string,
): SurfaceInstanceStateContract {
  return {
    snapshot: EMPTY_SURFACE_INSTANCE_STATE,
    patch() {
      throw new Error(
        `Surface state is unavailable outside renderer: ${surfaceId}`,
      );
    },
    reset() {
      throw new Error(
        `Surface state is unavailable outside renderer: ${surfaceId}`,
      );
    },
  };
}

export function buildSurfaceContractRegistryForLayout(
  input: BuildSurfaceContractRegistryInput,
): SurfaceContractRegistry {
  const surfaces = Object.values(input.layout.surfaces).map((surface) =>
    buildSurfaceContractFromInstance({
      ...input,
      active: surface.id === input.layout.activeSurfaceId,
      frame:
        input.frameForSurface?.(surface) ??
        (input.layout.floating.some(
          (overlay) => overlay.ref.surfaceId === surface.id,
        )
          ? "floating"
          : "tile"),
      surface,
    }),
  );
  const byId = new Map(
    surfaces.map((surface) => [surface.identity.surfaceId, surface]),
  );
  return {
    get(surfaceId) {
      return byId.get(surfaceId) ?? null;
    },
    list() {
      return Array.from(byId.values());
    },
  };
}

export function buildSurfaceTenancy(
  regionId: RegionId,
  tenancy: BuildSurfaceTenancyInput = {},
): SurfaceTenancyContract {
  return {
    regionAffinity: tenancy.regionAffinity ?? regionId,
    closePolicy: tenancy.closePolicy ?? "close-leaf",
    regionClaim: tenancy.regionClaim ?? "shared",
    ...(tenancy.companionOf !== undefined
      ? { companionOf: tenancy.companionOf }
      : {}),
  };
}

export function surfaceChrome(
  regionId: RegionId,
  frame: SurfaceContract["chrome"]["frame"],
  header: SurfaceContract["chrome"]["header"],
): SurfaceContract["chrome"] {
  return {
    frame,
    header,
    regionId,
    safeAreaClassName: header.safeAreaClassName,
  };
}

export function buildChatContractForSurface(
  surface: SurfaceInstance,
  frame: SurfaceFrameKind = "tile",
): ChatContract {
  return buildChatContract({
    core: {
      identity: {
        chatId: surface.id,
        scope: frame === "floating" ? "floating" : "primary",
        ...(surface.chatBinding !== undefined
          ? { chatBinding: surface.chatBinding }
          : {}),
        sessionId: surface.sessionId ?? null,
        surfaceId: surface.id,
      },
      transcript: {
        hydrationStatus: "idle",
        projectionMode: "current_surface",
        viewport: null,
        messages: [],
        rows: [],
        toolCalls: [],
        snapshot: null,
      },
      composer: {
        mode: "stream",
        readonly: true,
        disabledReason: "chat contract is not connected to a composer",
        submit() {},
      },
      lifecycle: {
        status: "ready",
        ready: true,
        inFlight: false,
        bootError: null,
        activeSessionMeta: null,
      },
    },
    addOns: createUnavailableChatAddOns(
      "chat add-on not connected to surface contract",
    ),
  });
}

export function createNoopCompositionBus(): CompositionBusContract {
  return {
    publish() {},
    subscribe() {
      return () => {};
    },
  };
}

export function createMemoryCompositionBus(
  compositionId: string,
): CompositionBusContract {
  const handlers = new Map<
    string,
    Set<(event: CompositionBusEvent<unknown>) => void>
  >();
  return {
    publish<TPayload = unknown>(event: CompositionBusEvent<TPayload>) {
      const typedHandlers = handlers.get(event.type);
      if (!typedHandlers) return;
      const scopedEvent = {
        ...event,
        compositionId: event.compositionId || compositionId,
      } as CompositionBusEvent<unknown>;
      for (const handler of typedHandlers) handler(scopedEvent);
    },
    subscribe<TPayload = unknown>(
      type: string,
      handler: (event: CompositionBusEvent<TPayload>) => void,
    ) {
      let typedHandlers = handlers.get(type);
      if (!typedHandlers) {
        typedHandlers = new Set();
        handlers.set(type, typedHandlers);
      }
      const unknownHandler = handler as (event: CompositionBusEvent<unknown>) => void;
      typedHandlers.add(unknownHandler);
      return () => {
        typedHandlers?.delete(unknownHandler);
        if (typedHandlers?.size === 0) handlers.delete(type);
      };
    },
  };
}

const storageByNamespace = new Map<string, Map<string, unknown>>();

export function memoryCompositionStorage(
  namespace = "surface-contract",
): CompositionStorageContract {
  let storage = storageByNamespace.get(namespace);
  if (!storage) {
    storage = new Map<string, unknown>();
    storageByNamespace.set(namespace, storage);
  }
  return {
    get<TValue = unknown>(key: string) {
      return (storage.get(key) as TValue | undefined) ?? null;
    },
    set(key, value) {
      storage.set(key, value);
    },
    delete(key) {
      storage.delete(key);
    },
  };
}

function surfaceActions({
  frame,
  layoutActions,
  splitDirection,
  surface,
}: {
  frame: SurfaceContract["chrome"]["frame"];
  layoutActions?: SurfaceContractLayoutActions;
  splitDirection: TileDirection;
  surface: SurfaceInstance;
}): SurfaceActions {
  const canClose =
    frame !== "floating" &&
    frame !== "native" &&
    typeof layoutActions?.closeSurface === "function" &&
    surface.closePolicy !== "locked";
  return {
    updateParams(params, options) {
      layoutActions?.updateSurfaceParams?.(surface.id, params, options);
    },
    focus() {
      layoutActions?.focusSurface?.(surface.id);
    },
    close() {
      layoutActions?.closeSurface?.(surface.id);
    },
    canClose,
    ...(layoutActions?.splitSurface
      ? {
          split(input: SurfaceOpenInput) {
            return layoutActions.splitSurface!(
              surface.id,
              splitDirection,
              input,
            );
          },
        }
      : {}),
    ...(layoutActions?.floatSurface
      ? {
          float() {
            layoutActions.floatSurface!(surface.id);
          },
        }
      : {}),
    ...(layoutActions?.openNativeSurfaceWindow
      ? {
          openNative() {
            return layoutActions.openNativeSurfaceWindow!({
              surfaceId: surface.id,
              title: surface.title,
            });
          },
        }
      : {}),
  };
}

function surfaceCapabilities({
  associations,
  capabilities,
  layoutActions,
  surface,
}: {
  associations: SurfaceAssociation[];
  capabilities?: Partial<SurfaceCapabilities>;
  layoutActions?: SurfaceContractLayoutActions;
  surface: SurfaceInstance;
}): SurfaceCapabilities {
  const base = createUnavailableCapabilities(
    "surface contract capability not provided",
  );
  const projectId = stringParam(surface.params?.projectId);
  const sessionId = surface.sessionId ?? stringParam(surface.params?.sessionId);
  return {
    ...base,
    ...(layoutActions
      ? {
          layout: {
            available: true as const,
            openSurface(input: SurfaceOpenInput) {
              return layoutActions.openSurface?.(input) ?? "";
            },
            updateSurfaceParams(
              surfaceId: string,
              params: PaneParams,
              options?: SurfaceUpdateOptions,
            ) {
              layoutActions.updateSurfaceParams?.(surfaceId, params, options);
            },
            focusSurface(surfaceId: string) {
              layoutActions.focusSurface?.(surfaceId);
            },
          },
        }
      : {}),
    ...(sessionId
      ? {
          session: {
            available: true as const,
            sessionId,
          },
        }
      : {}),
    ...(projectId
      ? {
          project: {
            available: true as const,
            projectId,
          },
        }
      : {}),
    ...(surface.extensionId || surface.extensionSurfaceId
      ? {
          extension: {
            available: true as const,
            extensionId: surface.extensionId ?? null,
            surfaceId: surface.extensionSurfaceId ?? null,
          },
        }
      : {}),
    ...(associations.some((association) => association.type === "scaffold")
      ? {
          scaffold: {
            available: true as const,
            associations: associations.filter(
              (
                association,
              ): association is Extract<
                SurfaceAssociation,
                { type: "scaffold" }
              > => association.type === "scaffold",
            ),
          },
        }
      : {}),
    ...(layoutActions?.openNativeSurfaceWindow
      ? {
          nativeWindow: {
            available: true as const,
            openNative() {
              return layoutActions.openNativeSurfaceWindow!({
                surfaceId: surface.id,
                title: surface.title,
              });
            },
          },
        }
      : {}),
    ...(capabilities ?? {}),
  };
}

function stringParam(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
