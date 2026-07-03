import {
  createContext,
  useContext,
  useMemo,
  type ReactNode,
} from "react";
import type { LensRuntimeContract } from "./LensRuntimeContract";

const LensRuntimeContext = createContext<LensRuntimeContract | null>(null);

let installedRuntime: LensRuntimeContract | null = null;

export function installLensRuntime(runtime: LensRuntimeContract): void {
  installedRuntime = runtime;
}

export function getLensRuntime(): LensRuntimeContract {
  if (!installedRuntime) {
    throw new Error("Lens runtime has not been installed.");
  }
  return installedRuntime;
}

export function useLensRuntime(): LensRuntimeContract {
  const runtime = useContext(LensRuntimeContext) ?? installedRuntime;
  if (!runtime) {
    throw new Error("Lens runtime has not been installed.");
  }
  return runtime;
}

/** Null outside a runtime — for CONTRACT-RENDERED leaves that must degrade
 * (hide the capability) instead of crashing when no runtime exists. */
export function useLensRuntimeOptional(): LensRuntimeContract | null {
  return useContext(LensRuntimeContext) ?? installedRuntime ?? null;
}

export function LensRuntimeProvider({
  children,
  runtime,
}: {
  children: ReactNode;
  runtime: LensRuntimeContract;
}) {
  const stableRuntime = useMemo(() => {
    installLensRuntime(runtime);
    return runtime;
  }, [runtime]);

  return (
    <LensRuntimeContext.Provider value={stableRuntime}>
      {children}
    </LensRuntimeContext.Provider>
  );
}
