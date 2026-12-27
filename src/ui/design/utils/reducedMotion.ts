import { useEffect, useMemo, useState } from "react";

/** True while the system asks for less motion. */
export function useReducedMotion(): boolean {
  const media = useMemo(() => window.matchMedia?.("(prefers-reduced-motion: reduce)"), []);
  const [reduced, setReduced] = useState(!!media?.matches);
  useEffect(() => {
    if (!media) return;
    const sync = () => setReduced(media.matches);
    media.addEventListener?.("change", sync);
    sync();
    return () => media.removeEventListener?.("change", sync);
  }, [media]);
  return reduced;
}
