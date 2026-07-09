import type {
  SurfaceInstance,
  SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import type { ContextScopeBinding } from "@/ui/workbench/protocol/contextScopeBinding";

export function newPanePickerOpenInput(
  activeMainSurface:
    | Pick<
        SurfaceInstance,
        "paneContextBinding" | "contextScopeBinding" | "sessionId" | "chatBinding"
      >
    | null
    | undefined,
): SurfaceOpenInput {
  const contextScopeBinding =
    activeMainSurface?.contextScopeBinding ??
    contextScopeBindingFromSession(activeMainSurface);
  return {
    kind: "picker",
    title: "New pane",
    placement: "tab",
    regionAffinity: "right",
    ...(activeMainSurface?.paneContextBinding !== undefined
      ? { paneContextBinding: activeMainSurface.paneContextBinding }
      : {}),
    ...(contextScopeBinding !== undefined ? { contextScopeBinding } : {}),
  };
}

function contextScopeBindingFromSession(
  surface:
    | Pick<SurfaceInstance, "sessionId" | "chatBinding">
    | null
    | undefined,
): ContextScopeBinding | undefined {
  if (surface?.sessionId) {
    return {
      mode: "fixed",
      target: { kind: "egregore.session", id: surface.sessionId },
    };
  }
  const subject = surface?.chatBinding?.bindingRef?.subject;
  if (subject?.kind !== "egregore.session") return undefined;
  return {
    mode: "fixed",
    target: subject,
  };
}
