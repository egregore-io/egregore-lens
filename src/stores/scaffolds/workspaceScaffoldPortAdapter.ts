import { useMemo } from "react";
import type { ScaffoldInvocation, ScaffoldPort } from "@/ports/ScaffoldPort";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

export function useWorkspaceScaffoldPort(): ScaffoldPort {
  const workspace = useWorkspace();
  const scaffolds = workspace.snapshot?.scaffolds ?? [];

  return useMemo<ScaffoldPort>(
    () => ({
      getScaffold(name: string) {
        return scaffolds.find((scaffold) => scaffold.type === name) ?? null;
      },
      invoke(input: ScaffoldInvocation) {
        return workspace.actions.invokeScaffold(
          input.scaffoldType,
          input.operation,
          input.params,
        );
      },
      scaffolds,
    }),
    [scaffolds, workspace.actions],
  );
}
