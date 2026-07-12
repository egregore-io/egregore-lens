import { createContext, useContext, type ReactNode } from "react";

export type ComposerFollowUpMode = "queue" | "steer";

const ComposerFollowUpModeContext = createContext<ComposerFollowUpMode | null>(
  null,
);
const ComposerIntentContext = createContext<
  ((hasIntent: boolean) => void) | null
>(null);

export function ComposerFollowUpModeProvider({
  children,
  mode,
  onIntentChange,
}: {
  children: ReactNode;
  mode: ComposerFollowUpMode;
  onIntentChange?: (hasIntent: boolean) => void;
}) {
  return (
    <ComposerFollowUpModeContext.Provider value={mode}>
      <ComposerIntentContext.Provider value={onIntentChange ?? null}>
        {children}
      </ComposerIntentContext.Provider>
    </ComposerFollowUpModeContext.Provider>
  );
}

/** Active steer-capable lanes default to immediate redirection (C26 I9). */
export function useComposerFollowUpMode(): ComposerFollowUpMode {
  return useContext(ComposerFollowUpModeContext) ?? "steer";
}

/** Reports whether the composer has draft/attachment intent to its aux bar. */
export function useReportComposerIntent():
  | ((hasIntent: boolean) => void)
  | null {
  return useContext(ComposerIntentContext);
}
