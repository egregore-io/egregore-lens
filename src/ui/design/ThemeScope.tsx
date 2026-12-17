import { createContext, useContext, useMemo, type ReactNode } from "react";

// Semantic attributes only. The owner maps its registered variants to Lens
// variables in its own stylesheet. Portals keep React context but lose DOM ancestry.
export type ThemeAttributes = Readonly<Record<`data-${string}`, string>>;
const Scope = createContext<ThemeAttributes | null>(null);

export function ThemeScope({ value, children }: { value: ThemeAttributes | null; children: ReactNode }) {
  const attributes = useMemo(() => {
    if (!value) return null;
    const entries = Object.entries(value).filter(([key, variant]) =>
      /^data-[a-z][a-z0-9-]*$/.test(key) && typeof variant === "string");
    return entries.length ? { ...Object.fromEntries(entries), "data-lens-theme-scope": "" } : null;
  }, [value]);
  return <Scope.Provider value={attributes}>{children}</Scope.Provider>;
}

export function useThemeScopeProps(): ThemeAttributes {
  return useContext(Scope) ?? {};
}
