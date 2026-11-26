import { useCallback, useLayoutEffect, useMemo } from "react";
import type { InteractiveElementHost } from "./interactiveElementRegistry";

/** A retained body handler loses its transport when its placement or authority changes. */
export function useInteractiveSender(sender: InteractiveElementHost["sendPrompt"]) {
  const binding = useMemo(() => ({ sender, active: false }), [sender]);
  useLayoutEffect(() => {
    binding.active = true;
    return () => { binding.active = false; };
  }, [binding]);
  return useCallback((text: string) => {
    if (!binding.active || !binding.sender) return Promise.reject(new Error("This element is display only."));
    return binding.sender(text);
  }, [binding]);
}
