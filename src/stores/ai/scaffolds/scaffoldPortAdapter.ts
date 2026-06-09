import { useEffect, useMemo } from "react";
import type { ScaffoldInvocation, ScaffoldPort } from "@/ports";
import { useSessionStore } from "@/stores/session/sessions";
import {
  resolveSurfaceBinding,
  type SurfaceBindingDescriptor,
} from "@/ui/workbench/protocol";
import { useScaffoldStateStore } from "./scaffoldStateStore";
import type { ScaffoldPanelData } from "@/lib/types";

export function useScaffoldPort(
  bindingDescriptor?: SurfaceBindingDescriptor | null,
): ScaffoldPort {
  const session = useSessionStore();
  const scaffoldState = useScaffoldStateStore();
  const { invoke, loadAll, records } = scaffoldState;
  const activeSessionId = session.sessionId;
  const binding = useMemo(
    () => resolveSurfaceBinding(bindingDescriptor ?? undefined, activeSessionId),
    [activeSessionId, bindingDescriptor],
  );
  const sessionId = binding?.sessionId ?? activeSessionId;
  const scaffolds = useMemo<ScaffoldPanelData[]>(
    () =>
      Object.values(records)
        .filter((record) => record.sessionId === sessionId)
        .filter((record) =>
          binding?.scaffoldKey ? record.scaffoldKey === binding.scaffoldKey : true,
        )
        .map((record) => ({
          id: record.scaffoldKey,
          type: record.scaffoldKey,
          coord: `${record.appspace ?? "egregore"}:${record.sessionId}:${record.scaffoldKey}`,
          summary: record.status,
          state:
            record.state && typeof record.state === "object"
              ? (record.state as Record<string, unknown>)
              : {},
        })),
    [binding?.scaffoldKey, records, sessionId],
  );

  useEffect(() => {
    if (!sessionId) return;
    void loadAll(sessionId);
  }, [loadAll, sessionId]);

  return useMemo<ScaffoldPort>(
    () => ({
      getScaffold(name: string) {
        return scaffolds.find((scaffold) => scaffold.type === name) ?? null;
      },
      invoke(input: ScaffoldInvocation) {
        if (!sessionId) {
          return Promise.reject(
            new Error(`Cannot invoke ${input.scaffoldType}: no session is bound.`),
          );
        }
        const scaffoldKey = binding?.scaffoldKey ?? input.scaffoldType;
        return invoke(
          sessionId,
          scaffoldKey,
          input.operation,
          input.params,
        );
      },
      scaffolds,
    }),
    [binding?.scaffoldKey, invoke, scaffolds, sessionId],
  );
}
