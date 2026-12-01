import {
  createContext,
  createElement,
  useContext,
  type ReactNode,
} from "react";

export interface ComposerEventTargetDetail {
  composerInstanceId?: string | null;
  surfaceId?: string | null;
  chatId?: string | null;
  sessionId?: string | null;
  targetRequired?: boolean;
}

export interface NormalizedComposerEventTarget {
  composerInstanceId?: string;
  surfaceId?: string;
  chatId?: string;
  sessionId?: string;
  targetRequired: boolean;
}

export interface ComposerRoutingIdentity {
  chatId?: string | null;
  sessionId?: string | null;
  surfaceId?: string | null;
  scope?: string | null;
}

export interface ComposerInstanceRegistration {
  registrationId: string;
  ownerId: string;
  getElement: () => HTMLTextAreaElement | null;
  getIdentity: () => ComposerRoutingIdentity;
  getLastInteractedAt: () => number;
}

interface StoredComposerInstance extends ComposerInstanceRegistration {
  mountOrder: number;
}

const ChatComposerOwnerContext = createContext<string | null>(null);

let nextInstanceSeq = 1;
let nextMountOrder = 1;
let nextInteractionSeq = 1;

const registeredComposers = new Map<string, StoredComposerInstance>();

export function createComposerInstanceId(): string {
  const id = `composer-instance-${nextInstanceSeq}`;
  nextInstanceSeq += 1;
  return id;
}

export function nextComposerInteractionSequence(): number {
  const seq = nextInteractionSeq;
  nextInteractionSeq += 1;
  return seq;
}

export function ChatComposerOwnerProvider({
  ownerId,
  children,
}: {
  ownerId: string;
  children: ReactNode;
}) {
  return createElement(
    ChatComposerOwnerContext.Provider,
    { value: ownerId },
    children,
  );
}

export function useChatComposerOwner(): string | null {
  return useContext(ChatComposerOwnerContext);
}

export function registerComposerInstance(
  entry: ComposerInstanceRegistration,
): () => void {
  const stored: StoredComposerInstance = {
    ...entry,
    mountOrder: nextMountOrder++,
  };
  registeredComposers.set(entry.registrationId, stored);
  return () => {
    if (registeredComposers.get(entry.registrationId) === stored) {
      registeredComposers.delete(entry.registrationId);
    }
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function extractComposerEventTargetDetail(
  detail: unknown,
): NormalizedComposerEventTarget {
  const raw =
    detail && typeof detail === "object"
      ? (detail as ComposerEventTargetDetail)
      : undefined;
  return {
    composerInstanceId: nonEmptyString(raw?.composerInstanceId),
    surfaceId: nonEmptyString(raw?.surfaceId),
    chatId: nonEmptyString(raw?.chatId),
    sessionId: nonEmptyString(raw?.sessionId),
    targetRequired: raw?.targetRequired === true,
  };
}

function isNodeVisuallyDisplayed(el: HTMLElement): boolean {
  let node: HTMLElement | null = el;
  while (node) {
    if (
      node.hidden === true ||
      node.hasAttribute("hidden") ||
      node.hasAttribute("inert") ||
      (node as HTMLElement & { inert?: boolean }).inert === true ||
      node.getAttribute("aria-hidden") === "true"
    ) {
      return false;
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
    }
    node = node.parentElement;
  }
  return true;
}

export function isComposerElementDisplayed(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false;
  if (!isNodeVisuallyDisplayed(el)) return false;

  // In TiledLayout, .lens-tile-maximized-layer covers .lens-tiled-content while
  // keeping underlying panes mounted underneath with the same surfaceId.
  const tiledContent = el.closest(".lens-tiled-content");
  if (tiledContent && !el.closest(".lens-tile-maximized-layer")) {
    const maximizedLayers = tiledContent.querySelectorAll<HTMLElement>(
      ".lens-tile-maximized-layer",
    );
    for (const layer of maximizedLayers) {
      if (isNodeVisuallyDisplayed(layer)) {
        return false;
      }
    }
  }
  return true;
}

function containsActiveElement(el: HTMLElement | null): boolean {
  if (!el || typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!(active instanceof Node)) return false;
  if (el === active || el.contains(active)) return true;
  const host = el.closest(".lens-chat-shell-root, [data-surface-frame]");
  return Boolean(host && host.contains(active));
}

function compareComposerCandidates(
  a: StoredComposerInstance,
  b: StoredComposerInstance,
): number {
  const elA = a.getElement();
  const elB = b.getElement();

  // 1. Maximized layer copy wins over any underlying/background pane.
  const maxA = Boolean(elA?.closest(".lens-tile-maximized-layer"));
  const maxB = Boolean(elB?.closest(".lens-tile-maximized-layer"));
  if (maxA !== maxB) return maxA ? -1 : 1;

  // 2. Pane currently holding keyboard focus wins.
  const focusA = containsActiveElement(elA);
  const focusB = containsActiveElement(elB);
  if (focusA !== focusB) return focusA ? -1 : 1;

  // 3. Active tile frame wins over inactive panes.
  const activeFrameA = Boolean(elA?.closest(".lens-tile-frame-active"));
  const activeFrameB = Boolean(elB?.closest(".lens-tile-frame-active"));
  if (activeFrameA !== activeFrameB) return activeFrameA ? -1 : 1;

  // 4. Primary chat scope wins over secondary split/floating copies.
  const primaryA = a.getIdentity().scope === "primary";
  const primaryB = b.getIdentity().scope === "primary";
  if (primaryA !== primaryB) return primaryA ? -1 : 1;

  // 5. Most recently interacted composer wins.
  const interactedDiff = b.getLastInteractedAt() - a.getLastInteractedAt();
  if (interactedDiff !== 0) return interactedDiff;

  // 6. Deterministic mount order fallback (primary/first-mounted pane).
  return a.mountOrder - b.mountOrder;
}

export function resolveTargetComposerRegistrationId(
  detail: unknown,
): string | null {
  const target = extractComposerEventTargetDetail(detail);
  const displayed = Array.from(registeredComposers.values()).filter((entry) =>
    isComposerElementDisplayed(entry.getElement()),
  );
  if (displayed.length === 0) return null;

  const hasAnyTarget =
    target.composerInstanceId !== undefined ||
    target.surfaceId !== undefined ||
    target.chatId !== undefined ||
    target.sessionId !== undefined;

  if (target.targetRequired && !hasAnyTarget) {
    return null;
  }

  let candidates = displayed;

  if (target.composerInstanceId !== undefined) {
    candidates = candidates.filter(
      (entry) => entry.ownerId === target.composerInstanceId,
    );
    if (candidates.length === 0) return null;
  }

  if (target.surfaceId !== undefined) {
    candidates = candidates.filter(
      (entry) => entry.getIdentity().surfaceId === target.surfaceId,
    );
  }
  if (target.chatId !== undefined) {
    candidates = candidates.filter(
      (entry) => entry.getIdentity().chatId === target.chatId,
    );
  }
  if (target.sessionId !== undefined) {
    candidates = candidates.filter(
      (entry) => entry.getIdentity().sessionId === target.sessionId,
    );
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!.registrationId;

  const sorted = [...candidates].sort(compareComposerCandidates);
  return sorted[0]!.registrationId;
}

export function isResolvedComposerEventOwner(
  registrationId: string,
  detail: unknown,
): boolean {
  return resolveTargetComposerRegistrationId(detail) === registrationId;
}
