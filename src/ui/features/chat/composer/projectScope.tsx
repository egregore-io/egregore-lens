import { useCallback, useEffect, useState } from "react";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/ui/design/primitives";
import { useLensRuntimeOptional } from "@/runtime";
import { surfaceUserActionError } from "@/stores/userActions";
import type {
  ChatProjectChoice,
  ChatProjectScopeAction,
} from "@/ui/workbench/contracts";

// T-969: the project picker of THIS pane's session. The pane's session
// contract owns the project (`composer.projectScope`): it says what the
// session's project is and records a choice for that session only. The
// picker itself only lists Lens projects. Two doors open the same picker:
// the scope row under the composer and, in a narrow host, the More menu.

export type ProjectChoices = {
  choices: ChatProjectChoice[];
  loading: boolean;
  load(): Promise<void>;
};

/** Lens projects to offer, read when the picker opens. A current project
 *  known only by id reads them up front, so the picker shows its name. */
export function useProjectChoices(scope?: ChatProjectScopeAction): ProjectChoices {
  const runtime = useLensRuntimeOptional();
  const [choices, setChoices] = useState<ChatProjectChoice[]>([]);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    if (!runtime) {
      setChoices([]);
      return;
    }
    setLoading(true);
    try {
      const result = await runtime.projects.list();
      setChoices(result.projects.map((project) => ({ id: project.id, name: project.name })));
    } catch (err) {
      surfaceUserActionError(err, {
        area: "composer",
        action: "projects.list",
        message: "Could not load projects.",
      });
      setChoices([]);
    } finally {
      setLoading(false);
    }
  }, [runtime]);
  const nameCurrent = Boolean(scope?.current?.id && !scope.current.name);
  useEffect(() => {
    if (nameCurrent) void load();
  }, [load, nameCurrent]);
  return { choices, loading, load };
}

function isCurrent(scope: ChatProjectScopeAction, choice: ChatProjectChoice): boolean {
  const current = scope.current;
  if (!current || scope.unconfirmed) return false;
  return current.id ? current.id === choice.id : current.name === choice.name;
}

/** The picker's visible name: the session's project, or "No project". */
export function projectScopeLabel(
  scope: ChatProjectScopeAction,
  choices: readonly ChatProjectChoice[],
): string {
  const current = scope.current;
  if (!current) return scope.unconfirmed ? "Project unconfirmed" : "No project";
  const name =
    current.name?.trim() ||
    choices.find((choice) => choice.id === current.id)?.name ||
    "Project";
  return scope.unconfirmed ? `${name} (unconfirmed)` : name;
}

export function projectScopeTitle(scope: ChatProjectScopeAction, label: string): string {
  if (scope.disabledReason) return `Project: ${label}. ${scope.disabledReason}`;
  if (scope.unconfirmed) {
    return "This session's project is not confirmed yet. Choosing one sets it.";
  }
  return scope.current
    ? `Project: ${label}. Click to change.`
    : "No project. Click to assign one.";
}

async function selectProject(
  scope: ChatProjectScopeAction,
  choice: ChatProjectChoice | null,
): Promise<void> {
  try {
    await scope.select(choice);
  } catch (err) {
    // An owner whose write landed but whose read-back failed says so; that
    // is not a failed assignment.
    const unconfirmed = err instanceof Error && err.name === "ProjectConfirmationUnreadError";
    surfaceUserActionError(err, {
      area: "composer",
      action: "project.scope",
      details: { projectId: choice?.id ?? null },
      message: unconfirmed ? err.message : "Could not update project scope.",
    });
  }
}

/** The picker's rows: the same list behind both doors. */
export function ProjectScopeMenuRows({
  scope,
  choices,
}: {
  scope: ChatProjectScopeAction;
  choices: ProjectChoices;
}) {
  return (
    <>
      <DropdownMenuLabel>Project scope</DropdownMenuLabel>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onSelect={() => void selectProject(scope, null)}
        data-active={scope.current === null && !scope.unconfirmed ? "true" : "false"}
      >
        <span className="lens-composer-scope-no-project">No project</span>
      </DropdownMenuItem>
      {choices.loading && <DropdownMenuItem disabled>Loading projects…</DropdownMenuItem>}
      {!choices.loading && choices.choices.length === 0 && (
        <DropdownMenuItem disabled>No projects yet</DropdownMenuItem>
      )}
      {!choices.loading &&
        choices.choices.map((choice) => (
          <DropdownMenuItem
            key={choice.id}
            onSelect={() => void selectProject(scope, choice)}
            data-active={isCurrent(scope, choice) ? "true" : "false"}
          >
            {choice.name}
          </DropdownMenuItem>
        ))}
    </>
  );
}
