import { useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { Identicon, OperatorFace } from "@/ui/design/primitives";
import { isPersonAssignee, useOperatorProfile } from "@/ui/extensions/host";
import type { JiraSyncConflict } from "@/runtime/types/projects";
import { resolveJiraDoor, type JiraBoardDoor } from "./jiraBoard";
import "./jira.css";

const FIELD_LABELS: Record<string, string> = {
  title: "Title",
  description: "Description",
  priority: "Priority",
  assignee: "Owner",
};

function ConflictOwnerValue({
  label,
  ownerId,
}: {
  label: string;
  ownerId?: string;
}) {
  const { snapshot } = useOperatorProfile();
  const profile = snapshot.connected ? snapshot.profile : null;
  const fromJira = /\s*\(from Jira\)$/i.test(label);
  const cleanLabel = label.replace(/\s*\(from Jira\)$/i, "").trim() || "Nobody";
  const isYou = isPersonAssignee(ownerId) || cleanLabel.toLowerCase() === "you";
  const shownName = isYou && profile?.name ? profile.name : cleanLabel;
  const isNobody = !shownName || shownName.toLowerCase() === "nobody";

  return (
    <div className="lens-jira-conflict-owner">
      {isNobody ? (
        <span className="lens-task-owner-mark lens-task-owner-none" aria-hidden="true" />
      ) : isYou && profile ? (
        <OperatorFace
          avatar={profile.avatar}
          identityId={profile.id}
          name={profile.name}
          size={18}
          className="lens-jira-person-avatar"
        />
      ) : (
        <Identicon seed={shownName} className="lens-jira-person-avatar" />
      )}
      <span>{shownName}</span>
      {fromJira && <small className="lens-jira-from-tag">from Jira</small>}
    </div>
  );
}

/**
 * Shown on a ticket when both Lens and Jira edited the same field(s) since the
 * last sync. Neither side is overwritten until a person picks per field or for all.
 */
export function JiraConflictPanel({
  itemId,
  conflict,
  door: explicitDoor,
}: {
  itemId: string;
  conflict: JiraSyncConflict;
  door?: JiraBoardDoor;
}) {
  const runtime = useLensRuntimeOptional();
  const door = explicitDoor ?? (runtime?.actionItems as JiraBoardDoor | undefined) ?? resolveJiraDoor();
  const entries = Object.entries(conflict.fields);
  const [picks, setPicks] = useState<Record<string, "local" | "remote">>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!entries.length) return null;

  const canResolve = typeof door?.jiraResolveConflict === "function";

  async function applyChoices(choices: "local" | "remote" | Record<string, "local" | "remote">) {
    if (!canResolve || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await door!.jiraResolveConflict!({ itemId, choices });
      if (!res?.ok) {
        setError(res?.error || "Could not resolve the Jira sync conflict.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not resolve the Jira sync conflict.");
    } finally {
      setBusy(false);
    }
  }

  const allChosen = entries.every(([field]) => picks[field] === "local" || picks[field] === "remote");

  return (
    <section className="lens-jira-conflict" aria-label={`Jira sync conflict for ${conflict.issueKey}`}>
      <div className="lens-jira-conflict-head">
        <span className="lens-jira-dot" data-tone="warn" aria-hidden="true" />
        <strong>Both Lens and Jira ({conflict.issueKey}) changed this ticket</strong>
      </div>
      <p className="lens-jira-conflict-note">
        Nothing was overwritten. Pick which version to keep for each field.
      </p>
      <div className="lens-jira-conflict-list">
        {entries.map(([field, values]) => {
          const label = FIELD_LABELS[field] ?? field;
          const selected = picks[field];
          return (
            <div key={field} className="lens-jira-conflict-field" data-conflict-field={field}>
              <div className="lens-jira-conflict-field-head">
                <span>{label}</span>
                {canResolve && (
                  <span className="lens-jira-conflict-btns">
                    <button
                      type="button"
                      className="lens-jira-btn"
                      data-size="sm"
                      data-variant={selected === "local" ? "primary" : undefined}
                      disabled={busy}
                      onClick={() => {
                        if (entries.length === 1) {
                          void applyChoices({ [field]: "local" });
                        } else {
                          setPicks(prev => ({ ...prev, [field]: "local" }));
                        }
                      }}
                    >
                      Keep Lens
                    </button>
                    <button
                      type="button"
                      className="lens-jira-btn"
                      data-size="sm"
                      data-variant={selected === "remote" ? "primary" : undefined}
                      disabled={busy}
                      onClick={() => {
                        if (entries.length === 1) {
                          void applyChoices({ [field]: "remote" });
                        } else {
                          setPicks(prev => ({ ...prev, [field]: "remote" }));
                        }
                      }}
                    >
                      Use Jira
                    </button>
                  </span>
                )}
              </div>
              <div className="lens-jira-conflict-compare">
                <div>
                  <small>Lens</small>
                  {field === "assignee" ? (
                    <ConflictOwnerValue label={values.local} ownerId={values.localOwnerId} />
                  ) : (
                    <pre>{values.local || "—"}</pre>
                  )}
                </div>
                <div>
                  <small>Jira</small>
                  {field === "assignee" ? (
                    <ConflictOwnerValue label={values.remote} ownerId={values.remoteOwnerId} />
                  ) : (
                    <pre>{values.remote || "—"}</pre>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {canResolve && entries.length > 1 && (
        <div className="lens-jira-actions">
          <button
            type="button"
            className="lens-jira-btn"
            data-size="sm"
            disabled={busy}
            onClick={() => void applyChoices("local")}
          >
            Keep all Lens
          </button>
          <button
            type="button"
            className="lens-jira-btn"
            data-size="sm"
            disabled={busy}
            onClick={() => void applyChoices("remote")}
          >
            Use all Jira
          </button>
          {allChosen && (
            <button
              type="button"
              className="lens-jira-btn"
              data-size="sm"
              data-variant="primary"
              disabled={busy}
              onClick={() => void applyChoices(picks)}
            >
              Apply choices
            </button>
          )}
        </div>
      )}
      {error && (
        <p className="lens-jira-result" data-tone="warn" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
