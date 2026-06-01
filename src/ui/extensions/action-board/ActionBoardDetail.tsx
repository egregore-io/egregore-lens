import {
  ArrowLeft,
  CalendarDays,
  ChevronDown,
  GitBranch,
  Link2,
  Trash2,
} from "lucide-react";
import {
  Button,
  IconButton,
  Input,
  Select,
  Textarea,
} from "@/ui/design/primitives";
import type { ProjectMeta } from "@/ui/extensions/host";
import { hideActionBoardDetail } from "./actionBoardStore";
import {
  EXECUTION_LABEL,
  OWNER_LABEL,
  PRIORITY_LABEL,
  SOURCE_LABEL,
  STATUS_LABEL,
  normalizeStringArray,
  type ActionItem,
  type DraftAction,
} from "./actionBoardModel";
import { Field, Pill, SelectField, statusTone } from "./ActionBoardShared";

export function ActionDetail({
  dirty,
  draft,
  onChange,
  onDelete,
  onSave,
  projectNameById,
  projects,
  selected,
}: {
  dirty: boolean;
  draft: DraftAction;
  onChange: (patch: Partial<DraftAction>) => void;
  onDelete: () => void;
  onSave: () => void;
  projectNameById: Map<string, string>;
  projects: ProjectMeta[];
  selected: ActionItem | null;
}) {
  if (!selected) {
    return <div className="h-full bg-card/60" />;
  }

  return (
    <aside className="h-full min-h-0 bg-[var(--lens-surface-subtle)]">
      <div className="flex h-full min-h-0 flex-col">
        <div className="border-b border-border/70 px-3 py-2">
          <div className="flex h-9 items-center gap-2">
            <IconButton
              type="button"
              className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label="Close action detail"
              title="Close action detail"
              variant="ghost"
              size="icon"
              onClick={hideActionBoardDetail}
            >
              <ArrowLeft className="size-4" />
            </IconButton>
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
              Action Detail
            </h2>
            <Pill tone={statusTone(draft.status)}>
              {STATUS_LABEL[draft.status]}
            </Pill>
            {dirty ? <Pill tone="amber">Unsaved</Pill> : null}
            <Button size="sm" disabled={!dirty} onClick={onSave}>
              Save
            </Button>
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
          <section className="rounded-md border border-border/70 bg-[var(--lens-surface-panel-alt)] p-4">
            <Field label="Title">
              <Input
                className="bg-[var(--lens-surface-control)]"
                placeholder="New action"
                value={draft.title}
                onChange={(event) => onChange({ title: event.target.value })}
              />
            </Field>
            <Field label="Description">
              <Textarea
                className="min-h-24 w-full rounded-md border border-input bg-[var(--lens-surface-control)] px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                placeholder="Add detailed description..."
                value={draft.description}
                onChange={(event) =>
                  onChange({ description: event.target.value })
                }
              />
            </Field>
          </section>

          <section className="rounded-md border border-border/70 bg-[var(--lens-surface-panel-alt)] p-4">
            <SelectField
              label="Status"
              value={draft.status}
              onChange={(status) => onChange({ status })}
              options={STATUS_LABEL}
            />
            <SelectField
              label="Priority"
              value={draft.priority}
              onChange={(priority) => onChange({ priority })}
              options={PRIORITY_LABEL}
            />
            <Field label="Egregore project">
              <Select
                className="h-9 w-full rounded-md border border-input bg-[var(--lens-surface-control)] px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                value={draft.egregoreProjectId}
                onChange={(event) => {
                  const egregoreProjectId = event.target.value;
                  onChange({
                    egregoreProjectId,
                    project: egregoreProjectId
                      ? (projectNameById.get(egregoreProjectId) ??
                        draft.project)
                      : draft.project,
                  });
                }}
              >
                <option value="">No linked Egregore project</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Assignee">
              <Input
                className="bg-[var(--lens-surface-control)]"
                placeholder="Unassigned"
                value={draft.assignee}
                onChange={(event) => onChange({ assignee: event.target.value })}
              />
            </Field>
            <Field label="Due date">
              <div className="relative">
                <CalendarDays className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="bg-[var(--lens-surface-control)] pl-8"
                  type="date"
                  value={draft.dueDate}
                  onChange={(event) =>
                    onChange({ dueDate: event.target.value })
                  }
                />
              </div>
            </Field>
          </section>

          <section className="rounded-md border border-border/70 bg-[var(--lens-surface-panel-alt)] p-4">
            <div className="mb-3 flex items-center gap-2">
              <GitBranch className="size-4 text-muted-foreground" />
              <h3 className="text-sm font-semibold">Work context</h3>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Repo">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  placeholder="Repository"
                  value={draft.repo}
                  onChange={(event) => onChange({ repo: event.target.value })}
                />
              </Field>
              <Field label="Branch">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  placeholder="Branch"
                  value={draft.branch}
                  onChange={(event) => onChange({ branch: event.target.value })}
                />
              </Field>
            </div>
          </section>

          <details className="group rounded-md border border-border/70 bg-[var(--lens-surface-panel-alt)]">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium">
              View more details
              <ChevronDown className="ml-auto size-4 text-muted-foreground transition-transform group-open:rotate-180" />
            </summary>
            <div className="space-y-3 border-t border-border/70 p-4">
              <div className="grid grid-cols-2 gap-3">
                <SelectField
                  label="Owner"
                  value={draft.owner}
                  onChange={(owner) => onChange({ owner })}
                  options={OWNER_LABEL}
                />
                <SelectField
                  label="Execution"
                  value={draft.executionMode}
                  onChange={(executionMode) => onChange({ executionMode })}
                  options={EXECUTION_LABEL}
                />
              </div>
              <SelectField
                label="Source"
                value={draft.source}
                onChange={(source) => onChange({ source })}
                options={SOURCE_LABEL}
              />
              <Field label="Project tag">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  value={draft.project}
                  onChange={(event) =>
                    onChange({ project: event.target.value })
                  }
                />
              </Field>
              <Field label="Labels">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  placeholder="agent, review, release"
                  value={draft.labels.join(", ")}
                  onChange={(event) =>
                    onChange({
                      labels: normalizeStringArray(event.target.value),
                    })
                  }
                />
              </Field>
              {draft.source === "linear" ? (
                <div className="rounded-md border border-border/70 bg-[var(--lens-bg-tertiary)] p-3">
                  <div className="mb-3 flex items-center gap-2 text-sm font-medium">
                    <Link2 className="size-4" />
                    Linear link
                  </div>
                  <Field label="Linear key">
                    <Input
                      className="bg-[var(--lens-surface-control)]"
                      placeholder="ENG-123"
                      value={draft.linearKey}
                      onChange={(event) =>
                        onChange({ linearKey: event.target.value })
                      }
                    />
                  </Field>
                  <Field label="Linear URL">
                    <Input
                      className="bg-[var(--lens-surface-control)]"
                      placeholder="https://linear.app/..."
                      value={draft.linearUrl}
                      onChange={(event) =>
                        onChange({ linearUrl: event.target.value })
                      }
                    />
                  </Field>
                </div>
              ) : null}
              <div className="grid grid-cols-2 gap-3">
                <Field label="Scheduled start">
                  <Input
                    className="bg-[var(--lens-surface-control)]"
                    type="datetime-local"
                    value={draft.scheduledStart}
                    onChange={(event) =>
                      onChange({ scheduledStart: event.target.value })
                    }
                  />
                </Field>
                <Field label="Scheduled end">
                  <Input
                    className="bg-[var(--lens-surface-control)]"
                    type="datetime-local"
                    value={draft.scheduledEnd}
                    onChange={(event) =>
                      onChange({ scheduledEnd: event.target.value })
                    }
                  />
                </Field>
              </div>
              <Field label="Estimate minutes">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  inputMode="numeric"
                  value={draft.estimateMinutes ?? ""}
                  onChange={(event) =>
                    onChange({
                      estimateMinutes: event.target.value
                        ? Number(event.target.value)
                        : null,
                    })
                  }
                />
              </Field>
              <Field label="Repo URL">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  value={draft.repoUrl}
                  onChange={(event) =>
                    onChange({ repoUrl: event.target.value })
                  }
                />
              </Field>
              <Field label="Linked file">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  value={draft.linkedFile}
                  onChange={(event) =>
                    onChange({ linkedFile: event.target.value })
                  }
                />
              </Field>
              <Field label="Linked sessions">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  placeholder="session-id, another-session-id"
                  value={draft.linkedSessionIds.join(", ")}
                  onChange={(event) =>
                    onChange({
                      linkedSessionIds: normalizeStringArray(
                        event.target.value,
                      ),
                    })
                  }
                />
              </Field>
              <Field label="Pull request URL">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  value={draft.linkedPullRequest}
                  onChange={(event) =>
                    onChange({ linkedPullRequest: event.target.value })
                  }
                />
              </Field>
              <Field label="Issue URL">
                <Input
                  className="bg-[var(--lens-surface-control)]"
                  value={draft.linkedIssue}
                  onChange={(event) =>
                    onChange({ linkedIssue: event.target.value })
                  }
                />
              </Field>
              <div className="rounded-md border border-border/70 bg-[var(--lens-bg-tertiary)] p-3">
                <div className="mb-3 text-sm font-medium">Background run</div>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Run id">
                    <Input
                      className="bg-[var(--lens-surface-control)]"
                      value={draft.runId}
                      onChange={(event) =>
                        onChange({ runId: event.target.value })
                      }
                    />
                  </Field>
                  <Field label="Session id">
                    <Input
                      className="bg-[var(--lens-surface-control)]"
                      value={draft.sessionId}
                      onChange={(event) =>
                        onChange({ sessionId: event.target.value })
                      }
                    />
                  </Field>
                </div>
                <Field label="Last agent status">
                  <Input
                    className="bg-[var(--lens-surface-control)]"
                    value={draft.lastAgentStatus}
                    onChange={(event) =>
                      onChange({ lastAgentStatus: event.target.value })
                    }
                  />
                </Field>
                <Field label="Last agent error">
                  <Input
                    className="bg-[var(--lens-surface-control)]"
                    value={draft.lastAgentError}
                    onChange={(event) =>
                      onChange({ lastAgentError: event.target.value })
                    }
                  />
                </Field>
              </div>
            </div>
          </details>
        </div>
        <div className="flex items-center gap-2 border-t border-border/70 p-3">
          <Button
            className="mr-auto"
            variant="ghost"
            size="sm"
            onClick={onDelete}
          >
            <Trash2 className="size-4" />
            Delete
          </Button>
        </div>
      </div>
    </aside>
  );
}
