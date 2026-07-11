import { createContext, useContext, type ReactNode } from "react";

export type ComposerFollowUpMode = "queue" | "steer";

const ComposerFollowUpModeContext = createContext<ComposerFollowUpMode | null>(
  null,
);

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

/** Active steer-capable lanes default to immediate redirection (C26 I9). */
export function useComposerFollowUpMode(): ComposerFollowUpMode {
  return useContext(ComposerFollowUpModeContext) ?? "steer";
}
