import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  ProjectDecisionsOwner,
  ProjectDecisionsScope,
  ProjectDecisionsSource,
  ProjectIntegrationActivation,
  ProjectIntegrationContribution,
} from "@/ports";
import { humanErrorMessage } from "@/lib/humanErrors";
import { reportRendererFailure } from "@/lib/rendererLog";
import {
  applyOptimisticDecision,
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  surfaceUserActionError,
  upsertDecisionEntities,
  upsertDecisionEntity,
  useDecisionWriter,
  useOpenDecisionsReader,
} from "@/ui/extensions/host";
import type { ActionDecision } from "@/runtime/types/projects";
import { officialProjectIntegration } from "./projectDependencyState";
import {
  admitDecidedDecisions,
  admitProjectDecisionsSnapshot,
  DECIDED_PAGE_SIZE,
  NEEDS_YOU_PAGE_SIZE,
  type AdmittedDecision,
  type DecidedView,
  type DecisionAtRevision,
  type DecisionNotice,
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
  answer:
    | ((
        decision: AdmittedDecision,
        answer: DecisionAnswer,
        /**
         * Run once the store has recorded the answer and BEFORE the lists are
         * read again: the card is still on screen then, so what it does here
         * (telling the agent) is not cut off by the card leaving the list.
         */
        onceRecorded?: () => Promise<void>,
      ) => Promise<DecisionWriteOutcome>)
    | null;
  /** The project visit and writer that may undo an answer. Stable across read page sizes. */
  undoScope?: object | null;
  /** Reopen a decided or removed decision at the revision given. Null like `answer`. */
  reopen: ((decision: DecisionAtRevision) => Promise<DecisionWriteOutcome>) | null;
  /** Take an open decision off the board at the revision shown; `reopen` puts it back. Null like `answer`. */
  remove: ((decision: AdmittedDecision) => Promise<DecisionWriteOutcome>) | null;
  /** The scope's decided decisions, newest first; unknown is never empty. */
  decided: DecidedView;
  /** Only while the decided list is `failed` or `stale`: one more read of it. */
  retryDecided: (() => void) | null;
  /**
   * The last recorded answer or removal in THIS scope, for the panel to say.
   * It is kept with the scope it happened in: another project never shows it,
   * and it outlives the card and an emptied list.
   */
  notice: DecisionNotice | null;
  setNotice: (notice: DecisionNotice | null) => void;
}>;

const DECIDED_UNAVAILABLE: DecidedView = Object.freeze({ state: "unavailable" as const });
const DECIDED_LOADING: DecidedView = Object.freeze({ state: "loading" as const });

function refusalWords(error: unknown): string {
  return humanErrorMessage(error, "The store refused the change.");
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
export function useProjectOpenDecisions(scope: ProjectDecisionsScope | null, allPages = false, includeDecided = true): ProjectOpenDecisions {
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
    const limit = allPages ? 100 : NEEDS_YOU_PAGE_SIZE;
    return Object.freeze({
      scope: ownerScope, limit,
      readFirstPage: () => reader({ projectId }, limit),
      ...(allPages ? { readNextPage: (cursor: string) => reader({ projectId }, limit, cursor) } : {}),
    });
  }, [allPages, capture, projectId, reader, scopeKey, status]);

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
  // One KEY per (writer, owner): the owner object is already one generation
  // of registry entry, runtime and scope. The key exists only while the open
  // list is usable (a writer, an owner, no provider fault); with no key there
  // is no write, no decided read and no decided row. `activeKey` holds the
  // key of the mounted, current render: a read or a write that settles after
  // the scope, the runtime or the Action Board changed finds another key
  // there and touches nothing. Decided state is stored WITH its key and shown
  // only under that key, so one scope never shows another's rows.
  const writer = useDecisionWriter();
  const usable = writer !== null && owner !== null && !faultReason;
  const key = useMemo(() => (usable ? Object.freeze({ writer, owner }) : null), [owner, usable, writer]);
  // Paging changes the read owner. The same project visit and writer still
  // own the confirmed answer, including when Overview remounts after another tab.
  const undoScope = useMemo(() => usable ? Object.freeze({}) : null, [capture, reader, scopeKey, usable, writer]);
  const activeKey = useRef<object | null>(null);
  const [decidedState, setDecidedState] = useState<{ key: object; view: DecidedView } | null>(null);
  const decidedRuns = useRef(new WeakMap<object, { reading: boolean; again: boolean }>());

  const readDecided = useCallback(
    (forKey: object | null) => {
      if (!includeDecided || !forKey || !writer || activeKey.current !== forKey) return;
      let run = decidedRuns.current.get(forKey);
      if (!run) {
        run = { reading: false, again: false };
        decidedRuns.current.set(forKey, run);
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
              const rawDecided = await writer.listDecided({ projectId }, DECIDED_PAGE_SIZE);
              if (Array.isArray(rawDecided?.decisions)) upsertDecisionEntities(rawDecided.decisions);
              next = admitDecidedDecisions(rawDecided, projectId);
            } catch (error) {
              reportRendererFailure(
                "action_board.decisions.read_failed",
                "lens.projects.decisions",
                "decided decisions list read failed",
                { error, details: { projectId } },
              );
              next = Object.freeze({ state: "failed" as const, error: refusalWords(error) });
            }
            if (activeKey.current !== forKey) return;
            setDecidedState((previous) => {
              const last = previous && previous.key === forKey ? previous.view : null;
              if (next.state === "failed" && last && (last.state === "current" || last.state === "stale")) {
                // The last list read, marked: never empty, never current.
                return { key: forKey, view: Object.freeze({ ...last, state: "stale" as const, error: next.error }) };
              }
              return { key: forKey, view: next };
            });
          } while (mine.again && activeKey.current === forKey);
        } finally {
          mine.reading = false;
        }
      })();
    },
    [includeDecided, projectId, writer],
  );

  useEffect(() => {
    activeKey.current = key;
    readDecided(key);
    return () => {
      if (activeKey.current === key) activeKey.current = null;
    };
  }, [key, readDecided]);

  // The open list was read again: something in the store may have changed.
  const openReadAt = view.state === "current" || view.state === "stale" ? view.readAt : 0;
  const seenOpenRead = useRef<{ key: object | null; at: number }>({ key: null, at: 0 });
  useEffect(() => {
    const seen = seenOpenRead.current;
    if (seen.key === key && seen.at === openReadAt) return;
    const sameKey = seen.key === key;
    seenOpenRead.current = { key, at: openReadAt };
    // The key's own effect made the first read; this is for later re-reads.
    if (sameKey && openReadAt !== 0) readDecided(key);
  }, [key, openReadAt, readDecided]);

  const decided: DecidedView =
    !includeDecided || key === null ? DECIDED_UNAVAILABLE : decidedState && decidedState.key === key ? decidedState.view : DECIDED_LOADING;

  // Cards held on screen while their own step finishes, kept with their scope.
  const [held, setHeld] = useState<{ key: object | null; cards: readonly AdmittedDecision[] }>({ key: null, cards: [] });
  const holdCard = useCallback(
    (decision: AdmittedDecision) => {
      setHeld((current) => ({
        key,
        cards: [...(current.key === key ? current.cards : []).filter((card) => card.id !== decision.id), decision],
      }));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        setHeld((current) =>
          current.key === key ? { key, cards: current.cards.filter((card) => card.id !== decision.id) } : current,
        );
      };
    },
    [key],
  );
  const heldCards = key !== null && held.key === key ? held.cards : [];
  // The view the panel draws: the store's open decisions, plus any held card
  // the store no longer lists. The count stays the store's, never below the
  // rows drawn.
  const shownView = useMemo<NeedsYouView>(() => {
    if (heldCards.length === 0 || (view.state !== "current" && view.state !== "stale")) return view;
    const extra = heldCards.filter((card) => !view.decisions.some((decision) => decision.id === card.id));
    if (extra.length === 0) return view;
    const decisions = Object.freeze([...view.decisions, ...extra]);
    return Object.freeze({ ...view, decisions, openTotal: Math.max(view.openTotal, decisions.length) });
  }, [heldCards, view]);

  const write = useCallback(
    async (
      forKey: object | null,
      decisionId: string,
      ref: string,
      optimisticPatch: Partial<ActionDecision> | null,
      send: () => Promise<{ status: "ok" | "conflict"; decision?: ActionDecision | { revision?: unknown } }>,
      onceRecorded?: () => Promise<void>,
      release?: () => void,
    ): Promise<DecisionWriteOutcome> => {
      if (!forKey || activeKey.current !== forKey || !capture || !captureIsCurrent(capture)) {
        release?.();
        return { ok: false, message: "Decisions changed in this window. Nothing was recorded." };
      }
      const optimistic = optimisticPatch ? applyOptimisticDecision(decisionId, optimisticPatch) : null;
      let outcome: DecisionWriteOutcome;
      try {
        const result = await send();
        const confirmedDecision =
          result.decision && typeof result.decision === "object" && "id" in result.decision && "ref" in result.decision
            ? (result.decision as ActionDecision)
            : null;
        if (result.status === "ok") {
          optimistic?.commit(confirmedDecision);
          outcome =
            typeof result.decision?.revision === "number"
              ? { ok: true, revision: result.decision.revision }
              : { ok: true };
        } else {
          optimistic?.rollback();
          if (confirmedDecision) upsertDecisionEntity(confirmedDecision);
          outcome = { ok: false, message: `${ref} changed while you were looking at it. It was read again; nothing was recorded.` };
        }
      } catch (error) {
        optimistic?.rollback();
        outcome = { ok: false, message: refusalWords(error) };
      }
      if (outcome.ok && onceRecorded) {
        try {
          await onceRecorded();
        } catch {
          // The caller reports its own failure; the answer is recorded either way.
        }
      }
      release?.();
      // Success, conflict or refusal: show what the store holds now, but only
      // where the write was made. A scope left meanwhile reads its own lists.
      if (activeKey.current === forKey && owner && capture && captureIsCurrent(capture)) {
        try {
          capture.source.refresh(owner);
        } catch {
          setFault({ owner, reason: "refresh threw" });
        }
        readDecided(forKey);
      }
      return outcome;
    },
    [capture, owner, readDecided],
  );

  const answer = useCallback(
    (decision: AdmittedDecision, given: DecisionAnswer, onceRecorded?: () => Promise<void>) => {
      // While the caller's step runs, the card must stay on screen: the store
      // announces the answer and the open list is read again at once, which
      // would take the card (and what it is doing) away mid-step.
      const release = onceRecorded ? holdCard(decision) : undefined;
      return write(
        key,
        decision.id,
        decision.ref,
        { state: "decided" },
        () =>
        writer!.answer(
          decision.id,
          decision.revision,
          given.kind === "option"
            ? { via: "change", option_key: given.key, ...(given.note ? { note: given.note } : {}) }
            : given.kind === "approve"
              ? { via: "approve", ...(given.note ? { note: given.note } : {}) }
              : { via: "change", text: given.text },
        ),
        onceRecorded,
        release,
      );
    },
    [holdCard, key, write, writer],
  );
  const reopen = useCallback(
    (decision: DecisionAtRevision) =>
      write(key, decision.id, decision.ref, { state: "open" }, () => writer!.reopen(decision.id, decision.revision)),
    [key, write, writer],
  );
  const remove = useCallback(
    (decision: AdmittedDecision) =>
      write(key, decision.id, decision.ref, { state: "withdrawn" }, () => writer!.withdraw(decision.id, decision.revision)),
    [key, write, writer],
  );
  const retryDecided = useCallback(() => readDecided(key), [key, readDecided]);
  const retryBoth = useCallback(() => {
    retry();
    readDecided(key);
  }, [key, readDecided, retry]);
  const [noticeState, setNoticeState] = useState<{ key: object | null; notice: DecisionNotice | null }>({
    key: null,
    notice: null,
  });
  // Stored with the key of the render the click was made in.
  const setNotice = useCallback(
    (notice: DecisionNotice | null) => setNoticeState({ key, notice }),
    [key],
  );
  const notice = key !== null && noticeState.key === key ? noticeState.notice : null;
  const canWrite = key !== null;
  const decidedNeedsRetry = decided.state === "failed" || decided.state === "stale";

  return useMemo(
    () => ({
      view: shownView,
      retry: canRetry ? retryBoth : null,
      answer: canWrite ? answer : null,
      reopen: canWrite ? reopen : null,
      undoScope,
      remove: canWrite ? remove : null,
      decided,
      retryDecided: decidedNeedsRetry ? retryDecided : null,
      notice,
      setNotice,
    }),
    [answer, canRetry, canWrite, decided, decidedNeedsRetry, notice, remove, reopen, retryBoth, retryDecided, setNotice, shownView, undoScope],
  );
}
