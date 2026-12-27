import { useEffect, useSyncExternalStore } from "react";
import {
  registeredExtensionIsDisabled,
  type ProjectIntegrationActivationSnapshot,
} from "@/ui/extensions/host";
import {
  officialProjectIntegration,
  officialProjectPluginId,
  resolveProjectDependency,
  type OfficialProjectIntegrationId,
  type OwnedProjectIntegration,
  type ProjectDependencyLifecycleState,
} from "./projectDependencyState";

const READY_ACTIVATION: ProjectIntegrationActivationSnapshot = { status: "ready" };
const subscribeNever = () => () => undefined;
const readReadyActivation = () => READY_ACTIVATION;

/**
 * The readiness of one official project integration (activation, disabled,
 * missing, incompatible), shared by the Overview's widgets and the project
 * page's Action Board tab. Activates an idle integration once.
 */
export function useProjectDependency(
  integrations: readonly OwnedProjectIntegration[],
  id: OfficialProjectIntegrationId,
) {
  const owned = officialProjectIntegration(integrations, id);
  const activation = owned?.integration.activation;
  const snapshot = useSyncExternalStore(
    activation?.subscribe ?? subscribeNever,
    activation?.getSnapshot ?? readReadyActivation,
    activation?.getSnapshot ?? readReadyActivation,
  );
  useEffect(() => {
    if (snapshot.status === "idle") activation?.activate();
  }, [activation, snapshot.status]);
  const lifecycle: ProjectDependencyLifecycleState = !owned &&
    registeredExtensionIsDisabled(officialProjectPluginId(id))
    ? { status: "disabled" }
    : snapshot.status === "error"
      ? {
          status: "error",
          message: snapshot.message,
          retry: () => activation?.retry(),
        }
      : { status: snapshot.status };
  return resolveProjectDependency(integrations, id, lifecycle);
}
