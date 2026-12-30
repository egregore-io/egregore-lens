import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button, Disclosure, Input, Meter, Textarea } from "@/ui/design/primitives";
import { ConfirmDialog, TabStrip } from "@/ui/design/patterns";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { ActionTrack } from "@/runtime/types/projects";
import {
  trackProgress,
  type ActionItem,
  type ActionTrackTab,
} from "./actionBoardModel";
import type { ActionBoardTracks } from "./actionBoardStore";
import { itemKind } from "./actionBoardColumns";
import { Pill } from "./ActionBoardShared";
import { keepActiveTabInView, markEdges } from "./actionBoardTrackStrip";
import { wordOf, type BoardWord } from "@/lib/boardWord";

type TracksApi = Pick<ActionBoardTracks, "create" | "update" | "reorder" | "remove" | "status">;

function message(error: unknown): string {
  return humanErrorMessage(error, "Something went wrong. Please try again.");
}

/** One opening of a track editor: its id, text, edit revision and newest submit. */
type EditorVisit = { visit: number; text: string; revision: number; lastSubmit: number };

/** The editor still open is the visit that sent `submitted`, and that was its newest submit. */
function ownsEditor(current: EditorVisit | null, submitted: EditorVisit): boolean {
  return current !== null && current.visit === submitted.visit && current.lastSubmit === submitted.lastSubmit;
}

function taskCount(count: number, word: BoardWord): string {
  return count === 1 ? `1 ${word}` : `${count} ${word}s`;
}

function progressText(items: readonly ActionItem[], trackId: string) {
  const { done, total } = trackProgress(items, trackId);
  return { done, total, text: `${done} / ${total} done` };
}

/**
 * The selected project's track tabs (Overview, its active tracks in order,
 * No track, All tasks), the Add track form and the track notices.
 */
export function ActionBoardTrackBar({
  allTasksFirst = false,
  api,
  activeTab,
  onSelectTab,
  projectId,
  tracks,
  notice,
  error,
  onNotice,
  onError,
  startAdding = false,
  onCancelAdding,
}: {
  allTasksFirst?: boolean;
  api: TracksApi;
  activeTab: ActionTrackTab;
  onSelectTab: (tab: ActionTrackTab) => void;
  projectId: string;
  tracks: readonly ActionTrack[];
  notice: string | null;
  error: string | null;
  onNotice: (text: string | null) => void;
  onError: (text: string | null) => void;
  /** Opens with the name field, where the first track is added. */
  startAdding?: boolean;
  onCancelAdding?: () => void;
}) {
  const word = wordOf(projectId);
  const [adding, setAdding] = useState(startAdding);
  const [name, setName] = useState("");
  // Counts edits to the name; a write settles the form only if none came after it.
  const nameEdits = useRef(0);
  // One visit id per opening of the form, never reset: an answer settles,
  // reports into or navigates from only the visit that submitted it.
  const formOpens = useRef(0);
  const [formVisit, setFormVisit] = useState(0);
  const formRef = useRef({ adding, visit: formVisit });
  formRef.current = { adding, visit: formVisit };
  const [busy, setBusy] = useState(false);
  const visible = tracks.filter((track) => track.state === "active" || track.id === activeTab);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const submitted = name;
    const editsAtSubmit = nameEdits.current;
    const visit = formVisit;
    setBusy(true);
    onError(null);
    try {
      const created = await api.create(projectId, { name: submitted });
      if (formRef.current.visit !== visit) return;
      // Settle only the submitted revision: a name typed since stays in the form.
      if (formRef.current.adding && nameEdits.current === editsAtSubmit) {
        setName("");
        setAdding(false);
      }
      onNotice(null);
      onSelectTab(created.id);
    } catch (failure) {
      if (formRef.current.adding && formRef.current.visit === visit) {
        onError(`Could not add the track: ${message(failure)}`);
      }
    } finally {
      setBusy(false);
    }
  };

  // The active tab stays whole in view when the tabs scroll; the edges fade where more lie beyond.
  const barRef = useRef<HTMLDivElement | null>(null);
  const trackNames = visible.map((track) => track.name).join("\n");
  useLayoutEffect(() => {
    const strip = barRef.current?.querySelector<HTMLElement>(".lens-board-track-tabs");
    if (!strip) return;
    keepActiveTabInView(strip);
    const onScroll = () => markEdges(strip);
    strip.addEventListener("scroll", onScroll, { passive: true });
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => keepActiveTabInView(strip));
    resize?.observe(strip);
    return () => {
      strip.removeEventListener("scroll", onScroll);
      resize?.disconnect();
    };
  }, [activeTab, trackNames]);

  return (
    <div className="lens-board-tracks" ref={barRef}>
      <TabStrip
        ariaLabel="Project tracks"
        className="lens-board-track-tabs"
        activeId={activeTab}
        onSelect={(id) => onSelectTab(id)}
        items={[
          allTasksFirst ? { id: "all", label: `All ${word}s` } : { id: "overview", label: "Overview" },
          ...visible.map((track) => ({
            id: track.id,
            label: <span className="lens-board-track-label">{track.state === "archived" ? `${track.name} (archived)` : track.name}</span>,
            // The full name (a long one is cut on the tab) after its alias.
            title: track.ref ? `${track.ref}: ${track.name}` : track.name,
          })),
          { id: "none", label: "No track" },
          allTasksFirst ? { id: "overview", label: "Overview" } : { id: "all", label: `All ${word}s` },
        ]}
        trailingAction={
          adding ? null : (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                formOpens.current += 1;
                setFormVisit(formOpens.current);
                setAdding(true);
              }}
            >
              Add track
            </Button>
          )
        }
      />
      {adding ? (
        <form className="lens-board-track-form" aria-label="Add track" onSubmit={submit}>
          <Input
            aria-label="New track name"
            placeholder="Track name"
            value={name}
            autoFocus
            onChange={(event) => {
              nameEdits.current += 1;
              setName(event.target.value);
            }}
          />
          <Button type="submit" size="xs" disabled={busy}>
            Add
          </Button>
          <Button variant="ghost" size="xs" onClick={() => { setAdding(false); onError(null); onCancelAdding?.(); }}>
            Cancel
          </Button>
        </form>
      ) : null}
      {api.status.state === "unavailable" ? (
        <p className="lens-board-track-note" data-tone="error" role="alert">
          Tracks are not available in this window.
        </p>
      ) : null}
      {api.status.state === "stale" ? (
        <p className="lens-board-track-note" role="alert">
          Could not refresh tracks ({api.status.error}). Showing the last loaded tracks.
        </p>
      ) : null}
      {error ? (
        <p className="lens-board-track-note" data-tone="error" role="alert">
          {error}
        </p>
      ) : null}
      <p className="lens-board-track-note" role="status" aria-label="Track notice">
        {notice ?? ""}
      </p>
    </div>
  );
}

/** Overview: every track with its summary and progress, and the track controls. */
export function ActionBoardTrackOverview({
  api,
  items,
  projectId,
  projectName,
  tracks,
  onSelectTab,
  onNotice,
  onError,
}: {
  api: TracksApi;
  items: readonly ActionItem[];
  projectId: string;
  projectName: string;
  tracks: readonly ActionTrack[];
  onSelectTab: (tab: ActionTrackTab) => void;
  onNotice: (text: string | null) => void;
  onError: (text: string | null) => void;
}) {
  const word = wordOf(projectId);
  const [deleting, setDeleting] = useState<ActionTrack | null>(null);
  const active = tracks.filter((track) => track.state === "active");
  const archived = tracks.filter((track) => track.state === "archived");
  // Dropped is a KIND (C37): its board's dropped column, never the literal id "cancelled".
  const loose = items.filter((item) => !item.trackId && itemKind(item) !== "dropped").length;

  const run = async (what: string, write: () => Promise<unknown>) => {
    onError(null);
    try {
      await write();
    } catch (failure) {
      onError(`Could not ${what}: ${message(failure)}`);
    }
  };

  const move = (track: ActionTrack, offset: -1 | 1) => {
    const order = active.map((entry) => entry.id);
    const index = order.indexOf(track.id);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    // The backend takes every track of the project once; archived ones keep
    // their order, after the active ones.
    void run("reorder the tracks", () =>
      api.reorder(projectId, [...order, ...archived.map((entry) => entry.id)]),
    );
  };

  const row = (track: ActionTrack, index: number) => {
    const progress = progressText(items, track.id);
    const isActive = track.state === "active";
    return (
      <li key={track.id} className="lens-board-track-row" aria-label={`Track ${track.name}`}>
        <div className="lens-board-track-row-head">
          <Button variant="ghost" size="xs" className="lens-board-track-name" onClick={() => onSelectTab(track.id)}>
            {track.name}
          </Button>
          <span className="lens-board-track-alias">{track.ref}</span>
          <span className="lens-board-track-progress">{progress.text}</span>
          <span className="lens-board-track-actions">
            {isActive ? (
              <>
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label={`Move ${track.name} up`}
                  disabled={index === 0}
                  onClick={() => move(track, -1)}
                >
                  Up
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label={`Move ${track.name} down`}
                  disabled={index === active.length - 1}
                  onClick={() => move(track, 1)}
                >
                  Down
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label={`Archive ${track.name}`}
                  onClick={() => void run("archive the track", () => api.update(track.id, { state: "archived" }))}
                >
                  Archive
                </Button>
              </>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                aria-label={`Restore ${track.name}`}
                onClick={() => void run("restore the track", () => api.update(track.id, { state: "active" }))}
              >
                Restore
              </Button>
            )}
            <Button variant="ghost" size="xs" aria-label={`Delete ${track.name}`} onClick={() => setDeleting(track)}>
              Delete
            </Button>
          </span>
        </div>
        <Meter
          className="lens-board-track-meter"
          label={`${track.name} progress`}
          value={progress.done}
          max={progress.total}
          warnAt={2}
        />
        <p className="lens-board-track-summary">{track.summary || "No summary yet."}</p>
      </li>
    );
  };

  return (
    <section className="lens-board-track-overview" aria-label="Tracks overview">
      {active.length ? (
        <ol className="lens-board-track-list">{active.map(row)}</ol>
      ) : (
        <p className="lens-board-track-note">No tracks yet. Add one to group this project's {word}s.</p>
      )}
      <p className="lens-board-track-note">No track: {taskCount(loose, word)}</p>
      {archived.length ? (
        <Disclosure label="Archived tracks" meta={archived.length} defaultOpen={false}>
          <ol className="lens-board-track-list">{archived.map(row)}</ol>
        </Disclosure>
      ) : null}
      <DeleteTrackDialog
        api={api}
        items={items}
        projectName={projectName}
        track={deleting}
        onClose={() => setDeleting(null)}
        onDeleted={(text) => onNotice(text)}
        onError={onError}
      />
    </section>
  );
}

/** A track tab's header: name, alias, progress, summary and the track controls. */
export function ActionBoardTrackHeader({
  api,
  items,
  projectName,
  track,
  onDeleted,
  onError,
}: {
  api: TracksApi;
  items: readonly ActionItem[];
  projectName: string;
  track: ActionTrack;
  onDeleted: (text: string) => void;
  onError: (text: string | null) => void;
}) {
  // Each opening of an editor is a visit with its own id, never reset, so
  // Cancel and reopen can never reuse one. Within a visit, edits carry a
  // revision and submits an order. An answer settles, re-bases or reports
  // into the editor only if it is that visit's newest submit; it closes the
  // editor only if no edit came after it (never by comparing the text).
  const opens = useRef(0);
  const submits = useRef(0);
  const [renaming, setRenaming] = useState<EditorVisit | null>(null);
  // The summary draft is the user's from the first keystroke: refreshes only
  // move its base, never its text (C38 rule, one field).
  const [summary, setSummary] = useState<(EditorVisit & { base: string }) | null>(null);
  const latest = useRef({ renaming, summary });
  latest.current = { renaming, summary };
  const [deleting, setDeleting] = useState(false);
  const progress = progressText(items, track.id);

  const open = (text: string): EditorVisit => {
    opens.current += 1;
    return { visit: opens.current, text, revision: 0, lastSubmit: 0 };
  };

  const run = async (
    what: string,
    write: () => Promise<unknown>,
    done: () => void,
    owns: () => boolean = () => true,
  ) => {
    onError(null);
    try {
      await write();
      done();
    } catch (failure) {
      if (owns()) onError(`Could not ${what}: ${message(failure)}`);
    }
  };

  return (
    <section className="lens-board-track-header" aria-label={`Track ${track.name}`}>
      <div className="lens-board-track-row-head">
        <h2 className="lens-board-track-title">{track.name}</h2>
        <span className="lens-board-track-alias">{track.ref}</span>
        {track.state === "archived" ? <Pill tone="amber">Archived</Pill> : null}
        <span className="lens-board-track-progress">{progress.text}</span>
        <span className="lens-board-track-actions">
          <Button variant="ghost" size="xs" onClick={() => setRenaming(open(track.name))}>
            Rename
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={() =>
              void run(
                track.state === "active" ? "archive the track" : "restore the track",
                () => api.update(track.id, { state: track.state === "active" ? "archived" : "active" }),
                () => undefined,
              )
            }
          >
            {track.state === "active" ? "Archive" : "Restore"}
          </Button>
          <Button variant="ghost" size="xs" onClick={() => setDeleting(true)}>
            Delete track
          </Button>
        </span>
      </div>
      <Meter
        className="lens-board-track-meter"
        label={`${track.name} progress`}
        value={progress.done}
        max={progress.total}
        warnAt={2}
      />
      {renaming !== null ? (
        <form
          className="lens-board-track-form"
          aria-label="Rename track"
          onSubmit={(event) => {
            event.preventDefault();
            submits.current += 1;
            const submitted = { ...renaming, lastSubmit: submits.current };
            setRenaming((current) =>
              current && current.visit === submitted.visit ? { ...current, lastSubmit: submitted.lastSubmit } : current,
            );
            const owns = () => ownsEditor(latest.current.renaming, submitted);
            void run(
              "rename the track",
              () => api.update(track.id, { name: submitted.text }),
              // Close only this visit's newest submit, and only if no edit came after it.
              () =>
                setRenaming((current) =>
                  ownsEditor(current, submitted) && current?.revision === submitted.revision ? null : current,
                ),
              owns,
            );
          }}
        >
          <Input
            aria-label="Track name"
            value={renaming.text}
            autoFocus
            onChange={(event) => {
              const text = event.target.value;
              setRenaming((current) => (current ? { ...current, text, revision: current.revision + 1 } : current));
            }}
          />
          <Button type="submit" size="xs">
            Save name
          </Button>
          <Button variant="ghost" size="xs" onClick={() => setRenaming(null)}>
            Cancel
          </Button>
        </form>
      ) : null}
      {summary === null ? (
        <div className="lens-board-track-summary-row">
          <p className="lens-board-track-summary">{track.summary || "No summary yet."}</p>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setSummary({ ...open(track.summary), base: track.summary })}
          >
            Edit summary
          </Button>
        </div>
      ) : (
        <form
          className="lens-board-track-form"
          aria-label="Edit track summary"
          onSubmit={(event) => {
            event.preventDefault();
            submits.current += 1;
            const submitted = { ...summary, lastSubmit: submits.current };
            setSummary((current) =>
              current && current.visit === submitted.visit ? { ...current, lastSubmit: submitted.lastSubmit } : current,
            );
            const owns = () => ownsEditor(latest.current.summary, submitted);
            void run(
              "save the summary",
              () => api.update(track.id, { summary: submitted.text }),
              // Only this visit's newest submit settles: it closes the editor
              // if no edit came after it, else the edit stays the user's over
              // the saved value. Any other answer leaves the editor alone.
              () =>
                setSummary((current) => {
                  if (!current || !ownsEditor(current, submitted)) return current;
                  return current.revision === submitted.revision ? null : { ...current, base: submitted.text };
                }),
              owns,
            );
          }}
        >
          <Textarea
            aria-label="Track summary"
            className="lens-board-textarea"
            value={summary.text}
            onChange={(event) => {
              const text = event.target.value;
              setSummary((current) => (current ? { ...current, text, revision: current.revision + 1 } : current));
            }}
          />
          {track.summary !== summary.base && track.summary !== summary.text ? (
            <span className="lens-board-track-note">
              Changed elsewhere to "{track.summary || "(empty)"}". Your text is kept; Save replaces it.
            </span>
          ) : null}
          <Button type="submit" size="xs">
            Save summary
          </Button>
          <Button variant="ghost" size="xs" onClick={() => setSummary(null)}>
            Cancel
          </Button>
        </form>
      )}
      <DeleteTrackDialog
        api={api}
        items={items}
        projectName={projectName}
        track={deleting ? track : null}
        onClose={() => setDeleting(false)}
        onDeleted={onDeleted}
        onError={onError}
      />
    </section>
  );
}

function DeleteTrackDialog({
  api,
  items,
  projectName,
  track,
  onClose,
  onDeleted,
  onError,
}: {
  api: TracksApi;
  items: readonly ActionItem[];
  projectName: string;
  track: ActionTrack | null;
  onClose: () => void;
  onDeleted: (text: string) => void;
  onError: (text: string | null) => void;
}) {
  const word = wordOf(track?.project_id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = track ? items.filter((item) => item.trackId === track.id).length : 0;
  return (
    <ConfirmDialog
      open={track !== null}
      title={`Delete track ${track?.name ?? ""}?`}
      description={`Its ${taskCount(count, word)} stay in ${projectName || "the project"} without a track. The track itself cannot be restored.`}
      confirmLabel="Delete track"
      destructive
      busy={busy}
      error={error}
      onCancel={() => {
        setError(null);
        onClose();
      }}
      onConfirm={() => {
        if (!track) return;
        setBusy(true);
        setError(null);
        onError(null);
        api.remove(track.id).then(
          (result) => {
            setBusy(false);
            onClose();
            onDeleted(
              `Track ${track.name} deleted. ${taskCount(result.cleared_task_count, word)} no longer ${
                result.cleared_task_count === 1 ? "has" : "have"
              } a track.`,
            );
          },
          (failure: unknown) => {
            setBusy(false);
            setError(message(failure));
          },
        );
      }}
    />
  );
}
