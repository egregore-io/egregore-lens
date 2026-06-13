import type {
  DiagnosticContract,
  OverlayHostContract,
  WindowCompositionContract,
  WindowCompositionSeed,
  WorkbenchHostContract,
  WorkbenchHostKind,
} from "./types";
import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";

export type BuildHostContractInput = {
  kind: WorkbenchHostKind;
  runtime: LensRuntimeContract;
  overlays: OverlayHostContract;
  diagnostics?: DiagnosticContract;
  createComposition(input: WindowCompositionSeed): WindowCompositionContract;
};

export function buildHostContract(
  input: BuildHostContractInput,
): WorkbenchHostContract {
  return {
    kind: input.kind,
    runtime: input.runtime,
    overlays: input.overlays,
    diagnostics: input.diagnostics ?? { enabled: false },
    createComposition: input.createComposition,
  };
}
