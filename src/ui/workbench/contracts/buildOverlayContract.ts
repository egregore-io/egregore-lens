import type {
  OverlayContract,
  OverlayHostContract,
} from "./types";

export type BuildOverlayContractInput = OverlayContract;

export function buildOverlayContract(
  input: BuildOverlayContractInput,
): OverlayContract {
  return input;
}

export function createOverlayHost(
  initialOverlays: OverlayContract[] = [],
): OverlayHostContract {
  const overlays = new Map(
    initialOverlays.map((overlay) => [overlay.id, overlay]),
  );
  return {
    list() {
      return Array.from(overlays.values());
    },
    open(overlay) {
      overlays.set(overlay.id, overlay);
    },
    close(overlayId) {
      overlays.delete(overlayId);
    },
  };
}
