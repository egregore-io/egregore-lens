import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { setPhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { BROWSER_SURFACE_ID } from "@/ui/features/browser/browserSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { openMockupInPane } from "@/ui/workbench/routing/openMockup";
import { openWorkspaceFilesPane } from "@/ui/workbench/routing/openWorkspaceFilesPane";

const PLACES = {
  Files: (layout: LayoutPort) => void openWorkspaceFilesPane(layout, { mode: "edit" }),
  Browser: () => {
    const id = requestPaneActivation(BROWSER_SURFACE_ID, { reveal: true, slot: "right" });
    if (id) setPhoneFilesDrawer(id);
  },
  "Mock-ups": () => void openMockupInPane(null),
};
type Place = keyof typeof PLACES;

/** What the right drawer can show, side by side in its head. */
export function PhoneDrawerPlaces({ current, layout }: { current: Place; layout: LayoutPort }) {
  return (
    <span className="lens-phone-part lens-phone-drawer-places" role="group" aria-label="What the drawer shows">
      {(Object.keys(PLACES) as Place[]).map((place) => (
        <button key={place} type="button" aria-pressed={place === current} onClick={() => { if (place !== current) PLACES[place](layout); }}>{place}</button>
      ))}
    </span>
  );
}
