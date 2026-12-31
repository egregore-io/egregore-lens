import { WorkWord } from "@/ui/design/motion/WorkWord";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FileText, History, X } from "lucide-react";
import { Button, Textarea } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  readProjectSkillFile,
  readProjectSkillFileVersion,
  saveProjectSkillFile,
  type ProjectSkillFile,
} from "@/ui/extensions/host";
import { diffHunks, lineDiff } from "@/ui/extensions/host";
import { relativeTime } from "./rolesFormat";

type Load =
  | { state: "loading" }
  | { state: "ready"; file: ProjectSkillFile }
  | { state: "error"; message: string };

function errorText(error: unknown): string {
  return humanErrorMessage(error, "Something went wrong. Please try again.");
}

/**
 * One project skill file's read, save and version history: the state behind
 * SkillFilePanel and the Team page's role brief.
 */
export function useProjectSkillFile(projectId: string, name: string, defaultBody: string) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [bodies, setBodies] = useState<Record<string, string>>({});
  const [historyError, setHistoryError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    let live = true;
    setLoad({ state: "loading" });
    // A runtime that can't serve the read (it throws before a promise) is
    // shown as a read error, never a crashed tab.
    new Promise<Awaited<ReturnType<typeof readProjectSkillFile>>>((resolve) => resolve(readProjectSkillFile(projectId, name))).then(
      (file) => { if (live) setLoad({ state: "ready", file }); },
      (error) => { if (live) setLoad({ state: "error", message: errorText(error) }); },
    );
    return () => { live = false; };
  }, [projectId, name]);

  useEffect(() => {
    setHistoryOpen(false);
    setSelected(null);
    setBodies({});
    setSaveError(null);
    return refresh();
  }, [refresh]);

  const file = load.state === "ready" ? load.file : null;
  const body = file?.exists ? file.body : defaultBody;
  const latest = file?.versions[0] ?? null;

  // A version's diff is against the version before it (the first, against nothing).
  const selectedIndex = file && selected ? file.versions.findIndex((v) => v.id === selected) : -1;
  const previous = file && selectedIndex >= 0 ? file.versions[selectedIndex + 1] ?? null : null;
  useEffect(() => {
    if (!file || selectedIndex < 0) return;
    const wanted = [file.versions[selectedIndex], previous].filter((v): v is NonNullable<typeof v> => Boolean(v));
    const missing = wanted.filter((v) => bodies[v.id] === undefined);
    if (missing.length === 0) return;
    let live = true;
    Promise.all(missing.map(async (v) => readProjectSkillFileVersion(projectId, name, v.id))).then(
      (read) => {
        if (!live) return;
        setBodies((current) => {
          const next = { ...current };
          for (const item of read) next[item.version_id] = item.body;
          return next;
        });
      },
      (error) => { if (live) setHistoryError(errorText(error)); },
    );
    return () => { live = false; };
  }, [bodies, file, name, previous, projectId, selectedIndex]);

  const diff = useMemo(() => {
    if (!file || selectedIndex < 0) return null;
    const after = bodies[file.versions[selectedIndex].id];
    const before = previous ? bodies[previous.id] : "";
    if (after === undefined || before === undefined) return null;
    return diffHunks(lineDiff(before, after), 2);
  }, [bodies, file, previous, selectedIndex]);

  function toggleHistory() {
    if (!file || !latest) return;
    if (historyOpen) {
      setHistoryOpen(false);
      setSelected(null);
      return;
    }
    setHistoryOpen(true);
    setSelected(latest.id);
  }

  async function save(draft: string): Promise<boolean> {
    if (!file) return false;
    setSaving(true);
    setSaveError(null);
    try {
      const next = file.sha256 !== undefined
        ? await saveProjectSkillFile(projectId, name, draft, latest?.id ?? null, file.sha256)
        : await saveProjectSkillFile(projectId, name, draft, latest?.id ?? null);
      setLoad({ state: "ready", file: next });
      if (historyOpen && next.versions[0]) setSelected(next.versions[0].id);
      return true;
    } catch (error) {
      setSaveError(errorText(error));
      return false;
    } finally {
      setSaving(false);
    }
  }

  return {
    load, file, body, latest, refresh, save, saving, saveError, setSaveError,
    historyOpen, toggleHistory, selected, setSelected, diff, historyError,
  };
}

/** The version strip and the selected version's red/green diff. */
export function SkillFileHistory({ skill }: { skill: ReturnType<typeof useProjectSkillFile> }) {
  const { file, selected, setSelected, historyError, diff, toggleHistory } = skill;
  if (!file) return null;
  return (
    <div className="lens-roles-history">
      <div className="lens-roles-history-strip" role="tablist" aria-label="Versions">
        {file.versions.map((version) => (
          <button
            key={version.id}
            type="button"
            role="tab"
            aria-selected={selected === version.id}
            className="lens-roles-version"
            title={`${version.by} · ${new Date(version.at).toLocaleString()}`}
            onClick={() => setSelected(version.id)}
          >
            <span className="lens-roles-mono">v{version.seq}</span>
            <span className="lens-roles-quiet">{version.by} · {relativeTime(version.at)}</span>
          </button>
        ))}
        <span className="lens-roles-spacer" />
        <Button size="icon-xs" variant="quiet" aria-label="Close history" onClick={toggleHistory}>
          <X size={12} aria-hidden="true" />
        </Button>
      </div>
      {historyError ? (
        <p className="lens-roles-error" role="alert">Could not read that version: {historyError}</p>
      ) : diff ? (
        <pre className="lens-roles-diff" aria-label="Changes in this version">
          {diff.length === 0 ? (
            <div className="lens-roles-diff-line">No text changed.</div>
          ) : diff.map((line, index) => (
            <div key={index} className="lens-roles-diff-line" data-kind={line.kind}>
              {line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}{line.text}
            </div>
          ))}
        </pre>
      ) : (
        <p className="lens-roles-quiet lens-roles-pad">Reading the version…</p>
      )}
    </div>
  );
}

/**
 * One project skill file (`<name>/SKILL.md`), read and edited in place.
 * Every save is a version; "updated … by …" opens the version strip, and a
 * version shows what it changed from the one before it as a red/green diff.
 */
export function SkillFilePanel({
  projectId,
  name,
  defaultBody,
}: {
  projectId: string;
  name: string;
  defaultBody: string;
}) {
  const skill = useProjectSkillFile(projectId, name, defaultBody);
  const { load, file, body, latest, refresh, saving, saveError, setSaveError, historyOpen } = skill;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  useEffect(() => { setEditing(false); }, [projectId, name]);
  const openHistory = skill.toggleHistory;

  function startEdit() {
    setDraft(body);
    setSaveError(null);
    setEditing(true);
  }

  async function save() {
    if (await skill.save(draft)) setEditing(false);
  }

  return (
    <section className="lens-roles-file" aria-label={`${name}/SKILL.md`}>
      <div className="lens-roles-file-head">
        <FileText size={13} aria-hidden="true" />
        <span className="lens-roles-mono">{name}/SKILL.md</span>
        {latest ? (
          <button
            type="button"
            className="lens-roles-file-updated"
            aria-pressed={historyOpen}
            title="Every save is a version. See what changed."
            onClick={openHistory}
          >
            <History size={11} aria-hidden="true" />
            updated {relativeTime(latest.at)} by {latest.by}
          </button>
        ) : file ? (
          <span className="lens-roles-quiet">{file.exists ? "no versions yet" : "not saved yet: the starting text"}</span>
        ) : null}
        <span className="lens-roles-spacer" />
        <div className="lens-roles-seg" role="tablist" aria-label="Read or edit">
          <button type="button" role="tab" aria-selected={!editing} className="lens-roles-seg-opt" onClick={() => setEditing(false)}>
            Read
          </button>
          <button type="button" role="tab" aria-selected={editing} className="lens-roles-seg-opt" disabled={!file} onClick={startEdit}>
            Edit
          </button>
        </div>
      </div>

      {file?.path ? (
        <div className="lens-roles-file-path" data-testid={`skill-disk-path-${name}`}>
          <span>Single copy on disk:</span>
          <code className="lens-roles-mono">{file.path}</code>
        </div>
      ) : null}

      {historyOpen && file ? <SkillFileHistory skill={skill} /> : null}

      {load.state === "loading" ? (
        <p className="lens-roles-quiet lens-roles-pad">Reading {name}/SKILL.md…</p>
      ) : load.state === "error" ? (
        <div className="lens-roles-pad">
          <p className="lens-roles-error" role="alert">Could not read {name}/SKILL.md: {load.message}</p>
          <Button size="xs" variant="outline" onClick={refresh}>Try again</Button>
        </div>
      ) : editing ? (
        <>
          <Textarea
            aria-label={`Edit ${name}/SKILL.md`}
            className="lens-roles-editor"
            spellCheck={false}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          {saveError ? <p className="lens-roles-error lens-roles-pad" role="alert">{saveError}</p> : null}
          <div className="lens-roles-file-foot">
            <span>
              Tracked once on disk (editable here or by hand). Saving makes a new version — changes load on the agent&apos;s next boot (not pushed live).
            </span>
            <span className="lens-roles-spacer" />
            <Button size="sm" variant="quiet" onClick={() => setEditing(false)} disabled={saving}>Discard</Button>
            <Button size="sm" variant="primary" onClick={() => void save()} disabled={saving}>
              <WorkWord busy={saving} failed={saveError} words={["Save", "Saving…", "Saved"]} />
            </Button>
          </div>
        </>
      ) : (
        <>
          <pre className="lens-roles-read">{body}</pre>
          <div className="lens-roles-file-foot">
            <span>
              Tracked once on disk (editable here or by hand). Changes load on the agent&apos;s next boot (launch, resume, or restart).
            </span>
          </div>
        </>
      )}
    </section>
  );
}
