import { useCallback, useEffect, useMemo, useState } from "react";
import { ArchiveRestore, ChevronRight, Search, Trash2 } from "lucide-react";
import "./nativePanels.css";
import { Button, Input, Spinner } from "@/ui/design/primitives";
import {
  AsyncListBoundary,
  ClickableRow,
  ConfirmDialog,
  EmptyState,
  PageComing,
} from "@/ui/design/patterns";
import type { ChatMessage, ChatStreamRow } from "@/lib/types";
import { humanErrorMessage } from "@/lib/humanErrors";
import { useSubscribe } from "@/lib/useSubscribe";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { surfaceUserActionError } from "@/stores/userActions";
import { createMockChatPort, type ChatPort, type ProjectMeta, type SessionMeta } from "@/ports";
import { useSettingsLook } from "@/ui/design/patterns/settingRows";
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
    />
  );
}

export function ArchivedChatsPage() {
  const quiet = useSettingsLook();
  const [query, setQuery] = useState("");
  const archivePort = useSessionArchivePort();
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [loading, setLoading] = useState(true);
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
      setError(humanErrorMessage(sessionResult.reason, "Could not load archived chats."));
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

  const term = query.trim().toLowerCase();
  const matches = term
    ? archivedSessions.filter((session) =>
        [session.title, projectNameById.get(session.project_id ?? "")]
          .some((field) => field?.toLowerCase().includes(term)),
      )
    : archivedSessions;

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
        setError(humanErrorMessage(e, "Could not update archived chat."));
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
      setError(humanErrorMessage(e, "Could not delete archived chats."));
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
    <div className="lens-native-panels lens-archive-panel">
      <header className="u-row u-gap-2">
        <h2 className="lens-settings-group-title u-flex-1" data-settings-row="conversations">{quiet ? "Chats" : "Conversations"} <small>{archivedSessions.length}</small></h2>
        {archivedSessions.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="lens-archive-risk"
            data-settings-row="delete-all"
            disabled={loading || deletingAll || busyIds.size > 0}
            onClick={() => setDeleteConfirm({ kind: "all" })}
          >
            {deletingAll ? (
              <Spinner size="sm" className="lens-settings-spin-md" />
            ) : (
              <Trash2 className="lens-settings-glyph-md" />
            )}
            Delete all
          </Button>
        ) : null}
      </header>
      {archivedSessions.length > 0 && (
        <label className="lens-archive-search" data-settings-row="search-archived-chats">
          <Search aria-hidden="true" />
          <Input type="search" aria-label="Search archived chats" placeholder={quiet ? "Find an archived chat" : "Search archived chats"}
            value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
      )}

      <section className="lens-settings-section">
        {error && (
          <div className="lens-settings-inline-error u-row u-gap-2" role="alert">
            <span className="u-flex-1">{error}</span>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={loading}
              onClick={() => void refresh()}
            >
              Retry
            </Button>
          </div>
        )}
        <AsyncListBoundary
          loading={loading}
          isEmpty={matches.length === 0}
          loadingFallback={
            <PageComing
              className="lens-settings-state-row"
              shape="rows"
              label="Loading archived chats…"
            />
          }
          emptyFallback={
            error ? null : (
              <EmptyState
                className="lens-settings-empty-row"
                body={archivedSessions.length ? quiet ? "No chat like that." : "No matching chats." : "No archived chats."}
              />
            )
          }
        >
          <div className="lens-settings-archived-list">
            {matches.map((session) => {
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
                  <div className="lens-archive-line">
                    <ClickableRow
                      aria-expanded={open}
                      data-open={open ? "true" : "false"}
                      onPress={() => toggleSession(session)}
                      className="lens-settings-archived-row"
                    >
                      <ChevronRight className="lens-settings-archived-caret" aria-hidden="true" />
                      <div className="u-min-w-0">
                        <div className="lens-settings-archived-title">
                          {session.title}
                        </div>
                        <div className="lens-settings-archived-meta">
                          {projectName ? `${projectName} · ` : ""}
                          {formatArchivedChatDate(session.archived_at ?? session.updated_at)}
                        </div>
                      </div>
                    </ClickableRow>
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
                          <Spinner size="sm" className="lens-settings-spin-sm" />
                        ) : (
                          <ArchiveRestore className="lens-settings-glyph-sm" />
                        )}
                        {quiet ? "Bring back" : "Unarchive"}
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
                    </div>
                  </div>

                  {open && previewError ? (
                    <div className="lens-settings-transcript-wrapper" role="alert">
                      Couldn’t load the transcript.{" "}
                      <Button variant="secondary" size="sm" onClick={() => void loadTranscript(session)}>Retry</Button>
                    </div>
                  ) : open && (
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
        </AsyncListBoundary>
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
        status: error ? "error" : loading ? "booting" : "ready",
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
          <span>Read only</span>
        </div>

        {loading ? (
          <PageComing
            className="lens-settings-empty-row"
            shape="rows"
            label="Loading transcript…"
          />
        ) : null}
        {!loading && !error && messages.length === 0 ? (
          <EmptyState
            className="lens-settings-empty-row"
            body="No cached transcript for this chat."
          />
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
    <ConfirmDialog
      open
      title={title}
      description={body}
      confirmLabel="Delete"
      destructive
      busy={busy}
      confirmContent={
        <>
          {busy ? <Spinner size="sm" className="lens-settings-spin-md" /> : null}
          Delete
        </>
      }
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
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
  return humanErrorMessage(error, "Something went wrong.");
}
