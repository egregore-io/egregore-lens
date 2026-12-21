import type { ReactNode } from "react";

export type PaletteItemKind =
  | "command"
  | "person"
  | "channel"
  | "session"
  | "profile";

export type PaletteItemTone =
  | "positive"
  | "warning"
  | "danger"
  | "info"
  | "neutral";

/**
 * One searchable item contributed to the workbench Command Palette (Ctrl/Cmd+K).
 * Core remains feature-agnostic: plugins project their own items and open
 * behavior through this port without core naming any concrete extension.
 */
export type PaletteItem = Readonly<{
  /** Stable unique identifier within its provider (host namespaces by plugin id). */
  id: string;
  kind: PaletteItemKind;
  /** Primary display label (e.g. "reviewer", "#general", "Open Settings"). */
  label: string;
  /** Exact-match name variants (e.g. ["reviewer"] or ["general", "#general"]). */
  exactNames?: readonly string[];
  /** Additional searchable terms (e.g. harness, role, "nexus", "#nexus"). */
  keywords?: readonly string[];
  /** Quiet right-hand label when no harness/state metadata is shown. */
  hint?: string;
  /** Deterministic avatar seed rendered with the kernel Identicon primitive. */
  avatarSeed?: string;
  /** Optional leading glyph when no avatar is present. */
  leadingGlyph?: "hash";
  /** Optional harness/type badge for people/agents. */
  harness?: Readonly<{
    label: string;
    mark?: ReactNode;
  }>;
  /** Optional live presence/health state for people/agents. */
  state?: Readonly<{
    label: string;
    tone: PaletteItemTone;
  }>;
  /** Hide from the empty-query list; the item only appears once the user types
   * (e.g. the many "Settings: <row>" items). */
  searchOnly?: boolean;
  /** Millisecond epoch timestamp of last activity or visit (higher = more recent). */
  recentAt?: number | null;
  /** Action invoked when the user presses Enter or clicks this item. */
  run(): void;
}>;

export type PaletteItemSource = Readonly<{
  /** Current items. Unchanged snapshots should retain their array identity. */
  getSnapshot(): readonly PaletteItem[];
  subscribe(listener: () => void): () => void;
  /** Optional non-blocking refresh triggered when the Command Palette opens. */
  refresh?(): void | Promise<void>;
}>;
