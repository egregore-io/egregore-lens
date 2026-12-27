import { createContext, useContext } from "react";

/** What one row says: its name, a line under it, and other names for its choices. */
export type RowWords = Readonly<{ label?: string; hint?: string; options?: Readonly<Record<string, string>> }>;

/**
 * The quiet look of a settings page: one style of row, one control for each job, plain words.
 * The page's frame decides about it; without it every control keeps its own form.
 */
export type SettingsLook = Readonly<{
  rows: Readonly<Record<string, RowWords>>;
  /** A page inside the page is open, with a head of its own. */
  onInner?: (open: boolean) => void;
}>;

export const SettingsLookContext = createContext<SettingsLook | null>(null);

export function useSettingsLook(): SettingsLook | null {
  return useContext(SettingsLookContext);
}
