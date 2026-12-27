import {
  createContext,
  useContext,
  useMemo,
  type ReactNode,
} from "react";
import type { LensRuntimeContract } from "./LensRuntimeContract";

const LensRuntimeContext = createContext<LensRuntimeContract | null>(null);

let installedRuntime: LensRuntimeContract | null = null;

// Every installation is a new visit, the same runtime installed again included
// (A to B to A is three visits). Feature paths that must not outlive the
// runtime they started on compare this number (Action Board columns, stories,
// column moves and the assistant's capture; board split (a)).
let installs = 0;

type RuntimeInstallListener = (runtime: LensRuntimeContract, visit: number) => void;
const runtimeInstallListeners = new Set<RuntimeInstallListener>();

export function installLensRuntime(runtime: LensRuntimeContract): void {
  installs += 1;
  installedRuntime = runtime;
  for (const listener of [...runtimeInstallListeners]) {
    listener(runtime, installs);
  }
}

export function getInstalledLensRuntimeOptional(): LensRuntimeContract | null {
  return installedRuntime;
}

export function onLensRuntimeInstalled(listener: RuntimeInstallListener): () => void {
  runtimeInstallListeners.add(listener);
  if (installedRuntime) {
    listener(installedRuntime, installs);
  }
  return () => {
    runtimeInstallListeners.delete(listener);
  };
}

/** The current runtime installation's number: a new visit on every install. */
export function lensRuntimeVisit(): number {
  return installs;
}

/** The installation number for `runtime` when it is the active installation, else null. */
export function lensRuntimeVisitFor(
  runtime: LensRuntimeContract | null | undefined,
): number | null {
  return runtime && runtime === installedRuntime ? installs : null;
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
