import type {
  SurfaceInstance,
  SurfaceOpenInput,
} from "@/ui/workbench/protocol";

export function newPanePickerOpenInput(
  activeMainSurface:
    | Pick<SurfaceInstance, "paneContextBinding" | "contextScopeBinding">
    | null
    | undefined,
): SurfaceOpenInput {
  return {
    kind: "picker",
    title: "New pane",
    placement: "tab",
    regionAffinity: "right",
    ...(activeMainSurface?.paneContextBinding !== undefined
      ? { paneContextBinding: activeMainSurface.paneContextBinding }
      : {}),
    ...(activeMainSurface?.contextScopeBinding !== undefined
      ? { contextScopeBinding: activeMainSurface.contextScopeBinding }
      : {}),
  };
}
