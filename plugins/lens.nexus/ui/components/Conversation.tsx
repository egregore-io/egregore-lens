// The conversation surface — thread + session + dm (synthetic DM thread) modes.
// All modes render through the house ChatPanel. Thread mode may pass a transcript
// hero into the ChatPanel header slot; the app-header remains the only chrome
// header. Threads AND sessions live-follow the observe stream. SINGLE RENDERER —
// no message markup here. Session rows are pushed; thread/DM history follows
// the gateway read projection.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import type { SurfaceHeaderControls, SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { visibleMembers, type NexusMember } from "../model";
import {
  buildNexusChatContract,
  type NexusConversationRow,
  type NexusReplyTarget,
  type NexusSurfaceRole,
} from "../chatContract";
import { AgentBrief } from "../agentBrief";
import { ThreadBrief } from "../threadBrief";
import { NewChannelModal } from "./NewChannelModal";

export function makeConversation(
  ui: NexusUi,
  surfaceRole: NexusSurfaceRole = "main",
) {
  return function NexusConversation({ params, active }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const mode =
      params.mode === "session"
        ? "session"
        : params.mode === "dm"
          ? "dm"
          : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    const viewAs = typeof params.me === "string" ? params.me : undefined;
    const streamSnapshot = useSyncExternalStore(
      ui.sessionStream.subscribe,
      () => ui.sessionStream.getSnapshot(target),
      () => ui.sessionStream.getSnapshot(target),
    );
    const [rows, setRows] = useState<readonly NexusConversationRow[] | null>(
      null,
    );
    const [pendingRows, setPendingRows] = useState<
      readonly NexusConversationRow[]
    >([]);
    const [loadError, setLoadError] = useState<{
      message: string;
      detail: string;
    } | null>(null);
    const [sending, setSending] = useState(false);
    // The active lane is live only while THIS conversation is rendered:
    // restored surfaces claim it on mount (openConversation never ran for
    // them), navigating away releases it. Stale lanes hijacked the ⓘ gesture
    // and scoped the members pane to threads no longer on screen.
    useEffect(() => {
      if (!active || !target) return;
      ui.claimLane(mode, target);
      return () => ui.releaseLane(mode, target);
    }, [active, mode, target, ui]);
    // Sessions open ON THE TRANSCRIPT in the main lane — the brief rides
    // the right rail (i chip) via openAgentSession (Earl 2026-07-05:
    // clicking an agent must never hide messages/history). Brief-in-main
    // only on an explicit view:"brief" request.
    const [brief, setBrief] = useState<string | null>(() =>
      mode === "session" && target && params.view === "brief" ? target : null,
    );
    const [briefFromChat, setBriefFromChat] = useState(false);
    useEffect(() => {
      setBrief(
        mode === "session" && target && params.view === "brief" ? target : null,
      );
      setBriefFromChat(false);
    }, [mode, target, params.view]);
    const [replyTarget, setReplyTarget] = useState<NexusReplyTarget | null>(
      null,
    );
    const [activeModel, setActiveModel] = useState(() =>
      ui.modelForConversation(mode, target),
    );
    const operator = ui.identityName();
    const thread =
      mode === "thread"
        ? (snapshot.threads.find((candidate) => candidate.name === target) ??
          null)
        : null;
    const conversationRevision =
      mode === "session"
        ? 0
        : (snapshot.conversationRevisions[`${mode}:${target}`] ?? 0);
    const seenConversationRevisions = useRef(new Map<string, number>());
    const queueProjection = useMemo(
      () => (mode === "session" ? ui.queueProjection(target) : null),
      [mode, streamSnapshot, target, ui],
    );

    useEffect(() => {
      if (active && mode === "thread" && !snapshot.status) {
        void ui.store.refresh();
      }
    }, [active, mode, snapshot.status, ui.store]);

    useDocumentTitle(mode, target);

    const load = useCallback(async () => {
      if (!target) return;
      try {
        if (mode === "session") {
          await ui.bootstrapSession(target);
          setLoadError(null);
          return;
        }
        const nextRows = await ui.conversationRows(mode, target, viewAs);
        setRows(nextRows);
        const canonicalMessageIds = new Set(
          nextRows
            .map((row) => row.messageId)
            .filter(
              (id): id is string => typeof id === "string" && Boolean(id),
            ),
        );
        if (canonicalMessageIds.size > 0) {
          setPendingRows((current) =>
            current.filter(
              (row) =>
                !row.messageId || !canonicalMessageIds.has(row.messageId),
            ),
          );
        }
        setLoadError(null);
      } catch (error) {
        ui.ctx.fail(`nexus.history(${target})`, error);
        setLoadError({
          message:
            mode === "thread"
              ? `Could not load #${target}`
              : `Could not load ${target}`,
          detail: errorMessage(error),
        });
        setRows([]);
      }
    }, [mode, target, viewAs]);

    // Identity changes invalidate local history. A mere focus change does not:
    // opening a right-rail side chat makes the still-visible main thread
    // inactive, and clearing here blanked that main transcript.
    useEffect(() => {
      setRows(null);
      setPendingRows([]);
      setLoadError(null);
      setReplyTarget(null);
      setActiveModel(ui.modelForConversation(mode, target));
    }, [mode, target, ui]);

    useEffect(() => {
      if (active) void load();
    }, [active, load]);

    // Thread/DM bodies use a bounded read projection invalidated by their
    // mount-time sys.message/sys.dm socket. Posting is never the refresh
    // trigger; inbound traffic updates an already-mounted lane immediately.
    // Collapse retained-message replay into one bounded history read instead
    // of one read per replayed notification.
    useEffect(() => {
      if (!target || mode === "session") return;
      const key = `${mode}:${target}`;
      const previous = seenConversationRevisions.current.get(key);
      seenConversationRevisions.current.set(key, conversationRevision);
      if (
        previous === undefined || conversationRevision <= previous
      ) {
        return;
      }
      const timer = window.setTimeout(() => void load(), 16);
      return () => window.clearTimeout(timer);
    }, [conversationRevision, mode, target, load]);

    useEffect(() => {
      if (mode !== "session") return;
      const canonicalMessageIds = new Set(
        [...streamSnapshot.rows.values()]
          .map((row) => row.messageId ?? row.id)
          .filter((id): id is string => typeof id === "string" && Boolean(id)),
      );
      setPendingRows((current) =>
        current.filter((row) => {
          if (!row.messageId) return true;
          if (canonicalMessageIds.has(row.messageId)) return false;
          return streamSnapshot.inputResults.get(row.messageId)?.ok !== false;
        }),
      );
    }, [mode, streamSnapshot]);

    useEffect(() => {
      const onReply = (event: Event) => {
        if (!(event instanceof CustomEvent) || !event.detail) return;
        const detail = event.detail as Partial<NexusReplyTarget>;
        if (detail.mode !== mode || detail.target !== target) return;
        if (
          typeof detail.messageId !== "string" ||
          typeof detail.author !== "string"
        ) {
          return;
        }
        setReplyTarget({
          messageId: detail.messageId,
          author: detail.author,
          mode,
          target,
        });
      };
      const onOpenAuthor = (event: Event) => {
        if (!(event instanceof CustomEvent) || !event.detail) return;
        const name = (event.detail as { name?: unknown }).name;
        if (typeof name === "string" && name)
          ui.openConversation("session", name);
      };
      window.addEventListener("lens:nexus-reply", onReply);
      window.addEventListener("lens:nexus-open-author", onOpenAuthor);
      return () => {
        window.removeEventListener("lens:nexus-reply", onReply);
        window.removeEventListener("lens:nexus-open-author", onOpenAuthor);
      };
    }, [mode, target, ui]);

    const dispatchedQueueRows = useMemo<readonly NexusConversationRow[]>(() => {
      if (mode !== "session") return [];
      return [...streamSnapshot.queueCommands.values()]
        .filter(
          (command) =>
            command.state === "started" || command.state === "completed",
        )
        .map((command) => ({
          key: command.clientMessageId ?? command.commandId,
          messageId: command.clientMessageId ?? command.commandId,
          author: operator,
          authorKind: "human",
          sessionId: command.sessionId ?? ui.sessionForAgent(target),
          mine: true,
          when: command.createdAt,
          summary: null,
          body: command.text,
          presence: null,
          currentWork: null,
          model: activeModel.provider,
          tool: null,
        }));
    }, [activeModel.provider, mode, operator, streamSnapshot, target, ui]);

    const withheldQueueMessageIds = useMemo(() => {
      const ids = new Set<string>();
      if (mode !== "session") return ids;
      for (const command of streamSnapshot.queueCommands.values()) {
        if (command.state === "started" || command.state === "completed") {
          continue;
        }
        ids.add(command.commandId);
        if (command.clientMessageId) ids.add(command.clientMessageId);
      }
      return ids;
    }, [mode, streamSnapshot]);

    const transcriptRows = useMemo(() => {
      const canonicalRows =
        mode === "session"
          ? ui.sessionConversationRows(target, operator)
          : (rows ?? []);
      const canonical = canonicalRows.filter(
        (row) =>
          !row.mine ||
          !row.messageId ||
          !withheldQueueMessageIds.has(row.messageId),
      );
      const canonicalMessageIds = new Set(
        canonical
          .map((row) => row.messageId)
          .filter((id): id is string => typeof id === "string" && Boolean(id)),
      );
      const projected = [...canonical];
      for (const row of [...dispatchedQueueRows, ...pendingRows]) {
        if (row.messageId && canonicalMessageIds.has(row.messageId)) continue;
        if (row.messageId) canonicalMessageIds.add(row.messageId);
        projected.push(row);
      }
      return projected;
    }, [
      dispatchedQueueRows,
      mode,
      operator,
      pendingRows,
      rows,
      streamSnapshot,
      target,
      ui,
      withheldQueueMessageIds,
    ]);

    const contract = useMemo(
      () =>
        buildNexusChatContract({
          chatPlane: ui.ctx.chatPlane!,
          mode,
          target,
          operatorName: operator,
          rows: transcriptRows,
          membersCount: thread?.members.length,
          // inFlight = the AGENT's live turn (queue semantics) or our own
          // send round-trip — this is what forks Send into Queue/Steer.
          inFlight: sending || streamSnapshot.turnActive,
          replyTarget,
          activeModel,
          onModelChange: async (model) => {
            setActiveModel(model);
            await ui.setModelForConversation(mode, target, model);
          },
          resolveMessage: (id) => ui.resolvedMessage(id),
          surfaceRole,
          ...(mode === "session"
            ? {
                pagination: {
                  hasBefore: streamSnapshot.hasBefore,
                  loadingBefore: streamSnapshot.loadingBefore,
                  loadBefore: () => ui.loadEarlierSessionPage(target),
                },
              }
            : {}),
          ...(mode === "session" && queueProjection
            ? {
                redirectMode: queueProjection.redirectMode,
                queue: {
                  authority: "runtime" as const,
                  redirectMode: queueProjection.redirectMode,
                  revision: queueProjection.revision,
                  sequence: queueProjection.sequence,
                  pendingMessages: queueProjection.messages,
                  cancelQueuedMessage: (
                    commandId: string,
                    expectedRevision?: number,
                  ) =>
                    ui.mutateQueue(target, "cancel", {
                      commandId,
                      expectedRevision,
                    }),
                  editQueuedMessage: (
                    commandId: string,
                    content: string,
                    expectedRevision?: number,
                  ) =>
                    ui.mutateQueue(target, "edit", {
                      commandId,
                      text: content,
                      expectedRevision,
                    }),
                  reorderQueuedMessages: (commandIds: string[]) =>
                    ui.mutateQueue(target, "reorder", {
                      commandIds,
                      expectedRevisions: commandIds.map((commandId) => ({
                        commandId,
                        revision:
                          queueProjection.messages.find(
                            (message) => message.commandId === commandId,
                          )?.revision ?? 0,
                      })),
                    }),
                  redirectQueuedMessage: (
                    commandId: string,
                    expectedRevision?: number,
                  ) =>
                    ui.mutateQueue(target, "redirect_now", {
                      commandId,
                      expectedRevision,
                    }),
                },
              }
            : {}),
          ...(mode === "session" && queueProjection?.redirectMode !== "none"
            ? {
                onSteer: async (text: string) => {
                  const clientMessageId = ui.createSessionMessageId(target);
                  setSending(true);
                  try {
                    await ui.steerSession(target, text, clientMessageId);
                    // Redirect acceptance is the first sent fact. Until then,
                    // the composer owns the draft/pending state, not transcript.
                    setPendingRows((current) => [
                      ...current,
                      {
                        key: clientMessageId,
                        messageId: clientMessageId,
                        author: operator,
                        authorKind: "human",
                        sessionId: ui.sessionForAgent(target),
                        mine: true,
                        when: Date.now(),
                        summary: null,
                        body: text,
                        presence: null,
                        currentWork: null,
                        model: activeModel.provider,
                        tool: null,
                      },
                    ]);
                  } catch (error) {
                    setPendingRows((current) =>
                      current.filter(
                        (row) => row.messageId !== clientMessageId,
                      ),
                    );
                    ui.ctx.fail(`nexus.steer(${target})`, error);
                    // Keep the draft and make a rejected redirect explicit.
                    throw error;
                  } finally {
                    setSending(false);
                  }
                },
              }
            : {}),
          onSubmit: async (text) => {
            const clientMessageId =
              mode === "session" && ui.sessionTextUsesPrompt(target, text)
                ? ui.createSessionMessageId(target)
                : null;
            if (clientMessageId) {
              ui.markQueueSaving(target, text, clientMessageId);
            }
            setSending(true);
            try {
              await ui.send(
                mode,
                target,
                text,
                clientMessageId ? { clientMessageId } : undefined,
              );
              setReplyTarget(null);
            } catch (error) {
              if (clientMessageId) {
                ui.markQueueFailed(target, text, clientMessageId, error);
              }
              ui.ctx.fail(`nexus.send(${target})`, error);
              // Rethrow so the composer surfaces the failure and KEEPS the
              // draft — swallowing here made failed sends (e.g. dead agent →
              // gateway intent timeout) look like silent success.
              throw error;
            } finally {
              setSending(false);
            }
          },
        }),
      [
        mode,
        target,
        operator,
        transcriptRows,
        thread,
        sending,
        queueProjection,
        replyTarget,
        activeModel,
        load,
        ui,
      ],
    );

    if (brief) {
      return (
        <div className="nx-main" data-testid="nexus-conversation-brief">
          <AgentBrief
            ui={ui}
            name={brief}
            {...(briefFromChat
              ? { backLabel: "Chat", onBack: () => setBrief(null) }
              : {})}
          />
        </div>
      );
    }

    // ONE chrome header layer: the app-header carries the title. The channel
    // hero is TRANSCRIPT content (the channel_intro row) — never a pinned
    // overlay, so it scrolls away with history exactly like the wire.
    return (
      <div className="nx-main" data-testid="nexus-conversation">
        {loadError ? (
          <div className="nx-conversation-error" role="alert">
            <span>{loadError.message}</span>
            {loadError.detail ? (
              <span className="nx-conversation-error-detail">
                {loadError.detail}
              </span>
            ) : null}
          </div>
        ) : null}
        <ChatPanel
          contract={contract}
          surfaceId={`nexus-conversation:${target}`}
          className="nx-chat-plane"
          // Synthetic DM threads are a READ view of an agent<->agent lane —
          // no composer (Earl, 2026-07-05): input there would impersonate.
          composer={mode === "dm" ? undefined : <Composer />}
        />
      </div>
    );
  };
}

export function makeConversationHeaderRightControls(
  ui: NexusUi,
): SurfaceHeaderControls {
  return function NexusConversationHeaderRightControls({ active, pane }) {
    const snapshot = useNexusSnapshot(ui.store);
    const params = pane.params ?? {};
    const mode = params.mode === "thread" ? "thread" : null;
    const target = typeof params.target === "string" ? params.target : "";
    const thread =
      mode === "thread"
        ? (snapshot.threads.find((candidate) => candidate.name === target) ??
          null)
        : null;
    const [memberModalMode, setMemberModalMode] = useState<
      "add-members" | "remove-members" | null
    >(null);

    useEffect(() => {
      if (mode === "thread" && !snapshot.status) void ui.store.refresh();
    }, [mode, snapshot.status, ui.store]);

    useEffect(() => {
      if (!active || !thread) setMemberModalMode(null);
    }, [active, thread]);

    useEffect(() => {
      setMemberModalMode(null);
    }, [target]);

    if (!active || !thread || !target) return null;

    const recentlyActive =
      thread.lastAt !== null && Date.now() - thread.lastAt < 86_400_000;
    const registeredMembers = visibleMembers(snapshot.members);
    const removableMembers = thread.members.map<NexusMember>((name) => {
      const registered = registeredMembers.find(
        (candidate) => candidate.name === name,
      );
      if (registered) return registered;
      return {
        agentId: `thread-member:${name}`,
        name,
        sessionId: "",
        agent: "human",
        role: null,
        presence: "offline",
        currentWork: null,
      };
    });

    return (
      <>
        <div className="nxw-hdr-extras" data-nxw-extras>
          <span className="nxw-ch-topic" data-nxw-topic>
            {thread.members.join(" · ")}
          </span>
          {recentlyActive ? (
            <span className="nxw-pill" data-nxw-active>
              <span className="nxw-dot" />
              active
            </span>
          ) : null}
          <span className="nxw-pill" data-nxw-members>
            {`◇ ${thread.members.length} members`}
          </span>
          <button
            className="nxw-add-member"
            type="button"
            aria-label="Add member"
            aria-haspopup="dialog"
            aria-expanded={memberModalMode === "add-members"}
            data-nxw-add-member
            onClick={() => setMemberModalMode("add-members")}
          >
            + Add member
          </button>
          <button
            className="nxw-add-member"
            type="button"
            aria-label="Remove member"
            aria-haspopup="dialog"
            aria-expanded={memberModalMode === "remove-members"}
            data-nxw-remove-member
            disabled={thread.members.length === 0}
            onClick={() => setMemberModalMode("remove-members")}
          >
            − Remove member
          </button>
        </div>
        <NewChannelModal
          ui={ui}
          open={memberModalMode !== null}
          onClose={() => setMemberModalMode(null)}
          members={
            memberModalMode === "remove-members"
              ? removableMembers
              : registeredMembers
          }
          mode={memberModalMode ?? "add-members"}
          threadName={target}
          existingMembers={thread.members}
        />
      </>
    );
  };
}

function useDocumentTitle(mode: string, target: string): void {
  useEffect(() => {
    if (mode !== "thread" || !target) return;
    const previous = document.title;
    document.title = `# ${target}`;
    return () => {
      document.title = previous;
    };
  }, [mode, target]);
}

/** The right-rail side chat is binding-scoped: different Nexus conversation
 * targets mount as distinct panes, so this wrapper never retargets by global
 * browser events. */
export function makeSideChat(ui: NexusUi) {
  const Inner = makeConversation(ui, "side");
  return function NexusSideChat(props: SurfaceRenderProps) {
    // Re-clicking the pane's own ACTIVE tab chip (kernel "inspect" gesture)
    // opens the AGENT BRIEF for this lane's agent, in place (Earl's access
    // point for AB — the ⬡✉agent tab). "← Chat" returns to the transcript.
    const params = props.params;
    const mode =
      params.mode === "session" || params.mode === "dm"
        ? params.mode
        : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    // view:"brief" in the surface params opens straight onto the agent brief
    // (the header ⓘ path) — works for a fresh mount and a live retarget.
    const [brief, setBrief] = useState<string | null>(() =>
      params.view === "brief" && (mode === "dm" || mode === "session") && target
        ? target
        : null,
    );
    // Back button only when the brief was reached FROM the transcript (the
    // ⓘ gestures below) — an entry brief is the destination, not a detour.
    const [briefFromChat, setBriefFromChat] = useState(false);
    useEffect(() => {
      setBrief(
        params.view === "brief" &&
          (mode === "dm" || mode === "session") &&
          target
          ? target
          : null,
      );
      setBriefFromChat(false);
    }, [mode, params.view, target]);
    useEffect(() => {
      const onInspect = (event: Event) => {
        if (!(event instanceof CustomEvent)) return;
        const detail = event.detail as {
          extensionId?: string;
          extensionSurfaceId?: string;
          params?: SurfaceRenderProps["params"];
          chatBinding?: SurfaceRenderProps["chatBinding"];
        };
        if (detail?.extensionSurfaceId !== "nexus-side-chat") return;
        if (
          detail.chatBinding &&
          props.chatBinding &&
          detail.chatBinding.resolverId !== props.chatBinding.resolverId
        ) {
          return;
        }
        if (
          detail.params &&
          (detail.params.mode !== params.mode ||
            detail.params.target !== params.target ||
            detail.params.me !== params.me)
        ) {
          return;
        }
        // dm/session lanes have a single agent subject; thread lanes drill
        // via the members pane instead — the tab gesture is a no-op there.
        if ((mode === "dm" || mode === "session") && target) {
          setBrief((previous) => {
            const next = previous ? null : target;
            setBriefFromChat(next !== null);
            return next;
          });
        }
      };
      window.addEventListener("lens:pane-tab-inspect", onInspect);
      return () =>
        window.removeEventListener("lens:pane-tab-inspect", onInspect);
    }, [
      mode,
      params.me,
      params.mode,
      params.target,
      props.chatBinding,
      target,
    ]);
    useEffect(() => {
      // The header ⓘ (kernel "session inspect" gesture): when this side chat
      // shows an agent lane, claim the event and FORCE the brief open (no
      // toggle — ⓘ means "show me the brief"). Unclaimed events open the
      // kernel brief in the same right-rail inspector pane (never a modal).
      const onSessionInspect = (event: Event) => {
        if (event.defaultPrevented) return;
        if ((mode === "dm" || mode === "session") && target) {
          event.preventDefault();
          setBrief(target);
          setBriefFromChat(true);
        }
      };
      window.addEventListener("lens:session-inspect", onSessionInspect);
      return () =>
        window.removeEventListener("lens:session-inspect", onSessionInspect);
    }, [mode, target]);
    if (brief) {
      return (
        <div className="nx-side" data-testid="nexus-side-chat-brief">
          <AgentBrief
            ui={ui}
            name={brief}
            {...(briefFromChat
              ? { backLabel: "Chat", onBack: () => setBrief(null) }
              : {})}
          />
        </div>
      );
    }
    return <Inner {...props} params={params} />;
  };
}

/** The ⓘ surface: an agent's session brief as a standalone right-rail
 * inspector (presentation:"inspector" — no named tab; the header ⓘ chip
 * represents + highlights it). Retargets live via the params broadcast. */
export function makeAgentBriefSurface(ui: NexusUi) {
  return function AgentBriefSurface(props: SurfaceRenderProps) {
    const [override, setOverride] = useState<
      SurfaceRenderProps["params"] | null
    >(null);
    const params = override ?? props.params;
    const target = typeof params.target === "string" ? params.target : "";
    useEffect(() => {
      const onParams = (event: Event) => {
        if (event instanceof CustomEvent && event.detail) {
          setOverride(event.detail as SurfaceRenderProps["params"]);
        }
      };
      window.addEventListener("lens:nexus-agent-brief-params", onParams);
      return () =>
        window.removeEventListener("lens:nexus-agent-brief-params", onParams);
    }, []);
    if (!target) return null;
    return (
      <div className="nx-side" data-testid="nexus-agent-brief-surface">
        <AgentBrief ui={ui} name={target} />
      </div>
    );
  };
}

/** Thread brief as a standalone right-rail inspector — the ⓘ gesture for
 * thread lanes; same shared renderer, thread-lane contract. Retargets live
 * via the params broadcast, mirroring the agent brief. */
export function makeThreadBriefSurface(ui: NexusUi) {
  return function ThreadBriefSurface(props: SurfaceRenderProps) {
    const [override, setOverride] = useState<
      SurfaceRenderProps["params"] | null
    >(null);
    const params = override ?? props.params;
    const target = typeof params.target === "string" ? params.target : "";
    useEffect(() => {
      const onParams = (event: Event) => {
        if (event instanceof CustomEvent && event.detail) {
          setOverride(event.detail as SurfaceRenderProps["params"]);
        }
      };
      window.addEventListener("lens:nexus-thread-brief-params", onParams);
      return () =>
        window.removeEventListener("lens:nexus-thread-brief-params", onParams);
    }, []);
    if (!target) return null;
    return (
      <div className="nx-side" data-testid="nexus-thread-brief-surface">
        <ThreadBrief ui={ui} name={target} />
      </div>
    );
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error == null) return "";
  return String(error);
}
