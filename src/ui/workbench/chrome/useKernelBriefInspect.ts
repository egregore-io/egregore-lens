import { useEffect } from "react";
import { useLayoutPort } from "@/stores/workbench/layout";

// Kernel claimer for the ⓘ seam (Earl: ⓘ IS the session brief; the rail
// inspector is its home, never a modal). `lens:session-inspect` fires
// cancelable from AppHeader; extension lanes (nexus agent briefs) claim it
// for their own sessions. This claims the PLAIN KERNEL CHAT case: active
// main surface is a chat → open the kernel brief as a page surface in the
// right rail. Anything else stays unclaimed so the modal fallback still
// catches dead ends.
export function useKernelBriefInspect() {
  const layout = useLayoutPort();
  useEffect(() => {
    const onInspect = (event: Event) => {
      if (event.defaultPrevented) return;
      const mainId = layout.state.regions.main.activeSurfaceId;
      const main = mainId ? layout.state.surfaces[mainId] : null;
      if (!main || main.kind !== "chat") return;
      event.preventDefault();
      layout.openSurface({
        kind: "page",
        title: "Brief",
        placement: "tab",
        regionAffinity: "right",
        params: { contributionId: "session_brief" },
      });
    };
    window.addEventListener("lens:session-inspect", onInspect);
    return () => window.removeEventListener("lens:session-inspect", onInspect);
  }, [layout]);
}
