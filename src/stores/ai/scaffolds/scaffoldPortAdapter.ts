import { useEffect, useMemo } from "react";
import type {
  ScaffoldAssociation,
  ScaffoldInvocation,
  ScaffoldPort,
  ScaffoldPortBinding,
} from "@/ports";
import { useSessionStore } from "@/stores/session/sessions";
import type { SurfaceContract } from "@/ui/workbench/contracts";
import {
  resolveScaffoldAssociations,
  scaffoldAssociationsFromSurfaceAssociations,
  surfaceAssociationsForBinding,
  type ResolvedScaffoldAssociation,
} from "@/ui/workbench/contracts/scaffoldAssociations";
import {
  type SurfaceBindingDescriptor,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import {
  useScaffoldStateStore,
  type ScaffoldStateRecord,
} from "./scaffoldStateStore";
import type { ScaffoldPanelData } from "@/lib/types";

export type ScaffoldPortInput =
  | SurfaceBindingDescriptor
  | (ScaffoldPortBinding & {
      surfaceBinding?: SurfaceBindingDescriptor | null;
    })
  | null
  | undefined;

export function useScaffoldPort(input?: ScaffoldPortInput): ScaffoldPort {
  const session = useSessionStore();
  const scaffoldState = useScaffoldStateStore();
  const { invoke, loadAll, records } = scaffoldState;
  const activeSessionId = session.sessionId;
  const binding = useMemo(() => normalizeScaffoldPortInput(input), [input]);
  const associations = useMemo<ScaffoldAssociation[]>(
    () =>
      binding.associations.length > 0
        ? [...binding.associations]
        : scaffoldAssociationsFromSurfaceAssociations(
            surfaceAssociationsForBinding(
              binding.surfaceBinding,
              activeSessionId,
            ),
          ),
    [activeSessionId, binding.associations, binding.surfaceBinding],
  );
  const resolvedAssociations = useMemo(
    () => resolveScaffoldAssociations(associations, activeSessionId),
    [activeSessionId, associations],
  );
  const sessionIds = useMemo(
    () =>
      resolvedAssociations.length > 0
        ? [...new Set(resolvedAssociations.map((association) => association.sessionId))]
        : activeSessionId
          ? [activeSessionId]
          : [],
    [activeSessionId, resolvedAssociations],
  );
  const scaffolds = useMemo<ScaffoldPanelData[]>(
    () =>
      scaffoldPanelDataForRecords(records, {
        resolvedAssociations,
        sessionIds,
      }),
    [records, resolvedAssociations, sessionIds],
  );

  useEffect(() => {
    for (const sessionId of sessionIds) {
      void loadAll(sessionId);
    }
  }, [loadAll, sessionIds]);

  return useMemo<ScaffoldPort>(
    () => ({
      getScaffold(name: string) {
        return scaffolds.find((scaffold) => scaffold.type === name) ?? null;
      },
      invoke(input: ScaffoldInvocation) {
        const target = resolveScaffoldInvocationTarget({
          fallbackSessionId: activeSessionId ?? sessionIds[0] ?? null,
          invocation: input,
          preferredScaffoldKey: binding.preferredScaffoldKey,
          resolvedAssociations,
        });
        if (!target) {
          return Promise.reject(
            new Error(`Cannot invoke ${input.scaffoldType}: no session is bound.`),
          );
        }
        return invoke(
          target.sessionId,
          target.scaffoldKey,
          input.operation,
          input.params,
        );
      },
      scaffolds,
    }),
    [
      activeSessionId,
      binding.preferredScaffoldKey,
      invoke,
      resolvedAssociations,
      scaffolds,
      sessionIds,
    ],
  );
}

export function useScaffoldPortForSurface(
  contract?: SurfaceContract | null,
  pane?: Pick<WorkbenchPane, "associations" | "surfaceBinding"> | null,
  preferredScaffoldKey?: string,
): ScaffoldPort {
  const contractAssociations =
    contract?.capabilities.scaffold.available === true
      ? contract.capabilities.scaffold.associations
      : undefined;
  const paneAssociations = useMemo(
    () => scaffoldAssociationsFromSurfaceAssociations(pane?.associations),
    [pane?.associations],
  );
  return useScaffoldPort({
    associations:
      contractAssociations ??
      (paneAssociations.length > 0 ? paneAssociations : null),
    preferredScaffoldKey,
    surfaceBinding: pane?.surfaceBinding,
  });
}

function normalizeScaffoldPortInput(input: ScaffoldPortInput): {
  associations: readonly ScaffoldAssociation[];
  preferredScaffoldKey?: string;
  surfaceBinding?: SurfaceBindingDescriptor | null;
} {
  if (!input) {
    return { associations: [] };
  }
  if ("mode" in input) {
    return {
      associations: [],
      surfaceBinding: input,
    };
  }
  return {
    associations: input.associations ?? [],
    ...(input.preferredScaffoldKey !== undefined
      ? { preferredScaffoldKey: input.preferredScaffoldKey }
      : {}),
    ...(input.surfaceBinding !== undefined
      ? { surfaceBinding: input.surfaceBinding }
      : {}),
  };
}

export function resolveScaffoldInvocationTarget({
  fallbackSessionId,
  invocation,
  preferredScaffoldKey,
  resolvedAssociations,
}: {
  fallbackSessionId?: string | null;
  invocation: Pick<ScaffoldInvocation, "scaffoldType">;
  preferredScaffoldKey?: string;
  resolvedAssociations: readonly ResolvedScaffoldAssociation[];
}): { scaffoldKey: string; sessionId: string } | null {
  const association =
    resolvedAssociations.find(
      (candidate) => candidate.scaffoldKey === invocation.scaffoldType,
    ) ??
    (preferredScaffoldKey
      ? resolvedAssociations.find(
          (candidate) => candidate.scaffoldKey === preferredScaffoldKey,
        )
      : null) ??
    resolvedAssociations[0] ??
    null;
  const sessionId = association?.sessionId ?? fallbackSessionId ?? null;
  if (!sessionId) return null;
  return {
    scaffoldKey: association?.scaffoldKey ?? invocation.scaffoldType,
    sessionId,
  };
}

export function scaffoldPanelDataForRecords(
  records: Record<string, ScaffoldStateRecord>,
  {
    resolvedAssociations,
    sessionIds,
  }: {
    resolvedAssociations: readonly ResolvedScaffoldAssociation[];
    sessionIds: readonly string[];
  },
): ScaffoldPanelData[] {
  return Object.values(records)
    .filter((record) =>
      resolvedAssociations.length > 0
        ? resolvedAssociations.some(
            (association) =>
              record.sessionId === association.sessionId &&
              record.scaffoldKey === association.scaffoldKey &&
              (association.appspace === undefined ||
                record.appspace === association.appspace),
          )
        : sessionIds.includes(record.sessionId),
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
    }));
}
