import { useEffect, useMemo, useRef } from "react";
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
  type ResolvedScaffoldAssociation,
} from "@/ui/workbench/contracts/scaffoldAssociations";
import { type WorkbenchPane } from "@/ui/workbench/protocol";
import {
  resolveContextScopeBinding,
  type ContextScopeBinding,
  type ContextScopeSnapshot,
} from "@/ui/workbench/protocol/contextScopeBinding";
import { useContextScopeSnapshot } from "@/stores/workbench/layout";
import {
  useScaffoldStateStore,
  type ScaffoldStateRecord,
} from "./scaffoldStateStore";
import { SESSION_WILDCARD } from "./scaffoldReaderRefs";
import type { ScaffoldPanelData } from "@/lib/types";

export type ScaffoldPortInput = ScaffoldPortBinding | null | undefined;

export function useScaffoldPort(input?: ScaffoldPortInput): ScaffoldPort {
  const session = useSessionStore();
  const scaffoldState = useScaffoldStateStore();
  const { acquire, invoke, records } = scaffoldState;
  const activeSessionId = session.sessionId;
  const binding = useMemo(() => normalizeScaffoldPortInput(input), [input]);
  // Stabilize associations by content: if the serialized scaffold-key list is
  // the same as last render, reuse the previous array reference. This prevents
  // a cascade where a new capabilities object (same content) causes a new
  // associations array → new sessionIds → acquire effect re-runs → load fires
  // → scaffoldRecords changes → new capabilities → infinite loop.
  const associationsKeyRef = useRef<string>("");
  const stableAssociationsRef = useRef<ScaffoldAssociation[]>([]);
  const rawAssociations = binding.associations;
  const associationsKey = rawAssociations
    .map((a) => `${a.sessionId ?? ""}:${a.scaffoldKey ?? ""}`)
    .join("|");
  if (associationsKey !== associationsKeyRef.current) {
    associationsKeyRef.current = associationsKey;
    stableAssociationsRef.current = [...rawAssociations];
  }
  const associations = stableAssociationsRef.current;
  const resolvedAssociations = useMemo(
    () => resolveScaffoldAssociations(associations, activeSessionId),
    [activeSessionId, associations],
  );
  // Stabilize sessionIds by content: same IDs → same array reference so the
  // acquire effect below does not re-run (releasing + re-acquiring readers)
  // when nothing about the session set actually changed.
  const sessionIdsKeyRef = useRef<string>("");
  const stableSessionIdsRef = useRef<string[]>([]);
  const sessionIds = useMemo(
    () => {
      // C17: explicit associations win, then the surface's own ContextScopeBinding
      // (resolved via the active main-region snapshot). NEVER the ambient global
      // session — an unscoped/unmatched surface stays session-less (neutral).
      const next = resolveScaffoldContextSessionIds({
        associations: resolvedAssociations,
        contextScopeBinding: binding.contextScopeBinding,
        contextScopeSnapshot: binding.contextScopeSnapshot,
      });
      const key = next.join("|");
      if (key !== sessionIdsKeyRef.current) {
        sessionIdsKeyRef.current = key;
        stableSessionIdsRef.current = next;
      }
      return stableSessionIdsRef.current;
    },
    [
      binding.contextScopeBinding,
      binding.contextScopeSnapshot,
      resolvedAssociations,
    ],
  );
  const scaffolds = useMemo<ScaffoldPanelData[]>(
    () =>
      scaffoldPanelDataForRecords(records, {
        resolvedAssociations,
        sessionIds,
      }),
    [records, resolvedAssociations, sessionIds],
  );

  // Acquire a live reader per bound session: a keyed surface follows just its
  // scaffold, the all-scaffolds consumer follows the whole session (wildcard).
  // Released on unmount so the scaffolds stop streaming once nothing reads them.
  useEffect(() => {
    const watchedKey = binding.preferredScaffoldKey ?? SESSION_WILDCARD;
    const releases = sessionIds.map((sessionId) => acquire(sessionId, watchedKey));
    return () => {
      for (const release of releases) release();
    };
  }, [acquire, binding.preferredScaffoldKey, sessionIds]);

  return useMemo<ScaffoldPort>(
    () => ({
      getScaffold(name: string) {
        return scaffolds.find((scaffold) => scaffold.type === name) ?? null;
      },
      invoke(input: ScaffoldInvocation) {
        const target = resolveScaffoldInvocationTarget({
          fallbackSessionId: sessionIds[0] ?? null,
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
  pane?: Pick<WorkbenchPane, "associations" | "contextScopeBinding"> | null,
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
  const contextScopeSnapshot = useContextScopeSnapshot();
  return useScaffoldPort({
    associations:
      contractAssociations ??
      (paneAssociations.length > 0 ? paneAssociations : null),
    contextScopeBinding: pane?.contextScopeBinding,
    contextScopeSnapshot,
    preferredScaffoldKey,
  });
}

function normalizeScaffoldPortInput(input: ScaffoldPortInput): {
  associations: readonly ScaffoldAssociation[];
  contextScopeBinding?: ContextScopeBinding;
  contextScopeSnapshot?: ContextScopeSnapshot;
  preferredScaffoldKey?: string;
} {
  if (!input) {
    return { associations: [] };
  }
  return {
    associations: input.associations ?? [],
    ...(input.contextScopeBinding !== undefined
      ? { contextScopeBinding: input.contextScopeBinding }
      : {}),
    ...(input.contextScopeSnapshot !== undefined
      ? { contextScopeSnapshot: input.contextScopeSnapshot }
      : {}),
    ...(input.preferredScaffoldKey !== undefined
      ? { preferredScaffoldKey: input.preferredScaffoldKey }
      : {}),
  };
}

/**
 * Resolve the session ids a scaffold surface should read, from explicit
 * associations first, then its C17 ContextScopeBinding — and NEVER from an
 * ambient/global current session. A carried binding that resolves to no
 * egregore session yields [] (neutral/empty), which is what keeps a scoped
 * pane from silently mirroring whatever session happens to be active.
 */
export function resolveScaffoldContextSessionIds({
  associations,
  contextScopeBinding,
  contextScopeSnapshot,
}: {
  associations: readonly ResolvedScaffoldAssociation[];
  contextScopeBinding?: ContextScopeBinding;
  contextScopeSnapshot?: ContextScopeSnapshot;
}): string[] {
  if (associations.length > 0) {
    return [...new Set(associations.map((association) => association.sessionId))];
  }
  const resolvedContextRef = resolveContextScopeBinding(
    contextScopeBinding,
    contextScopeSnapshot ?? {},
  );
  if (resolvedContextRef?.kind === "egregore.session") {
    return [resolvedContextRef.id];
  }
  return [];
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
      status: record.status,
      state:
        record.state && typeof record.state === "object"
          ? (record.state as Record<string, unknown>)
          : {},
    }));
}
