import { useRef, useState, type FormEvent } from "react";
import { Button, Disclosure, Input, Meter, Textarea } from "@/ui/design/primitives";
import { ConfirmDialog, TabStrip } from "@/ui/design/patterns";
import type { ActionTrack } from "@/runtime/types/projects";
import {
  trackProgress,
  type ActionItem,
  type ActionTrackTab,
} from "./actionBoardModel";
import type { ActionBoardTracks } from "./actionBoardStore";
import { Pill } from "./ActionBoardShared";

type TracksApi = Pick<ActionBoardTracks, "create" | "update" | "reorder" | "remove" | "status">;

function message(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : String(error || "unknown error");
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*/, "")
    .replace(/^[A-Za-z]*Error:\s*/, "")
    .replace(/^[a-z_]+\.[a-z_]+:\s*/, "");
}

function taskCount(count: number): string {
  return count === 1 ? "1 task" : `${count} tasks`;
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
  api,
  activeTab,
  onSelectTab,
  projectId,
  tracks,
  notice,
  error,
  onNotice,
  onError,
}: {
  api: TracksApi;
  activeTab: ActionTrackTab;
  onSelectTab: (tab: ActionTrackTab) => void;
  projectId: string;
  tracks: readonly ActionTrack[];
  notice: string | null;
  error: string | null;
  onNotice: (text: string | null) => void;
  onError: (text: string | null) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  // Counts edits to the name; a write settles the form only if none came after it.
  const nameEdits = useRef(0);
  const [busy, setBusy] = useState(false);
  const visible = tracks.filter((track) => track.state === "active" || track.id === activeTab);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const submitted = name;
    const editsAtSubmit = nameEdits.current;
    setBusy(true);
    onError(null);
    try {
      const created = await api.create(projectId, { name: submitted });
      // Settle only the submitted revision: a name typed since stays in the form.
      if (nameEdits.current === editsAtSubmit) {
        setName("");
        setAdding(false);
      }
      onNotice(null);
      onSelectTab(created.id);
    } catch (failure) {
      onError(`Could not add the track: ${message(failure)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lens-board-tracks">
      <TabStrip
        ariaLabel="Project tracks"
        className="lens-board-track-tabs"
        activeId={activeTab}
        onSelect={(id) => onSelectTab(id)}
        items={[
          { id: "overview", label: "Overview" },
          ...visible.map((track) => ({
            id: track.id,
            label: track.state === "archived" ? `${track.name} (archived)` : track.name,
            title: track.ref,
          })),
          { id: "none", label: "No track" },
          { id: "all", label: "All tasks" },
        ]}
        trailingAction={
          adding ? null : (
            <Button variant="ghost" size="xs" onClick={() => setAdding(true)}>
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
          <Button variant="ghost" size="xs" onClick={() => setAdding(false)}>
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
  const [deleting, setDeleting] = useState<ActionTrack | null>(null);
  const active = tracks.filter((track) => track.state === "active");
  const archived = tracks.filter((track) => track.state === "archived");
  const loose = items.filter((item) => !item.trackId && item.status !== "cancelled").length;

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
        <p className="lens-board-track-note">No tracks yet. Add one to group this project's tasks.</p>
      )}
      <p className="lens-board-track-note">No track: {taskCount(loose)}</p>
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
  // Each editor carries an edit revision; a write settles it only if no edit
  // came after the submit (never by comparing the text).
  const [renaming, setRenaming] = useState<{ text: string; revision: number } | null>(null);
  // The summary draft is the user's from the first keystroke: refreshes only
  // move its base, never its text (C38 rule, one field).
  const [summary, setSummary] = useState<{ base: string; text: string; revision: number } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const progress = progressText(items, track.id);

  const run = async (what: string, write: () => Promise<unknown>, done: () => void) => {
    onError(null);
    try {
      await write();
      done();
    } catch (failure) {
      onError(`Could not ${what}: ${message(failure)}`);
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
          <Button variant="ghost" size="xs" onClick={() => setRenaming({ text: track.name, revision: 0 })}>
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
            const submitted = renaming;
            void run(
              "rename the track",
              () => api.update(track.id, { name: submitted.text }),
              // Close only if no edit came after this submit.
              () =>
                setRenaming((current) =>
                  current !== null && current.revision === submitted.revision ? null : current,
                ),
            );
          }}
        >
          <Input
            aria-label="Track name"
            value={renaming.text}
            autoFocus
            onChange={(event) =>
              setRenaming({ text: event.target.value, revision: renaming.revision + 1 })
            }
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
            onClick={() => setSummary({ base: track.summary, text: track.summary, revision: 0 })}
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
            const submitted = summary;
            void run(
              "save the summary",
              () => api.update(track.id, { summary: submitted.text }),
              // Settle only the submitted revision: an edit since stays the
              // user's, now over the saved value.
              () =>
                setSummary((current) =>
                  current === null || current.revision === submitted.revision
                    ? null
                    : { ...current, base: submitted.text },
                ),
            );
          }}
        >
          <Textarea
            aria-label="Track summary"
            className="lens-board-textarea"
            value={summary.text}
            onChange={(event) =>
              setSummary({ base: summary.base, text: event.target.value, revision: summary.revision + 1 })
            }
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = track ? items.filter((item) => item.trackId === track.id).length : 0;
  return (
    <ConfirmDialog
      open={track !== null}
      title={`Delete track ${track?.name ?? ""}?`}
      description={`Its ${taskCount(count)} stay in ${projectName || "the project"} without a track. The track itself cannot be restored.`}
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
              `Track ${track.name} deleted. ${taskCount(result.cleared_task_count)} no longer ${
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
