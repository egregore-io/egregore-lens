import { useCallback, useEffect, useMemo, useState } from "react";
import { ArchiveRestore, ChevronDown, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { ChatMessage, ChatStreamRow } from "@/lib/types";
import { useSubscribe } from "@/lib/useSubscribe";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { surfaceUserActionError } from "@/stores/userActions";
import { createMockChatPort, type ChatPort, type ProjectMeta, type SessionMeta } from "@/ports";
import { LensChatHistory, chatPortToContract } from "@/ui/features/chat/lens-copilot";

export function ArchivedTranscriptView({ chat }: { chat: ChatPort }) {
  const sessionId = chat.sessionId ?? "archived";
  return (
    <LensChatHistory
      contract={chatPortToContract(chat, {
        chatId: sessionId,
        scope: "primary",
        surfaceId: `archived:${sessionId}`,
      })}
      showComposer={false}
    />
  );
}

export function ArchivedChatsPage() {
  const archivePort = useSessionArchivePort();
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deletingAll, setDeletingAll] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<
    { kind: "single"; session: SessionMeta } | { kind: "all" } | null
  >(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [openSessionId, setOpenSessionId] = useState<string | null>(null);
  const [messageCache, setMessageCache] = useState<Record<string, ChatMessage[]>>({});
  const [previewLoadingIds, setPreviewLoadingIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [previewErrors, setPreviewErrors] = useState<Record<string, string | undefined>>(
    {},
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [sessionResult, projectResult] = await Promise.allSettled([
      archivePort.listSessions(),
      archivePort.listProjects(),
    ]);
    if (sessionResult.status === "fulfilled") {
      setSessions(sessionResult.value);
    } else {
      setError(String(sessionResult.reason));
    }
    if (projectResult.status === "fulfilled") {
      setProjects(projectResult.value);
    } else {
      surfaceUserActionError(projectResult.reason, {
        action: "projects.list",
        area: "settings.archived",
        message: "Could not load archived chat projects.",
        setError,
      });
    }
    setLoading(false);
  }, [archivePort]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useSubscribe("sessions_changed", refresh);
  useSubscribe("projects_changed", refresh);

  const archivedSessions = useMemo(
    () =>
      sessions
        .filter((session) => Boolean(session.archived_at))
        .sort((a, b) => (b.archived_at ?? b.updated_at) - (a.archived_at ?? a.updated_at)),
    [sessions],
  );
  const projectNameById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );

  useEffect(() => {
    if (
      openSessionId &&
      !archivedSessions.some((session) => session.id === openSessionId)
    ) {
      setOpenSessionId(null);
    }
  }, [archivedSessions, openSessionId]);

  const loadTranscript = useCallback(
    async (session: SessionMeta) => {
      if (Object.prototype.hasOwnProperty.call(messageCache, session.id)) return;
      if (previewLoadingIds.has(session.id)) return;

      setPreviewLoadingIds((prev) => new Set(prev).add(session.id));
      setPreviewErrors((prev) => ({ ...prev, [session.id]: undefined }));

      try {
        const messages = await archivePort.getSessionTranscript(session.id);
        setMessageCache((prev) => ({
          ...prev,
          [session.id]: messages,
        }));
      } catch (e) {
        setMessageCache((prev) => ({ ...prev, [session.id]: [] }));
        setPreviewErrors((prev) => ({ ...prev, [session.id]: String(e) }));
      } finally {
        setPreviewLoadingIds((prev) => {
          const next = new Set(prev);
          next.delete(session.id);
          return next;
        });
      }
    },
    [archivePort, messageCache, previewLoadingIds],
  );

  const toggleSession = useCallback(
    (session: SessionMeta) => {
      const nextOpen = openSessionId === session.id ? null : session.id;
      setOpenSessionId(nextOpen);
      if (nextOpen) void loadTranscript(session);
    },
    [loadTranscript, openSessionId],
  );

  const withBusySession = useCallback(
    async (session: SessionMeta, action: () => Promise<void>) => {
      setBusyIds((prev) => new Set(prev).add(session.id));
      setError(null);
      try {
        await action();
      } catch (e) {
        setError(String(e));
        await refresh();
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(session.id);
          return next;
        });
      }
    },
    [refresh],
  );

  const restoreSession = useCallback(
    (session: SessionMeta) =>
      withBusySession(session, async () => {
        setSessions((prev) =>
          prev.map((item) =>
            item.id === session.id ? { ...item, archived_at: null } : item,
          ),
        );
        const restored = await archivePort.archiveSession(session.id, false);
        setSessions((prev) =>
          prev.map((item) => (item.id === restored.id ? restored : item)),
        );
      }),
    [archivePort, withBusySession],
  );

  const permanentlyDeleteSession = useCallback(
    (session: SessionMeta) =>
      withBusySession(session, async () => {
        setSessions((prev) => prev.filter((item) => item.id !== session.id));
        await archivePort.deleteSession(session.id);
      }),
    [archivePort, withBusySession],
  );

  const permanentlyDeleteAllArchived = useCallback(async () => {
    if (archivedSessions.length === 0 || deletingAll) return;
    const targets = archivedSessions;
    const targetIds = new Set(targets.map((session) => session.id));
    setDeletingAll(true);
    setBusyIds((prev) => {
      const next = new Set(prev);
      for (const id of targetIds) next.add(id);
      return next;
    });
    setError(null);
    try {
      setSessions((prev) => prev.filter((session) => !targetIds.has(session.id)));
      setOpenSessionId(null);
      setMessageCache((prev) => {
        const next = { ...prev };
        for (const id of targetIds) delete next[id];
        return next;
      });
      const results = await Promise.allSettled(
        targets.map((session) => archivePort.deleteSession(session.id)),
      );
      const failures = results.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failures.length) {
        surfaceUserActionError(
          new Error(
            `${failures.length} of ${targets.length} delete requests failed. ${formatErrorReason(failures[0].reason)}`,
          ),
          {
            action: "delete-all",
            area: "settings.archived",
            details: {
              failed_count: failures.length,
              target_count: targets.length,
            },
            message: "Could not delete all archived chats.",
            setError,
          },
        );
        await refresh();
      }
    } catch (e) {
      setError(String(e));
      await refresh();
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        for (const id of targetIds) next.delete(id);
        return next;
      });
      setDeletingAll(false);
    }
  }, [archivePort, archivedSessions, deletingAll, refresh]);

  const confirmArchivedDelete = useCallback(() => {
    const request = deleteConfirm;
    if (!request) return;
    setDeleteConfirm(null);
    if (request.kind === "all") {
      void permanentlyDeleteAllArchived();
      return;
    }
    permanentlyDeleteSession(request.session);
  }, [deleteConfirm, permanentlyDeleteAllArchived, permanentlyDeleteSession]);

  return (
    <div>
      <header className="lens-settings-page-header-row-center">
        <h1 className="lens-settings-page-title">Archived chats</h1>
        {archivedSessions.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={loading || deletingAll}
            onClick={() => setDeleteConfirm({ kind: "all" })}
          >
            {deletingAll ? (
              <Loader2 className="lens-settings-spin-md" />
            ) : (
              <Trash2 className="lens-settings-glyph-md" />
            )}
            Delete all
          </Button>
        ) : null}
      </header>

      <section className="lens-settings-section">
        {error && (
          <div className="lens-settings-inline-error">
            {error}
          </div>
        )}
        {loading && archivedSessions.length === 0 ? (
          <div className="lens-settings-state-row">
            <Loader2 className="lens-settings-spin-lg" />
            Loading archived chats
          </div>
        ) : archivedSessions.length === 0 ? (
          <div className="lens-settings-empty-row">
            No archived chats.
          </div>
        ) : (
          <div className="lens-settings-archived-list">
            {archivedSessions.map((session) => {
              const projectName = session.project_id
                ? projectNameById.get(session.project_id)
                : null;
              const busy = busyIds.has(session.id);
              const open = openSessionId === session.id;
              const messages = messageCache[session.id] ?? [];
              const previewLoading = previewLoadingIds.has(session.id);
              const previewError = previewErrors[session.id] ?? null;

              return (
                <article key={session.id} className="lens-settings-archived-item">
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={open}
                    data-open={open ? "true" : "false"}
                    onClick={() => toggleSession(session)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        toggleSession(session);
                      }
                    }}
                    className="lens-settings-archived-row"
                  >
                    <div className="u-min-w-0">
                      <div className="lens-settings-archived-title">
                        {session.title}
                      </div>
                      <div className="lens-settings-archived-meta">
                        {formatArchivedChatDate(session.archived_at ?? session.updated_at)}
                        {projectName ? ` · ${projectName}` : ""}
                      </div>
                    </div>
                    <div className="u-row u-shrink-0 u-gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation();
                          restoreSession(session);
                        }}
                      >
                        {busy ? (
                          <Loader2 className="lens-settings-spin-sm" />
                        ) : (
                          <ArchiveRestore className="lens-settings-glyph-sm" />
                        )}
                        Unarchive
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy}
                        title="Delete permanently"
                        aria-label={`Delete archived chat ${session.title}`}
                        className="lens-settings-archived-delete-btn"
                        onClick={(event) => {
                          event.stopPropagation();
                          setDeleteConfirm({ kind: "single", session });
                        }}
                      >
                        <Trash2 className="lens-settings-glyph-sm" />
                      </Button>
                      <ChevronDown
                        className="lens-settings-archived-caret"
                        data-open={open ? "true" : "false"}
                      />
                    </div>
                  </div>

                  {open && (
                    <ArchivedChatTranscript
                      session={session}
                      messages={messages}
                      loading={previewLoading}
                      error={previewError}
                    />
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
      <ArchivedChatsDeleteDialog
        request={deleteConfirm}
        count={archivedSessions.length}
        busy={deletingAll}
        onCancel={() => setDeleteConfirm(null)}
        onConfirm={confirmArchivedDelete}
      />
    </div>
  );
}

function ArchivedChatTranscript({
  session,
  messages,
  loading,
  error,
}: {
  session: SessionMeta;
  messages: ChatMessage[];
  loading: boolean;
  error: string | null;
}) {
  const rows = useMemo(
    () =>
      messages.map(
        (message): ChatStreamRow => ({
          ...message,
          kind: "message",
        }),
      ),
    [messages],
  );
  const chat = useMemo(
    () =>
      createMockChatPort({
        bootError: error,
        messages,
        ready: !loading,
        rows,
        sessionId: session.id,
        status: error ? "error" : loading ? "booting" : "readonly",
      }),
    [error, loading, messages, rows, session.id],
  );

  return (
    <div className="lens-settings-transcript-wrapper">
      <div className="lens-settings-transcript-panel">
        <div className="lens-settings-transcript-head">
          <span className="u-truncate">
            {messages.length} message{messages.length === 1 ? "" : "s"}
          </span>
          <span className="u-truncate">id: {session.id}</span>
        </div>

        {loading ? (
          <div className="u-row u-gap-2 lens-settings-empty-row">
            <Loader2 className="lens-settings-spin-lg" />
            Loading transcript
          </div>
        ) : null}
        {!loading && !error && messages.length === 0 ? (
          <div className="lens-settings-empty-row">
            No cached transcript for this chat.
          </div>
        ) : null}
        {error || messages.length > 0 ? (
          <div className="lens-settings-transcript-chat">
            <ArchivedTranscriptView chat={chat} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ArchivedChatsDeleteDialog({
  busy,
  count,
  onCancel,
  onConfirm,
  request,
}: {
  busy: boolean;
  count: number;
  onCancel: () => void;
  onConfirm: () => void;
  request: { kind: "single"; session: SessionMeta } | { kind: "all" } | null;
}) {
  if (!request) return null;
  const title =
    request.kind === "all"
      ? `Delete all ${count} archived chats?`
      : `Delete "${request.session.title}" permanently?`;
  const body =
    request.kind === "all"
      ? "This permanently deletes every archived chat. This cannot be undone."
      : "This permanently deletes this archived chat. This cannot be undone.";

  return (
    <div className="lens-modal-overlay lens-settings-modal-overlay">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-delete-title"
        className="lens-modal-panel lens-settings-modal-panel"
      >
        <h2 id="archived-delete-title" className="lens-settings-section-title">
          {title}
        </h2>
        <p className="lens-settings-dialog-body">{body}</p>
        <div className="lens-settings-dialog-actions">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={onConfirm}
            className="lens-settings-delete-btn"
          >
            {busy ? <Loader2 className="lens-settings-spin-md" /> : null}
            Delete
          </Button>
        </div>
      </section>
    </div>
  );
}

function formatArchivedChatDate(ms: number): string {
  if (!ms) return "Unknown date";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}

function formatErrorReason(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}
