import { WorkWord } from "@/ui/design/motion/WorkWord";
import { useCallback, useEffect, useRef, useState } from "react";
import { FileText, RefreshCw, RotateCcw } from "lucide-react";
import { Button, Textarea } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  readTeamBriefFile,
  readTeamRulesFile,
  saveTeamBriefFile,
  saveTeamRulesFile,
  type TeamRulesFile,
} from "@/ui/extensions/host";
import { relativeTime } from "./rolesFormat";

type DocKind = "rules" | "brief";

type Load =
  | { state: "loading" }
  | { state: "ready"; file: TeamRulesFile }
  | { state: "error"; message: string };

type DocState = {
  load: Load;
  editing: boolean;
  draft: string;
  dirty: boolean;
  saving: boolean;
  saveError: string | null;
};

const EMPTY_DOC_STATE: DocState = {
  load: { state: "loading" },
  editing: false,
  draft: "",
  dirty: false,
  saving: false,
  saveError: null,
};

const STARTING_TEAM_RULES = `# Team Rules

Read \`team-brief.md\` in full at your first start, and again after your conversation is summarized. It holds the working rules for this team.

## When blocked on the operator

When you need the operator to act or answer (a decision, an install, a sign-in, or a question only they can answer), call \`action_board__request_attention\` (or \`lens-cmd attention request\`) with the right \`type\` (\`decision\`, \`conversation\`, or \`action\`), a short \`reason\`, and a \`link\` (or \`command\` / \`signInUrl\`) instead of only writing it in chat. Call \`action_board__resolve_attention\` (or \`lens-cmd attention resolve\`) once unblocked.
`;

const STARTING_TEAM_BRIEF = `# Team Brief

How agents work together here. Read it at your first start, and again after your conversation was summarized. The person can change this file at any time; what they write counts.
`;

const DOC_META: Readonly<
  Record<
    DocKind,
    {
      filename: string;
      label: string;
      pathTestId: string;
      fallbackDefault: string;
      readFootnote: string;
      editFootnote: string;
      read: () => Promise<TeamRulesFile>;
      save: (body: string, baseSha?: string | null) => Promise<TeamRulesFile>;
    }
  >
> = {
  rules: {
    filename: "team-rules.md",
    label: "Team rules",
    pathTestId: "team-rules-disk-path",
    fallbackDefault: STARTING_TEAM_RULES,
    readFootnote:
      "Tracked once on disk (editable here or by hand). Changes load on the agent's next boot (launch, resume, or restart).",
    editFootnote:
      "Tracked once on disk (editable here or by hand). Changes are not pushed live — they load on the agent's next boot.",
    read: () => readTeamRulesFile(),
    save: (body, baseSha) => saveTeamRulesFile(body, baseSha),
  },
  brief: {
    filename: "team-brief.md",
    label: "Team brief",
    pathTestId: "team-brief-disk-path",
    fallbackDefault: STARTING_TEAM_BRIEF,
    readFootnote:
      "Tracked once on disk (editable here or by hand). Agents read it at their first start and after summarization.",
    editFootnote:
      "Tracked once on disk (editable here or by hand). Save to update what agents read on disk.",
    read: () => readTeamBriefFile(),
    save: (body, baseSha) => saveTeamBriefFile(body, baseSha),
  },
};

function errorText(error: unknown): string {
  return humanErrorMessage(error, "Something went wrong. Please try again.");
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

/**
 * Single-copy global team rules and team brief `.md` files
 * (`LENS_DATA_HOME/team-rules.md` and `LENS_DATA_HOME/team-brief.md`).
 * Both the Lens editor and hand edits modify the same files on disk with no sync layer.
 */
export function TeamRulesPanel() {
  const [active, setActive] = useState<DocKind>("rules");
  const [docs, setDocs] = useState<Record<DocKind, DocState>>({
    rules: { ...EMPTY_DOC_STATE },
    brief: { ...EMPTY_DOC_STATE },
  });

  const mountedRef = useRef(true);
  const loadSeqRef = useRef<Record<DocKind, number>>({ rules: 0, brief: 0 });
  const editSeqRef = useRef<Record<DocKind, number>>({ rules: 0, brief: 0 });
  const loadedOnceRef = useRef<Record<DocKind, boolean>>({ rules: false, brief: false });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshDoc = useCallback((kind: DocKind, options?: { resetDraft?: boolean }) => {
    const seq = ++loadSeqRef.current[kind];
    loadedOnceRef.current[kind] = true;
    if (options?.resetDraft) {
      editSeqRef.current[kind] += 1;
    }
    setDocs((prev) => ({
      ...prev,
      [kind]: {
        ...prev[kind],
        load: { state: "loading" },
        ...(options?.resetDraft
          ? { editing: false, draft: "", dirty: false, saveError: null }
          : { saveError: null }),
      },
    }));
    new Promise<TeamRulesFile>((resolve) => resolve(DOC_META[kind].read())).then(
      (file) => {
        if (!mountedRef.current || loadSeqRef.current[kind] !== seq) return;
        setDocs((prev) => ({
          ...prev,
          [kind]: {
            ...prev[kind],
            load: { state: "ready", file },
          },
        }));
      },
      (error) => {
        if (!mountedRef.current || loadSeqRef.current[kind] !== seq) return;
        setDocs((prev) => ({
          ...prev,
          [kind]: {
            ...prev[kind],
            load: { state: "error", message: errorText(error) },
          },
        }));
      },
    );
  }, []);

  useEffect(() => {
    if (!loadedOnceRef.current[active]) {
      refreshDoc(active);
    }
  }, [active, refreshDoc]);

  const meta = DOC_META[active];
  const doc = docs[active];
  const file = doc.load.state === "ready" ? doc.load.file : null;
  const defaultBody = file?.default_body || meta.fallbackDefault;
  const body = file?.exists ? file.body : defaultBody;
  const differsFromDefault =
    Boolean(defaultBody) &&
    normalizeNewlines(doc.editing ? doc.draft : body) !== normalizeNewlines(defaultBody);

  function selectDoc(next: DocKind) {
    if (next === active) return;
    setActive(next);
  }

  function startEdit() {
    const kind = active;
    setDocs((prev) => {
      const current = prev[kind];
      return {
        ...prev,
        [kind]: {
          ...current,
          draft: current.dirty ? current.draft : body,
          saveError: null,
          editing: true,
        },
      };
    });
  }

  function restoreDefault() {
    const kind = active;
    editSeqRef.current[kind] += 1;
    setDocs((prev) => ({
      ...prev,
      [kind]: {
        ...prev[kind],
        draft: defaultBody,
        dirty: true,
        saveError: null,
        editing: true,
      },
    }));
  }

  function discardEdit() {
    const kind = active;
    editSeqRef.current[kind] += 1;
    setDocs((prev) => ({
      ...prev,
      [kind]: {
        ...prev[kind],
        editing: false,
        draft: "",
        dirty: false,
        saveError: null,
      },
    }));
  }

  async function save() {
    const kind = active;
    const current = docs[kind];
    if (current.load.state !== "ready" || current.saving) return;
    const capturedFile = current.load.file;
    const capturedDraft = current.draft;
    const capturedEditSeq = editSeqRef.current[kind];
    setDocs((prev) => ({
      ...prev,
      [kind]: { ...prev[kind], saving: true, saveError: null },
    }));
    try {
      const next = await DOC_META[kind].save(capturedDraft, capturedFile.sha256);
      if (!mountedRef.current) return;
      loadSeqRef.current[kind] += 1;
      const stillCurrentEdit = editSeqRef.current[kind] === capturedEditSeq;
      setDocs((prev) => ({
        ...prev,
        [kind]: {
          ...prev[kind],
          load: { state: "ready", file: next },
          saving: false,
          saveError: null,
          ...(stillCurrentEdit ? { editing: false, dirty: false } : {}),
        },
      }));
    } catch (error) {
      if (!mountedRef.current) return;
      setDocs((prev) => ({
        ...prev,
        [kind]: {
          ...prev[kind],
          saving: false,
          saveError: errorText(error),
        },
      }));
    }
  }

  return (
    <section className="lens-roles-file" aria-label={meta.filename}>
      <div className="lens-roles-file-head">
        <FileText size={13} aria-hidden="true" />
        <div className="lens-roles-seg" role="group" aria-label="Global team documents">
          {(["rules", "brief"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              aria-pressed={active === kind}
              className="lens-roles-seg-opt lens-roles-mono"
              onClick={() => selectDoc(kind)}
            >
              {DOC_META[kind].filename}
            </button>
          ))}
        </div>
        {file ? (
          <span className="lens-roles-quiet" title={file.path}>
            {file.exists && file.mtime_ms
              ? `on disk · updated ${relativeTime(file.mtime_ms)}`
              : "not saved yet: the starting text"}
          </span>
        ) : null}
        <span className="lens-roles-spacer" />
        {file && differsFromDefault ? (
          <Button
            size="xs"
            variant="quiet"
            onClick={restoreDefault}
            disabled={doc.saving}
            title={`Load the bundled Lens default for ${meta.filename}`}
          >
            <RotateCcw size={12} aria-hidden="true" />
            Restore default
          </Button>
        ) : null}
        <Button
          size="icon-xs"
          variant="quiet"
          aria-label={`Reload ${meta.filename} from disk`}
          title="Reload from disk"
          disabled={doc.saving}
          onClick={() => refreshDoc(active, { resetDraft: true })}
        >
          <RefreshCw size={12} aria-hidden="true" />
        </Button>
        <div className="lens-roles-seg" role="tablist" aria-label={`Read or edit ${meta.label.toLowerCase()}`}>
          <button
            type="button"
            role="tab"
            aria-selected={!doc.editing}
            className="lens-roles-seg-opt"
            onClick={() =>
              setDocs((prev) => ({
                ...prev,
                [active]: { ...prev[active], editing: false },
              }))
            }
          >
            Read
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={doc.editing}
            className="lens-roles-seg-opt"
            disabled={!file}
            onClick={startEdit}
          >
            Edit
          </button>
        </div>
      </div>

      {file?.path ? (
        <div className="lens-roles-file-path" data-testid={meta.pathTestId}>
          <span>Single copy on disk:</span>
          <code className="lens-roles-mono">{file.path}</code>
        </div>
      ) : null}

      {doc.load.state === "loading" ? (
        <p className="lens-roles-quiet lens-roles-pad">Reading {meta.filename}…</p>
      ) : doc.load.state === "error" ? (
        <div className="lens-roles-pad">
          <p className="lens-roles-error" role="alert">Could not read {meta.filename}: {doc.load.message}</p>
          <Button size="xs" variant="outline" onClick={() => refreshDoc(active)}>Try again</Button>
        </div>
      ) : doc.editing ? (
        <>
          <Textarea
            aria-label={`Edit ${meta.filename}`}
            className="lens-roles-editor"
            spellCheck={false}
            value={doc.draft}
            onChange={(event) => {
              const kind = active;
              const nextValue = event.target.value;
              editSeqRef.current[kind] += 1;
              setDocs((prev) => ({
                ...prev,
                [kind]: { ...prev[kind], draft: nextValue, dirty: true },
              }));
            }}
          />
          {doc.saveError ? <p className="lens-roles-error lens-roles-pad" role="alert">{doc.saveError}</p> : null}
          <div className="lens-roles-file-foot">
            <span>{meta.editFootnote}</span>
            <span className="lens-roles-spacer" />
            <Button size="sm" variant="quiet" onClick={discardEdit} disabled={doc.saving}>Discard</Button>
            <Button size="sm" variant="primary" onClick={() => void save()} disabled={doc.saving}>
              <WorkWord busy={doc.saving} failed={doc.saveError} words={["Save", "Saving…", "Saved"]} />
            </Button>
          </div>
        </>
      ) : (
        <>
          <pre className="lens-roles-read">{body}</pre>
          <div className="lens-roles-file-foot">
            <span>{meta.readFootnote}</span>
          </div>
        </>
      )}
    </section>
  );
}
