import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import type {
  ChatComposerContract,
  ChatProjectChoice,
} from "@/ui/workbench/contracts";

// T-969 (Owner, 2026-12-04): each window or pane that shows a session OWNS
// that session. A native Lens session pane therefore supplies its own Brief
// and project actions through its contract, keyed to ITS session id, never to
// whichever chat is current elsewhere.

export type NativeSessionOwnership = Pick<
  ChatComposerContract,
  "inspectBrief" | "inspectBriefUnavailableReason" | "projectScope"
>;

/** The session Brief, opened as the inspector tab of the window's rail
 *  (beside the pane when the pane itself sits in the rail). The one opener
 *  for the session Brief: the composer's Brief button and the header's ⓘ
 *  both use it. With no session it opens the Brief of the current chat. */
export function openNativeSessionBrief(layout: LayoutPort, sessionId?: string | null): void {
  const targetSessionId =
    typeof sessionId === "string" && sessionId.trim().length > 0 ? sessionId : null;
  layout.openSurface({
    kind: "page",
    title: "Brief",
    placement: "tab",
    regionAffinity: "right",
    presentation: "inspector",
    detachable: false,
    ...(targetSessionId ? { sessionId: targetSessionId } : {}),
    ...(targetSessionId
      ? { associations: [{ type: "session" as const, sessionId: targetSessionId, role: "observer" as const }] }
      : {}),
    params: {
      contributionId: "session_brief",
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
    },
  });
}

/**
 * The main chat's draft visit, as production resets it. Every newChat (a
 * reset from one sessionless draft to another included, even when the
 * session id stays null) announces `lens:new-chat-requested` with the
 * project the new draft will be created under. Each announcement is a new
 * draft visit; its project is the authoritative pending project. Before the
 * first announcement the project is not reported (undefined).
 */
export function useDraftChatVisit(): { visit: number; projectId: string | null | undefined } {
  const [state, setState] = useState<{ visit: number; projectId: string | null | undefined }>({
    visit: 0,
    projectId: undefined,
  });
  useEffect(() => {
    const onNewChat = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string | null }>).detail;
      setState((prev) => ({ visit: prev.visit + 1, projectId: detail?.projectId ?? null }));
    };
    window.addEventListener("lens:new-chat-requested", onNewChat);
    return () => window.removeEventListener("lens:new-chat-requested", onNewChat);
  }, []);
  return state;
}

/** The exact session's project as the session list reports it, or
 *  `undefined` when the list does not hold that session (no guess). */
async function readSessionProject(
  runtime: NonNullable<ReturnType<typeof useLensRuntimeOptional>>,
  sessionId: string,
): Promise<string | null | undefined> {
  const result = await runtime.sessions.list({ fallback: false });
  const meta = result?.sessions?.find((session) => session.id === sessionId);
  return meta ? (meta.project_id ?? null) : undefined;
}

/** The project write landed, but reading its confirmation back failed. The
 *  assignment itself is not reported as failed. */
export class ProjectConfirmationUnreadError extends Error {
  constructor(cause: unknown) {
    super("The project was set, but its confirmation could not be read.");
    this.name = "ProjectConfirmationUnreadError";
    (this as { cause?: unknown }).cause = cause;
  }
}

export function useNativeSessionOwnership(options: {
  /** The session this pane owns; null while it is still a draft. */
  sessionId: string | null;
  /** The owned session's project id, as its meta for this visit reports it. */
  projectId: string | null;
  /** Whether `projectId` comes from this visit's own read of the session
   *  (its meta is present). False means the project is not known yet: a null
   *  `projectId` then is "unread", never "no project". Defaults to true. */
  projectKnown?: boolean;
  /** The pane's visit token: changes whenever the pane starts showing a
   *  session again (A→B→A is three visits). */
  visit?: number;
  /** Draft only: start the next session under a project (main chat). */
  newChat?: (options: { projectId: string | null }) => void | Promise<void>;
  /** Draft only: the project the host's draft will actually be created
   *  under (its authoritative pending project for the current draft visit).
   *  Undefined when the host does not report it. */
  draftProjectId?: string | null;
}): NativeSessionOwnership {
  const { sessionId, projectId, projectKnown = true, visit = 0, newChat, draftProjectId } = options;
  const runtime = useLensRuntimeOptional();
  const layout = useLayoutPortOptional();
  // Draft (main chat, no session yet): the confirmed next-session project,
  // the latest choice still being applied, and whether a failed apply left
  // it unknown. A choice is compared with the pending one, never deduped
  // against an unknown state.
  // Tagged with the visit it was applied in; rendered only in that visit.
  const [draftState, setDraftState] = useState<{ token: number; choice: ChatProjectChoice | null } | null>(null);
  // Pending intent and the unknown flag belong to the draft visit they were
  // set in; a later visit never reads them.
  const draftIntentRef = useRef<{ token: number; projectId: string | null; op: number } | null>(null);
  const draftUnknownRef = useRef<{ token: number } | null>(null);
  const draftOpRef = useRef(0);
  useEffect(() => {
    if (sessionId) {
      setDraftState(null);
      draftIntentRef.current = null;
      draftUnknownRef.current = null;
    }
  }, [sessionId]);

  // Visit token: a new token whenever the session, the pane's visit or the
  // runtime behind it changes. A completion carries the token it started
  // with and publishes nothing under another.
  const visitRef = useRef({ sessionId, visit, runtime, token: 0 });
  if (
    visitRef.current.sessionId !== sessionId ||
    visitRef.current.visit !== visit ||
    visitRef.current.runtime !== runtime
  ) {
    visitRef.current = { sessionId, visit, runtime, token: visitRef.current.token + 1 };
  }
  const token = visitRef.current.token;
  const ownDraftChoice = draftState && draftState.token === token ? draftState.choice : null;
  // The host's authoritative pending project wins when it reports one (a
  // production reset to a new draft clears it); otherwise this visit's own
  // applied choice.
  const draftProject: ChatProjectChoice | null =
    draftProjectId !== undefined
      ? draftProjectId
        ? { id: draftProjectId, name: ownDraftChoice?.id === draftProjectId ? ownDraftChoice.name : "" }
        : null
      : ownDraftChoice;
  // Unmounting retires the visit too: nothing settles into a gone pane.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isCurrentVisit = useCallback(
    (startToken: number) => mountedRef.current && visitRef.current.token === startToken,
    [],
  );
  // Sequence: every read draws a number when it starts; only a read newer than
  // the last applied one may publish, so an older read never replaces newer
  // state. Writes run one at a time, in the order chosen.
  const seqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve());
  // The latest choice made in this visit, sent or still queued. A new choice
  // is compared with it, not with the value on screen, so a rapid
  // assign→clear is never dropped while the assignment is still pending.
  const intentRef = useRef<{ token: number; projectId: string | null; op: number } | null>(null);
  const opRef = useRef(0);
  // What this visit knows of its session's project, from its own reads:
  // confirmed by a read, or unconfirmed (a read failed, or the session's
  // row was absent) with the last value known to have been written.
  type Knowledge =
    | { token: number; kind: "confirmed"; projectId: string | null }
    | { token: number; kind: "unconfirmed"; written: string | null };
  const [knowledge, setKnowledge] = useState<Knowledge | null>(null);
  const own = knowledge && knowledge.token === token ? knowledge : null;
  // The confirmed project, or UNKNOWN. Only a confirmed value may suppress a
  // choice as "already set"; an unknown one never does.
  const UNKNOWN = undefined;
  const confirmedProjectId: string | null | undefined = own
    ? own.kind === "confirmed"
      ? own.projectId
      : UNKNOWN
    : projectKnown
      ? projectId
      : UNKNOWN;
  const shown: { projectId: string | null; unconfirmed: boolean } = own
    ? own.kind === "confirmed"
      ? { projectId: own.projectId, unconfirmed: false }
      : { projectId: own.written, unconfirmed: true }
    : { projectId: projectKnown ? projectId : null, unconfirmed: !projectKnown };
  const shownRef = useRef(shown);
  shownRef.current = shown;

  /** Read the session's project back for `startToken`. A success confirms it;
   *  a failure or an absent row leaves it unconfirmed (with `written`, or the
   *  value shown when the read began). Only the newest read publishes. */
  const refreshProject = useCallback(
    async (startToken: number, forSessionId: string, written?: string | null) => {
      if (!runtime || !isCurrentVisit(startToken)) return;
      const seq = ++seqRef.current;
      const fallback = written !== undefined ? written : shownRef.current.projectId;
      const markUnconfirmed = () => {
        if (seq <= appliedSeqRef.current) return;
        appliedSeqRef.current = seq;
        setKnowledge({ token: startToken, kind: "unconfirmed", written: fallback });
      };
      let project: string | null | undefined;
      try {
        project = await readSessionProject(runtime, forSessionId);
      } catch (error) {
        // A read for a visit this pane has left is not its own to report.
        if (!isCurrentVisit(startToken)) return;
        markUnconfirmed();
        throw error;
      }
      if (!isCurrentVisit(startToken)) return;
      if (project === undefined) {
        markUnconfirmed();
        throw new Error(`session ${forSessionId} is not in the session list`);
      }
      if (seq <= appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      setKnowledge({ token: startToken, kind: "confirmed", projectId: project });
    },
    [isCurrentVisit, runtime],
  );

  // The real change signal: projects_changed for THIS session. The token is
  // the one the subscription was made under.
  useEffect(() => {
    if (!sessionId || !runtime) return undefined;
    const subscribe = runtime.events?.subscribe;
    if (typeof subscribe !== "function") return undefined;
    const startToken = token;
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    void Promise.resolve(
      subscribe<{ session_id?: string | null }>("projects_changed", (payload) => {
        if (disposed || !isCurrentVisit(startToken) || payload?.session_id !== sessionId) return;
        void refreshProject(startToken, sessionId).catch(() => {});
      }),
    )
      .then((dispose) => {
        if (disposed) dispose();
        else unsubscribe = dispose;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [isCurrentVisit, refreshProject, runtime, sessionId, token]);

  const inspectBrief = useCallback(() => {
    if (layout && sessionId) openNativeSessionBrief(layout, sessionId);
  }, [layout, sessionId]);

  const selectProject = useCallback(
    async (choice: ChatProjectChoice | null) => {
      const target = choice?.id ?? null;
      if (sessionId) {
        if (!runtime) throw new Error("Lens runtime unavailable");
        const startToken = token;
        const pending =
          intentRef.current && intentRef.current.token === startToken ? intentRef.current : null;
        // Dedupe only against the pending choice or a CONFIRMED value.
        if (pending ? target === pending.projectId : target === confirmedProjectId) return;
        const op = ++opRef.current;
        intentRef.current = { token: startToken, projectId: target, op };
        const SKIPPED = Symbol("skipped");
        const write = writeChainRef.current.then<boolean | typeof SKIPPED>(() =>
          // Checked again at dispatch: a queued choice whose visit (session,
          // pane visit or runtime) retired before its turn is never sent.
          isCurrentVisit(startToken)
            ? runtime.projects.setSessionProject(sessionId, { project_id: target })
            : SKIPPED,
        );
        writeChainRef.current = write.catch(() => {});
        const settleIntent = () => {
          if (intentRef.current?.op === op) intentRef.current = null;
        };
        let sent: unknown;
        try {
          sent = await write;
        } catch (error) {
          settleIntent();
          // A refusal for a visit this pane has left is not its own.
          if (!isCurrentVisit(startToken)) return;
          throw error;
        }
        if (sent === SKIPPED || !isCurrentVisit(startToken)) {
          settleIntent();
          return;
        }
        // The acknowledgement is `true`, not meta: read the exact session's
        // project back. Nothing reloads the transcript. A failed read leaves
        // the project unconfirmed and is reported as such, never as a failed
        // assignment.
        try {
          await refreshProject(startToken, sessionId, target);
        } catch (error) {
          if (!isCurrentVisit(startToken)) return;
          throw new ProjectConfirmationUnreadError(error);
        } finally {
          settleIntent();
        }
        return;
      }
      if (!newChat) return;
      const draftVisit = token;
      // Only the current draft visit may change its intent or start an apply.
      if (!isCurrentVisit(draftVisit)) return;
      const pendingDraft =
        draftIntentRef.current?.token === draftVisit ? draftIntentRef.current : null;
      const unknown = draftUnknownRef.current?.token === draftVisit;
      if (
        pendingDraft
          ? target === pendingDraft.projectId
          : !unknown && target === (draftProject?.id ?? null)
      ) {
        return;
      }
      const op = ++draftOpRef.current;
      draftIntentRef.current = { token: draftVisit, projectId: target, op };
      const settle = () => {
        if (draftIntentRef.current?.op === op) draftIntentRef.current = null;
      };
      try {
        await newChat({ projectId: target });
      } catch (error) {
        settle();
        // Settles only into the draft visit it started in.
        if (!isCurrentVisit(draftVisit)) return;
        draftUnknownRef.current = { token: draftVisit };
        throw error;
      }
      settle();
      if (!isCurrentVisit(draftVisit)) return;
      draftUnknownRef.current = null;
      setDraftState({ token: draftVisit, choice });
    },
    [confirmedProjectId, draftProject?.id, isCurrentVisit, newChat, refreshProject, runtime, sessionId, token],
  );

  return useMemo(() => {
    const projectDisabled = !runtime
      ? "Projects are unavailable in this window"
      : !sessionId && !newChat
        ? "This pane has no session yet"
        : null;
    const current = sessionId
      ? shown.projectId
        ? { id: shown.projectId, name: null }
        : null
      : draftProject
        ? { id: draftProject.id, name: draftProject.name }
        : null;
    return {
      ...(sessionId && layout
        ? { inspectBrief }
        : {
            inspectBriefUnavailableReason: sessionId
              ? "This window cannot open a Brief"
              : "The Brief opens once this session has started",
          }),
      projectScope: {
        current,
        ...(sessionId && shown.unconfirmed ? { unconfirmed: true } : {}),
        ...(projectDisabled ? { disabledReason: projectDisabled } : {}),
        select: selectProject,
      },
    };
  }, [draftProject, inspectBrief, layout, newChat, runtime, selectProject, sessionId, shown.projectId, shown.unconfirmed]);
}
