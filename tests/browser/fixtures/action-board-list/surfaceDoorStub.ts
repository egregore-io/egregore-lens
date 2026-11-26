// Record surface opens when exercising the project tab outside the workbench.
export * from "../../../../src/stores/extensions/extensionStore";

export function useOpenTiledExtensionSurface() {
  return (extensionId: string, surfaceId: string) => {
    window.dispatchEvent(new CustomEvent("fixture-surface", { detail: { extensionId, surfaceId } }));
    return surfaceId;
  };
}
