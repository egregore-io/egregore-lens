import { useCallback, useEffect, useMemo, useState } from "react";
import { ArchiveRestore, ChevronDown, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { ChatMessage } from "@/lib/types";
import { useSubscribe } from "@/lib/useSubscribe";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import type { ProjectMeta, SessionMeta } from "@/ports";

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
      await Promise.all(
        targets.map((session) => archivePort.deleteSession(session.id)),
      );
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
      <header className="mb-10 flex items-center justify-between gap-4">
        <h1 className="text-xl font-medium">Archived chats</h1>
        {archivedSessions.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={loading || deletingAll}
            onClick={() => setDeleteConfirm({ kind: "all" })}
          >
            {deletingAll ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-3.5" />
            )}
            Delete all
          </Button>
        ) : null}
      </header>

      <section className="overflow-hidden rounded-lg border bg-card">
        {error && (
          <div className="border-b px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        )}
        {loading && archivedSessions.length === 0 ? (
          <div className="flex min-h-24 items-center gap-2 px-4 py-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading archived chats
          </div>
        ) : archivedSessions.length === 0 ? (
          <div className="px-4 py-4 text-sm text-muted-foreground">
            No archived chats.
          </div>
        ) : (
          <div className="max-h-[calc(100vh-12rem)] overflow-y-auto">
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
                <article key={session.id} className="border-t first:border-t-0">
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={open}
                    onClick={() => toggleSession(session)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        toggleSession(session);
                      }
                    }}
                    className={`grid min-h-[68px] cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-3 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent ${
                      open ? "bg-accent/80 text-foreground" : ""
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">
                        {session.title}
                      </div>
                      <div className="mt-1 truncate text-xs text-muted-foreground">
                        {formatArchivedChatDate(session.archived_at ?? session.updated_at)}
                        {projectName ? ` · ${projectName}` : ""}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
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
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <ArchiveRestore className="size-3" />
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
                        className="text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        onClick={(event) => {
                          event.stopPropagation();
                          setDeleteConfirm({ kind: "single", session });
                        }}
                      >
                        <Trash2 className="size-3" />
                      </Button>
                      <ChevronDown
                        className={`size-4 text-muted-foreground transition-transform ${
                          open ? "rotate-180" : ""
                        }`}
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
  return (
    <div className="px-4 pb-4">
      <div className="overflow-hidden rounded-lg border bg-background/50">
        <div className="flex min-h-10 items-center justify-between gap-4 border-b px-3 py-2 text-xs text-muted-foreground">
          <span className="truncate">
            {messages.length} message{messages.length === 1 ? "" : "s"}
          </span>
          <span className="truncate">id: {session.id}</span>
        </div>

        <div className="h-[min(430px,48vh)] min-h-[260px] overflow-y-auto px-4 py-4 [scrollbar-gutter:stable]">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Loading transcript
            </div>
          ) : error ? (
            <div className="text-sm text-destructive">{error}</div>
          ) : messages.length === 0 ? (
            <div className="text-sm text-muted-foreground">
              No cached transcript for this chat.
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {messages.map((message, index) => (
                <article
                  key={message.id || `${message.role}-${index}`}
                  className={`flex flex-col gap-1 ${
                    message.role === "user" ? "items-end" : "items-start"
                  }`}
                >
                  <div className="px-1 text-[11px] font-medium uppercase tracking-[0.04em] text-muted-foreground">
                    {message.role}
                    {message.timestamp ? ` · ${formatPreviewTime(message.timestamp)}` : ""}
                  </div>
                  <div
                    className={`max-w-full whitespace-pre-wrap break-words text-sm leading-6 ${
                      message.role === "user"
                        ? "rounded-2xl bg-accent px-3 py-2 text-accent-foreground md:max-w-[88%]"
                        : "w-full"
                    }`}
                  >
                    {message.content}
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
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
    <div className="lens-modal-overlay fixed inset-0 z-[120] flex items-center justify-center px-6 py-8">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-delete-title"
        className="lens-modal-panel w-full max-w-[420px] border bg-card p-4"
      >
        <h2 id="archived-delete-title" className="text-sm font-semibold">
          {title}
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">{body}</p>
        <div className="mt-5 flex justify-end gap-2">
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
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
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

function formatPreviewTime(ms: number): string {
  if (!ms) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}
