import { useCallback, useEffect, useState } from "react";
import { FileText, RefreshCw } from "lucide-react";
import { Button, Textarea } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  readTeamRulesFile,
  saveTeamRulesFile,
  type TeamRulesFile,
} from "@/ui/extensions/host";
import { relativeTime } from "./rolesFormat";

type Load =
  | { state: "loading" }
  | { state: "ready"; file: TeamRulesFile }
  | { state: "error"; message: string };

const STARTING_TEAM_RULES = `# Team Rules

Standing instructions shared across every project and role.
Edit here in Lens or directly on disk — there is only one copy.
Changes load on each agent's next boot (launch, resume, or restart).

## When blocked on the operator

When you need the operator to act or answer (a decision, an install, a sign-in, or a question only they can answer), call \`action_board__request_attention\` (or \`lens-cmd attention request\`) with the right \`type\` (\`decision\`, \`conversation\`, or \`action\`), a short \`reason\`, and a \`link\` (or \`command\` / \`signInUrl\`) instead of only writing it in chat. Call \`action_board__resolve_attention\` (or \`lens-cmd attention resolve\`) once unblocked.
`;

function errorText(error: unknown): string {
  return humanErrorMessage(error, "Something went wrong. Please try again.");
}

/**
 * Single-copy global team rules `.md` file (`LENS_DATA_HOME/team-rules.md`, D-115).
 * Both the Lens editor and hand edits modify the same file on disk with no sync layer.
 * Changes are never pushed live — they load on the agent's next boot.
 */
export function TeamRulesPanel() {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    let live = true;
    setLoad({ state: "loading" });
    new Promise<TeamRulesFile>((resolve) => resolve(readTeamRulesFile())).then(
      (file) => { if (live) setLoad({ state: "ready", file }); },
      (error) => { if (live) setLoad({ state: "error", message: errorText(error) }); },
    );
    return () => { live = false; };
  }, []);

  useEffect(() => refresh(), [refresh]);

  const file = load.state === "ready" ? load.file : null;
  const body = file?.exists ? file.body : STARTING_TEAM_RULES;

  function startEdit() {
    setDraft(body);
    setSaveError(null);
    setEditing(true);
  }

  async function save() {
    if (!file) return;
    setSaving(true);
    setSaveError(null);
    try {
      const next = await saveTeamRulesFile(draft, file.sha256);
      setLoad({ state: "ready", file: next });
      setEditing(false);
    } catch (error) {
      setSaveError(errorText(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="lens-roles-file" aria-label="team-rules.md">
      <div className="lens-roles-file-head">
        <FileText size={13} aria-hidden="true" />
        <span className="lens-roles-mono">team-rules.md</span>
        {file ? (
          <span className="lens-roles-quiet" title={file.path}>
            {file.exists && file.mtime_ms
              ? `on disk · updated ${relativeTime(file.mtime_ms)}`
              : "not saved yet: the starting text"}
          </span>
        ) : null}
        <span className="lens-roles-spacer" />
        <Button
          size="icon-xs"
          variant="quiet"
          aria-label="Reload team-rules.md from disk"
          title="Reload from disk"
          onClick={() => {
            setEditing(false);
            setSaveError(null);
            refresh();
          }}
        >
          <RefreshCw size={12} aria-hidden="true" />
        </Button>
        <div className="lens-roles-seg" role="tablist" aria-label="Read or edit team rules">
          <button
            type="button"
            role="tab"
            aria-selected={!editing}
            className="lens-roles-seg-opt"
            onClick={() => setEditing(false)}
          >
            Read
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={editing}
            className="lens-roles-seg-opt"
            disabled={!file}
            onClick={startEdit}
          >
            Edit
          </button>
        </div>
      </div>

      {file?.path ? (
        <div className="lens-roles-file-path" data-testid="team-rules-disk-path">
          <span>Single copy on disk:</span>
          <code className="lens-roles-mono">{file.path}</code>
        </div>
      ) : null}

      {load.state === "loading" ? (
        <p className="lens-roles-quiet lens-roles-pad">Reading team-rules.md…</p>
      ) : load.state === "error" ? (
        <div className="lens-roles-pad">
          <p className="lens-roles-error" role="alert">Could not read team-rules.md: {load.message}</p>
          <Button size="xs" variant="outline" onClick={refresh}>Try again</Button>
        </div>
      ) : editing ? (
        <>
          <Textarea
            aria-label="Edit team-rules.md"
            className="lens-roles-editor"
            spellCheck={false}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          {saveError ? <p className="lens-roles-error lens-roles-pad" role="alert">{saveError}</p> : null}
          <div className="lens-roles-file-foot">
            <span>
              Tracked once on disk (editable here or by hand). Changes are not pushed live — they load on the agent&apos;s next boot.
            </span>
            <span className="lens-roles-spacer" />
            <Button size="sm" variant="quiet" onClick={() => setEditing(false)} disabled={saving}>Discard</Button>
            <Button size="sm" variant="primary" onClick={() => void save()} disabled={saving}>
              {saving ? "Saving…" : "Save"}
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
