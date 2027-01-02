import { useCallback, useEffect, useState } from "react";
import { Button } from "@/ui/design/primitives";
import { PageComing } from "@/ui/design/patterns/layout";
import {
  CommentThreads, ReadOnlyCommentThreads, useFileOwnership, useProjectCommentDelivery,
  useRuntimeCommentsPort, type CommentSubjectInput, type TaskDiscussionSummaries,
} from "@/ui/extensions/host";

type SurfaceRow = NonNullable<ReturnType<typeof TaskDiscussionSummaries.useProjectSurfaces>["rows"]>[number];
type Props = { row: SurfaceRow; localAuthorLabel(stored: string): string | undefined };
type Port = NonNullable<ReturnType<typeof useRuntimeCommentsPort>>;
type EntryPage = Awaited<ReturnType<Port["listEntries"]>>;
const NO_MARKS = [] as const;

export function SurfaceThreadPanel({ row, localAuthorLabel }: Props) {
  if (!row.projectId || row.thread.projectId !== row.projectId || row.thread.id !== row.threadId) {
    return <p role="status">This discussion is unavailable in this project.</p>;
  }
  if (!row.subject) {
    return <ReviewThread key={JSON.stringify([row.projectId, row.threadId, row.latest?.id, row.count])}
      row={row} localAuthorLabel={localAuthorLabel} />;
  }
  return <DocumentThread row={row} subject={row.subject} localAuthorLabel={localAuthorLabel} />;
}

function DocumentThread({ row, subject, localAuthorLabel }: Props & { subject: CommentSubjectInput }) {
  const port = useRuntimeCommentsPort();
  const { projectId, threadId } = row;
  const delivery = useProjectCommentDelivery({ projectId, assigneeId: null });
  // A captured range is a snapshot. Never use its relative path for an owner lookup or navigation.
  const ownership = useFileOwnership({
    port, path: subject.kind === "file" ? subject.path : null, marks: NO_MARKS, delivery,
  });
  const selected = useCallback((thread: SurfaceRow["thread"]) =>
    thread.id === threadId && thread.projectId === projectId, [threadId, projectId]);
  return <>
    {subject.kind === "file_range" && <blockquote className="lens-comments-subject-quote">{subject.quote}</blockquote>}
    <CommentThreads
      subject={subject}
      label={`Comments on ${row.title}`}
      presentation="conversation"
      localAuthorLabel={localAuthorLabel}
      scope={threadId}
      initialThreadRef={row.alias}
      threadFilter={selected}
      delivery={subject.kind === "file" ? ownership.ownerDelivery : delivery}
      newThreadBlocked="Start a new discussion on the original surface."
    />
  </>;
}

// Visual marks require the review host's version and placement context to reply.
function ReviewThread({ row, localAuthorLabel }: Props) {
  const port = useRuntimeCommentsPort();
  const { threadId } = row;
  const [request, setRequest] = useState<{ before?: number; prior?: EntryPage; port?: Port }>({});
  const [result, setResult] = useState<{ request: typeof request; port: Port; page: EntryPage | null }>();
  const prior = request.port === port ? request.prior : undefined;
  const before = request.port === port ? request.before : undefined;
  useEffect(() => {
    if (!port) return;
    let active = true;
    async function read(reader: Port) {
      try {
        const page = await reader.listEntries(threadId, { olderThan: before, limit: 50 });
        if (!active) return;
        if (page.threadId !== threadId || page.entries.some(entry => entry.threadId !== threadId)
          || (before !== undefined && page.olderEntries !== null && page.olderEntries >= before)) {
          throw new Error("Unexpected comment page");
        }
        setResult({ request, port: reader, page: prior
          ? { ...page, entries: [...page.entries, ...prior.entries] }
          : page });
      } catch {
        if (active) setResult({ request, port: reader, page: null });
      }
    }
    void read(port);
    return () => { active = false; };
  }, [port, threadId, request, before, prior]);

  if (!port) return <p role="status">Review comments are unavailable.</p>;
  const page = result?.request === request && result.port === port ? result.page : undefined;
  const entries = (page ?? prior)?.entries.map(entry => {
    if (entry.author.kind !== "user") return entry;
    const label = localAuthorLabel(entry.author.label);
    return label ? { ...entry, author: { ...entry.author, label } } : entry;
  });
  return <>
    <p>Reply to this mark in the original review.</p>
    {page === undefined ? <PageComing shape="rows" label="Loading comments…" /> : page === null ? (
      <div role="status">Could not load review comments.{" "}
        <Button size="xs" variant="ghost" onClick={() => setRequest({ ...request })}>Retry</Button>
      </div>
    ) : page.olderEntries !== null && (
      <Button size="xs" variant="ghost"
        onClick={() => setRequest({ port, prior: page, before: page.olderEntries ?? undefined })}>
        Show earlier comments
      </Button>
    )}
    {entries && <ReadOnlyCommentThreads label={`Comments on ${row.title}`}
      threads={[{ thread: row.thread, entries }]} />}
  </>;
}
