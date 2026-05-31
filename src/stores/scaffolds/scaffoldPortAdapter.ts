import { useMemo } from "react";
import type { ScaffoldInvocation, ScaffoldPort } from "@/ports/ScaffoldPort";
import { useWorkspaceChatPort } from "@/stores/sessions";

export function useScaffoldPort(): ScaffoldPort {
  const chat = useWorkspaceChatPort();
  const scaffolds = chat.scaffolds;

  return useMemo<ScaffoldPort>(
    () => ({
      getScaffold(name: string) {
        return scaffolds.find((scaffold) => scaffold.type === name) ?? null;
      },
      invoke(input: ScaffoldInvocation) {
        return chat.invokeScaffold(input);
      },
      scaffolds,
    }),
    [chat, scaffolds],
  );
}
