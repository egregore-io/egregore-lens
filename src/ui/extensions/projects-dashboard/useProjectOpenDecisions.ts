import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  ProjectDecisionsOwner,
  ProjectDecisionsScope,
  ProjectDecisionsSource,
  ProjectIntegrationActivation,
  ProjectIntegrationContribution,
} from "@/ports";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  surfaceUserActionError,
  useOpenDecisionsReader,
} from "@/ui/extensions/host";
import { officialProjectIntegration } from "./projectDependencyState";
import {
  admitProjectDecisionsSnapshot,
  NEEDS_YOU_PAGE_SIZE,
  type NeedsYouView,
} from "./projectDecisions";

export type ProjectOpenDecisions = Readonly<{
  view: NeedsYouView;
  /** Only while `failed` or `stale`: one more read of the same owner. */
  retry: (() => void) | null;
}>;

type Capture = Readonly<{
  contribution: ProjectIntegrationContribution;
  source: ProjectDecisionsSource;
  activation: ProjectIntegrationActivation | undefined;
}>;

const UNAVAILABLE: NeedsYouView = Object.freeze({ state: "unavailable" as const });
const LOADING: NeedsYouView = Object.freeze({ state: "loading" as const });
const subscribeNever = () => () => undefined;
const readyStatus = () => "ready";

/** The official Action Board contribution's `decisions` and `activation`, each read once. */
function captureSource(): Capture | null {
  try {
    const contribution = officialProjectIntegration(listRegisteredProjectIntegrations(), "action-board")?.integration;
    if (!contribution) return null;
    const source = contribution.decisions;
    const activation = contribution.activation;
    if (!source || typeof source !== "object") return null;
    return Object.freeze({ contribution, source, activation });
  } catch {
    return null;
  }
}

function activationStatus(activation: ProjectIntegrationActivation | undefined): string {
  if (!activation) return "ready";
  try {
    return String(activation.getSnapshot().status);
  } catch {
    return "error";
  }
}

/** Host state only: the registry still holds the captured contribution and it is ready. */
function captureIsCurrent(capture: Capture): boolean {
  try {
    const current = officialProjectIntegration(listRegisteredProjectIntegrations(), "action-board")?.integration;
    return current === capture.contribution && activationStatus(capture.activation) === "ready";
  } catch {
    return false;
  }
}

function report(reason: string) {
  surfaceUserActionError(new Error(`[projects] Action Board decisions source ${reason}.`), {
    area: "projects.decisions",
    action: "lens.action-board:decisions.read",
    message: "Could not show decisions",
    details: { reason },
    toast: false,
  });
}

/**
 * Open decisions for one dashboard scope from the Action Board's host-only
 * `decisions` source (C35 "Decisions source"). Nothing here names Action
 * Board code: the source is found in the registry by the official owner id.
 *
 * - The OWNER is built here per capture (registry contribution, runtime-bound
 *   reader from the host door, scope) and frozen; its identity is the
 *   generation, so a new runtime, scope or registry entry never inherits an
 *   older one's rows.
 * - Currency is checked from host state before subscribing, on every
 *   notification and before Retry.
 * - Only an admitted snapshot of the CURRENT owner is shown.
 * - A provider fault (a throw from subscribe, getSnapshot or refresh, or a
 *   refused snapshot) is `unavailable` with ONE host-owned report per owner
 *   (fixed reason, no provider value, no toast). A backend refusal is a
 *   `failed` or `stale` snapshot, shown and never reported.
 */
export function useProjectOpenDecisions(scope: ProjectDecisionsScope | null): ProjectOpenDecisions {
  const registryRevision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  // registryRevision decides when to re-capture.
  const capture = useMemo(() => captureSource(), [registryRevision]);
  const activation = capture?.activation;
  const subscribeActivation = useCallback(
    (listener: () => void) => {
      if (!activation) return () => undefined;
      try {
        const unsubscribe = activation.subscribe(listener);
        return () => {
          try {
            if (typeof unsubscribe === "function") unsubscribe();
          } catch {
            // A provider's failing cleanup stays inside the provider.
          }
        };
      } catch {
        return () => undefined;
      }
    },
    [activation],
  );
  const readActivation = useCallback(() => activationStatus(activation), [activation]);
  const status = useSyncExternalStore(
    activation ? subscribeActivation : subscribeNever,
    activation ? readActivation : readyStatus,
    activation ? readActivation : readyStatus,
  );
  const reader = useOpenDecisionsReader();
  const projectId = scope?.kind === "project" ? scope.projectId : null;
  const scopeKey = scope === null ? null : scope.kind === "all" ? "all" : `project:${scope.projectId}`;

  const owner = useMemo<ProjectDecisionsOwner | null>(() => {
    if (!capture || !reader || scopeKey === null || status !== "ready") return null;
    const ownerScope: ProjectDecisionsScope = Object.freeze(
      projectId === null ? { kind: "all" as const } : { kind: "project" as const, projectId },
    );
    return Object.freeze({
      scope: ownerScope,
      limit: NEEDS_YOU_PAGE_SIZE,
      readFirstPage: () => reader({ projectId }, NEEDS_YOU_PAGE_SIZE),
    });
  }, [capture, projectId, reader, scopeKey, status]);

  const [, setEpoch] = useState(0);
  const [fault, setFault] = useState<{ owner: ProjectDecisionsOwner; reason: string } | null>(null);
  const reported = useRef(new WeakSet<ProjectDecisionsOwner>());

  useEffect(() => {
    if (!owner || !capture) return;
    let live = true;
    if (!captureIsCurrent(capture)) return;
    let unsubscribe: (() => void) | null = null;
    try {
      const result = capture.source.subscribe(owner, () => {
        if (!live || !captureIsCurrent(capture)) return;
        setEpoch((value) => value + 1);
      });
      if (typeof result === "function") unsubscribe = result;
    } catch {
      setFault({ owner, reason: "subscribe threw" });
    }
    // The source holds this owner now: read its first snapshot.
    setEpoch((value) => value + 1);
    return () => {
      live = false;
      try {
        unsubscribe?.();
      } catch {
        // A provider's failing cleanup stays inside the provider.
      }
    };
  }, [capture, owner]);

  // Render: the current owner's snapshot, admitted, or a fault.
  let view: NeedsYouView = UNAVAILABLE;
  let renderFault: string | null = null;
  const effectFault = fault && fault.owner === owner ? fault.reason : null;
  if (owner && capture && !effectFault) {
    let raw: unknown;
    let threw = false;
    try {
      raw = capture.source.getSnapshot(owner);
    } catch {
      threw = true;
    }
    if (threw) {
      renderFault = "getSnapshot threw";
    } else if (raw === null || raw === undefined) {
      // Not subscribed yet (first render) or not read yet.
      view = LOADING;
    } else {
      const admitted = admitProjectDecisionsSnapshot(raw, owner);
      if (admitted.ok) view = admitted.view;
      else renderFault = `snapshot refused: ${admitted.reason}`;
    }
  }
  const faultReason = effectFault ?? renderFault;
  if (faultReason) view = UNAVAILABLE;

  useEffect(() => {
    if (!owner || !faultReason || reported.current.has(owner)) return;
    reported.current.add(owner);
    report(faultReason);
  }, [faultReason, owner]);

  const canRetry = !faultReason && (view.state === "failed" || view.state === "stale");
  const retry = useCallback(() => {
    if (!owner || !capture || !captureIsCurrent(capture)) return;
    try {
      capture.source.refresh(owner);
    } catch {
      setFault({ owner, reason: "refresh threw" });
    }
  }, [capture, owner]);

  return useMemo(() => ({ view, retry: canRetry ? retry : null }), [canRetry, retry, view]);
}
