// C35 side-chat unit: the host door that opens a project integration's side
// target in the RIGHT panel and acknowledges the result.
//
// The kernel adapter (`makeLazyProjectIntegration`) admits the provider's
// target first: its own declared right-slot surface, declared restorable
// params, a bounded plain chat binding whose resolver this activation owns.
// Only then does it call `openProjectIntegrationSide`, which reaches the
// layout through the opener the mounted `PluginNavBridge` binds. The result
// is the host's own acknowledgement (`opened` / `refocused`) or a refusal
// with a fixed, host-owned reason. Side opens never touch navigation.
import type { ProjectIntegrationSideOpenAck } from "@/ports";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import {
  chatPaneBindingEquals,
  isChatPaneBinding,
  type ChatPaneBinding,
} from "@/ui/workbench/protocol/chatPaneBinding";
import { surfaceIdsInTree } from "@/ui/workbench/protocol/layoutReducer";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";

/** The complete new-ingress binding, serialized, in UTF-8 bytes. */
export const PROJECT_SIDE_BINDING_MAX_BYTES = 2048;
/** Nesting levels of objects/arrays, counting the binding itself. */
export const PROJECT_SIDE_BINDING_MAX_DEPTH = 4;
/** Every value visited (containers and primitives). */
export const PROJECT_SIDE_BINDING_MAX_VALUES = 64;

export type ProjectSideOpenRequest = Readonly<{
  extensionId: string;
  surfaceId: string;
  params: Readonly<Record<string, string>>;
  title?: string;
  chatBinding: ChatPaneBinding;
}>;

export type ProjectSideOpenRefusal = Readonly<{ status: "refused"; reason: string }>;
export type ProjectSideOpenOutcome =
  | ProjectIntegrationSideOpenAck
  | ProjectSideOpenRefusal
  | Readonly<{ status: "stale-placement" }>;

type SideOpener = (request: ProjectSideOpenRequest) => ProjectSideOpenOutcome;

const refused = (reason: string): ProjectSideOpenRefusal =>
  Object.freeze({ status: "refused", reason });

class BindingBound {
  constructor(readonly reason: string) {}
}

/**
 * Copies a provider's chat binding into host-owned plain values: each own
 * key enumerated once and read once, depth, value count and string length
 * bounded while walking (UTF-16 units never exceed UTF-8 bytes, so the walk
 * stops before any oversized value is fully copied), then the complete
 * serialized binding is capped at 2 KiB UTF-8 and checked with the C13
 * shape rule. A provider getter or Proxy trap that throws propagates to the
 * caller's containment; a bound violation returns a fixed reason.
 */
export function copyBoundedChatBinding(
  raw: unknown,
): { ok: true; binding: ChatPaneBinding } | { ok: false; reason: string } {
  const budget = { values: 0, units: 0 };
  const spend = (units: number) => {
    budget.units += units;
    if (budget.units > PROJECT_SIDE_BINDING_MAX_BYTES) {
      throw new BindingBound("returned a chat binding that is too large");
    }
  };
  const copy = (value: unknown, depth: number): unknown => {
    budget.values += 1;
    if (budget.values > PROJECT_SIDE_BINDING_MAX_VALUES) {
      throw new BindingBound("returned a chat binding that is too large");
    }
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new BindingBound("returned a chat binding that is not plain data");
      }
      spend(String(value).length);
      return value;
    }
    if (typeof value === "string") {
      spend(value.length);
      return value;
    }
    if (typeof value !== "object") {
      throw new BindingBound("returned a chat binding that is not plain data");
    }
    if (depth >= PROJECT_SIDE_BINDING_MAX_DEPTH) {
      throw new BindingBound("returned a chat binding that is nested too deeply");
    }
    if (Array.isArray(value)) {
      const length = value.length;
      if (length > PROJECT_SIDE_BINDING_MAX_VALUES) {
        throw new BindingBound("returned a chat binding that is too large");
      }
      const items: unknown[] = [];
      for (let index = 0; index < length; index += 1) items.push(copy(value[index], depth + 1));
      return Object.freeze(items);
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new BindingBound("returned a chat binding that is not plain data");
    }
    const keys = Object.keys(value);
    if (keys.length > PROJECT_SIDE_BINDING_MAX_VALUES) {
      throw new BindingBound("returned a chat binding that is too large");
    }
    const entries: Array<[string, unknown]> = [];
    for (const key of keys) {
      spend(key.length);
      entries.push([key, copy((value as Record<string, unknown>)[key], depth + 1)]);
    }
    return Object.freeze(Object.fromEntries(entries));
  };
  let binding: unknown;
  try {
    binding = copy(raw, 0);
  } catch (error) {
    if (error instanceof BindingBound) return { ok: false, reason: error.reason };
    throw error;
  }
  const bytes = new TextEncoder().encode(JSON.stringify(binding)).length;
  if (bytes > PROJECT_SIDE_BINDING_MAX_BYTES) {
    return { ok: false, reason: "returned a chat binding that is too large" };
  }
  if (!isChatPaneBinding(binding)) {
    return { ok: false, reason: "returned an invalid chat binding" };
  }
  return { ok: true, binding };
}

let sideOpener: SideOpener | null = null;

/** The mounted workbench (`PluginNavBridge`) binds the one opener. */
export function bindProjectIntegrationSideOpener(next: SideOpener): () => void {
  sideOpener = next;
  return () => {
    if (sideOpener === next) sideOpener = null;
  };
}

/** Called by the adapter AFTER admission. Never throws. */
export function openProjectIntegrationSide(request: ProjectSideOpenRequest): ProjectSideOpenOutcome {
  const opener = sideOpener;
  if (!opener) return refused("found no workbench to open it in");
  try {
    return opener(request);
  } catch {
    return refused("could not be opened by the workbench");
  }
}

type SidePlacement = "absent" | "right" | "elsewhere";

function sidePlacement(state: WorkbenchLayoutState, surfaceId: string): SidePlacement {
  if (!state.surfaces[surfaceId]) return "absent";
  // Floating (a closed right panel can still list it in its previous tree).
  if (state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId)) return "elsewhere";
  const right = state.regions.right;
  if (surfaceIdsInTree(right.tree).includes(surfaceId)) return "right";
  if (!right.tree && surfaceIdsInTree(right.previousTree ?? null).includes(surfaceId)) {
    return "right";
  }
  return "elsewhere";
}

/**
 * Opens the admitted side target as its own tab in the right panel, or
 * refocuses the existing tab of the same binding (the reducer's binding
 * dedupe). A surface of the same binding that the user moved out of the
 * right panel (floated, or elsewhere) retires the right-panel request. Do
 * not duplicate or move it, and don't report a provider failure for a
 * placement the user changed. Opened versus refocused is read from the last
 * rendered layout.
 */
export function openDeclaredSideSurface(
  layout: Pick<LayoutPort, "state" | "openSurface">,
  request: ProjectSideOpenRequest,
): ProjectSideOpenOutcome {
  const inputs = buildExtensionSurfaceOpenInputs({
    extensionId: request.extensionId,
    surfaceId: request.surfaceId,
    params: { ...request.params },
    chatBinding: request.chatBinding,
    ...(request.title ? { title: request.title } : {}),
  });
  const input = inputs[0];
  if (inputs.length !== 1 || !input || input.regionAffinity !== "right" || !input.surfaceId) {
    return refused("named a surface the workbench cannot open in the right panel");
  }
  const placement = sidePlacement(layout.state, input.surfaceId);
  if (placement === "elsewhere") {
    const existing = layout.state.surfaces[input.surfaceId];
    if (
      existing?.kind === "extension" &&
      existing.extensionId === request.extensionId &&
      existing.extensionSurfaceId === request.surfaceId &&
      chatPaneBindingEquals(existing.chatBinding, request.chatBinding)
    ) {
      return { status: "stale-placement" };
    }
    return refused("is already open outside the right panel");
  }
  const openedId = layout.openSurface(input);
  if (openedId !== input.surfaceId) return refused("was not opened by the workbench");
  return Object.freeze({
    status: placement === "right" ? "refocused" : "opened",
    surfaceId: openedId,
  });
}
