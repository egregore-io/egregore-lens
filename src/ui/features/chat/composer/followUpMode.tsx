import { createContext, useContext, type ReactNode } from "react";

export type ComposerFollowUpMode = "queue" | "steer";

const ComposerFollowUpModeContext =
  createContext<ComposerFollowUpMode | null>(null);

export function ComposerFollowUpModeProvider({
  children,
  mode,
}: {
  children: ReactNode;
  mode: ComposerFollowUpMode;
}) {
  return (
    <ComposerFollowUpModeContext.Provider value={mode}>
      {children}
    </ComposerFollowUpModeContext.Provider>
  );
}

/** Queue is the safe boundary default when a composer has no auxiliary bar. */
export function useComposerFollowUpMode(): ComposerFollowUpMode {
  return useContext(ComposerFollowUpModeContext) ?? "queue";
}
