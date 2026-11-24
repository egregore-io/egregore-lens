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
  useDecisionWriter,
  useOpenDecisionsReader,
} from "@/ui/extensions/host";
import { officialProjectIntegration } from "./projectDependencyState";
import {
  admitDecidedDecisions,
  admitProjectDecisionsSnapshot,
  DECIDED_PAGE_SIZE,
  NEEDS_YOU_PAGE_SIZE,
  type AdmittedDecision,
  type DecidedDecision,
  type DecidedView,
  type DecisionAnswer,
  type DecisionWriteOutcome,
  type NeedsYouView,
} from "./projectDecisions";

export type ProjectOpenDecisions = Readonly<{
  view: NeedsYouView;
  /** Only while `failed` or `stale`: one more read of the same owner. */
  retry: (() => void) | null;
  /**
   * Answer the open decision the user is looking at. Null when this window
   * has no write door. The decision id and the revision of the row shown are
   * sent; the store commits only at that revision. Nothing is shown as
   * decided before the store says so.
   */
  answer: ((decision: AdmittedDecision, answer: DecisionAnswer) => Promise<DecisionWriteOutcome>) | null;
  /** Reopen a decided decision at the revision shown. Null like `answer`. */
  reopen: ((decision: DecidedDecision) => Promise<DecisionWriteOutcome>) | null;
  /** The scope's decided decisions, newest first; unknown is never empty. */
  decided: DecidedView;
}>;

const DECIDED_UNAVAILABLE: DecidedView = Object.freeze({ state: "unavailable" as const });
const DECIDED_LOADING: DecidedView = Object.freeze({ state: "loading" as const });

function refusalWords(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "The store refused the change.";
}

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

  // --- Writes and the decided list ------------------------------------------
  //
  // One generation per (writer, scope): a late answer of an older scope or
  // runtime is dropped. The decided list is re-read after every write here
  // and whenever the open list's source notifies (a change anywhere in the
  // store), single-flight with one trailing read.
  const writer = useDecisionWriter();
  const [decided, setDecided] = useState<DecidedView>(DECIDED_LOADING);
  const decidedRun = useRef<{ key: object; reading: boolean; again: boolean } | null>(null);
  const decidedKey = useMemo(() => ({ writer, scopeKey }), [writer, scopeKey]);

  const readDecided = useCallback(() => {
    if (!writer || scopeKey === null) return;
    let run = decidedRun.current;
    if (!run || run.key !== decidedKey) {
      run = { key: decidedKey, reading: false, again: false };
      decidedRun.current = run;
    }
    if (run.reading) {
      run.again = true;
      return;
    }
    const mine = run;
    mine.reading = true;
    void (async () => {
      try {
        do {
          mine.again = false;
          let next: DecidedView;
          try {
            const page = await writer.listDecided({ projectId }, DECIDED_PAGE_SIZE);
            next = admitDecidedDecisions(page, projectId);
          } catch (error) {
            next = Object.freeze({ state: "failed" as const, error: refusalWords(error) });
          }
          if (decidedRun.current !== mine) return;
          setDecided((previous) =>
            next.state === "failed" && previous.state === "current"
              ? Object.freeze({ ...previous, state: "stale" as const, error: next.error })
              : next.state === "failed" && previous.state === "stale"
                ? Object.freeze({ ...previous, error: next.error })
                : next,
          );
        } while (mine.again && decidedRun.current === mine);
      } finally {
        mine.reading = false;
      }
    })();
  }, [decidedKey, projectId, scopeKey, writer]);

  useEffect(() => {
    decidedRun.current = null;
    if (!writer || scopeKey === null) {
      setDecided(DECIDED_UNAVAILABLE);
      return;
    }
    setDecided(DECIDED_LOADING);
    readDecided();
    return () => {
      decidedRun.current = null;
    };
  }, [readDecided, scopeKey, writer]);

  // The open list's source notified: something in the store changed.
  const openReadAt = view.state === "current" || view.state === "stale" ? view.readAt : 0;
  const seenOpenRead = useRef(0);
  useEffect(() => {
    if (openReadAt === 0 || seenOpenRead.current === openReadAt) return;
    const first = seenOpenRead.current === 0;
    seenOpenRead.current = openReadAt;
    if (!first) readDecided();
  }, [openReadAt, readDecided]);

  const refreshOpen = useCallback(() => {
    if (!owner || !capture || !captureIsCurrent(capture)) return;
    try {
      capture.source.refresh(owner);
    } catch {
      setFault({ owner, reason: "refresh threw" });
    }
  }, [capture, owner]);

  const write = useCallback(
    async (
      ref: string,
      send: () => Promise<{ status: "ok" | "conflict" }>,
    ): Promise<DecisionWriteOutcome> => {
      let outcome: DecisionWriteOutcome;
      try {
        const result = await send();
        outcome =
          result.status === "ok"
            ? { ok: true }
            : { ok: false, message: `${ref} changed while you were looking at it. It was read again; nothing was recorded.` };
      } catch (error) {
        outcome = { ok: false, message: refusalWords(error) };
      }
      // Success, conflict or refusal: show what the store holds now.
      refreshOpen();
      readDecided();
      return outcome;
    },
    [readDecided, refreshOpen],
  );

  const answer = useCallback(
    (decision: AdmittedDecision, given: DecisionAnswer) =>
      write(decision.ref, () =>
        writer!.answer(
          decision.id,
          decision.revision,
          given.kind === "option"
            ? { via: "change", option_key: given.key }
            : { via: "change", text: given.text },
        ),
      ),
    [write, writer],
  );
  const reopen = useCallback(
    (decision: DecidedDecision) => write(decision.ref, () => writer!.reopen(decision.id, decision.revision)),
    [write, writer],
  );
  const canWrite = writer !== null && owner !== null && !faultReason;

  return useMemo(
    () => ({
      view,
      retry: canRetry ? retry : null,
      answer: canWrite ? answer : null,
      reopen: canWrite ? reopen : null,
      decided,
    }),
    [answer, canRetry, canWrite, decided, reopen, retry, view],
  );
}
