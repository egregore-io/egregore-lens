import { useMemo } from "react";
import type { ScaffoldInvocation, ScaffoldPort } from "@/ports";
import { useSessionStore } from "@/stores/session/sessions";

export function useScaffoldPort(): ScaffoldPort {
  const session = useSessionStore();
  const scaffolds = session.snapshot?.scaffolds ?? [];

  return useMemo<ScaffoldPort>(
    () => ({
      getScaffold(name: string) {
        return scaffolds.find((scaffold) => scaffold.type === name) ?? null;
      },
      invoke(input: ScaffoldInvocation) {
        return session.actions.invokeScaffold(
          input.scaffoldType,
          input.operation,
          input.params,
        );
      },
      scaffolds,
    }),
    [scaffolds, session.actions.invokeScaffold],
  );
}
