// Interactive chat elements (C44): the registry of element TYPES.
//
// An interactive element is one atomic, agent-originated piece of UI in a
// chat transcript (the ask-user question set is the first type). Every
// element renders inside the shared InteractiveElementFrame, which owns the
// element's identity, title row, pin/unpin, collapse, "Jump to message",
// mode, dismiss, the docked placement above the composer, and their
// persistence and keyboard/focus rules. A type supplies only its content and
// a description of itself; it never draws frame chrome.
//
// Types register here (core or a plugin) without touching the frame.
import { useSyncExternalStore, type ComponentType, type ReactNode } from "react";

export type InteractiveElementPlacement = "inline" | "dock";
export type InteractiveElementMode = "interactive" | "sterile";

/** What an element may do toward the agent that owns its chat. */
export type InteractiveElementHost = {
  /** The owning agent or conversation, for display. */
  ownerLabel: string;
  /** Send text to the owning agent through the chat's ordinary send path,
   * exactly as if the user had typed it in the composer. Rejects when the
   * send fails (the chat's own failure surfacing has already run). */
  sendPrompt?(text: string): Promise<void>;
};

export type InteractiveElementInstance<Payload = unknown> = {
  /** Stable within its owner (survives restarts and re-renders). */
  id: string;
  /** A registered element type. */
  type: string;
  /** The chat it belongs to (resolver-owned chat identity). */
  ownerKey: string;
  /** The transcript row it came from ("Jump to message"). */
  rowId: string;
  payload: Payload;
  /** Agent-declared at the source, effective user choice inside Render. */
  mode?: InteractiveElementMode;
  host: InteractiveElementHost;
  /** Polite announcement when this element first appears after mount. */
  announcement?: string | null;
};

export type InteractiveElementDescription = {
  /** Visible title and the frame's accessible name. */
  title: string;
  /** Decorative glyph for the title row. */
  glyph: ReactNode;
  /** One-line summary shown in the title row (collapsed form). */
  summary?: ReactNode;
  /** The element is waiting on the user. */
  active: boolean;
  /** Pinned until the user says otherwise. */
  defaultPinned: boolean;
  /** The type has a payload the user could post (including a discussion). */
  canSend?: boolean;
  /** Optional local dismiss behavior. The frame provides a default. */
  dismiss?: { label: string; run(): void } | null;
};

export type InteractiveElementRenderProps<Payload = unknown> = {
  instance: InteractiveElementInstance<Payload>;
  placement: InteractiveElementPlacement;
};

export type InteractiveElementType<Payload = unknown> = {
  Render: ComponentType<InteractiveElementRenderProps<Payload>>;
  /** A hook: may read the type's own stores. Called once per frame render. */
  useDescription(instance: InteractiveElementInstance<Payload>): InteractiveElementDescription;
};

const types = new Map<string, InteractiveElementType>();
const listeners = new Set<() => void>();
let version = 0;

function notify() {
  version += 1;
  for (const listener of [...listeners]) listener();
}

/** Register an element type; the disposer removes only this registration. */
export function registerInteractiveElementType<Payload>(
  type: string,
  definition: InteractiveElementType<Payload>,
): () => void {
  if (!type.trim()) throw new Error("Interactive element type needs a name.");
  const existing = types.get(type);
  if (existing && existing !== definition) {
    throw new Error(`Interactive element type "${type}" is already registered.`);
  }
  // The same definition again: the first registration owns it.
  if (existing) return () => {};
  types.set(type, definition as InteractiveElementType);
  notify();
  return () => {
    if (types.get(type) === definition) {
      types.delete(type);
      notify();
    }
  };
}

export function getInteractiveElementType(type: string): InteractiveElementType | null {
  return types.get(type) ?? null;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useInteractiveElementType(type: string): InteractiveElementType | null {
  useSyncExternalStore(subscribe, () => version, () => version);
  return getInteractiveElementType(type);
}
