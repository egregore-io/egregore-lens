import type {
  ContainerActions,
  ContainerContract,
} from "./types";
import type {
  FloatingWindowState,
  WindowBounds,
} from "../protocol/panes";

export type BuildContainerContractInput = {
  kind: ContainerContract["kind"];
  title: string;
  bounds?: WindowBounds;
  state?: FloatingWindowState;
  zIndex?: number;
  chrome: ContainerContract["chrome"];
  actions: ContainerActions;
};

export function buildContainerContract(
  input: BuildContainerContractInput,
): ContainerContract {
  return {
    kind: input.kind,
    title: input.title,
    ...(input.bounds !== undefined ? { bounds: input.bounds } : {}),
    ...(input.state !== undefined ? { state: input.state } : {}),
    ...(input.zIndex !== undefined ? { zIndex: input.zIndex } : {}),
    chrome: input.chrome,
    actions: input.actions,
  };
}
