import type {
  SurfaceAssociation,
  SurfaceDirection,
} from "../protocol/panes";

export type ScaffoldAssociation = Extract<
  SurfaceAssociation,
  { type: "scaffold" }
>;

export type ResolvedScaffoldAssociation = ScaffoldAssociation & {
  sessionId: string;
};

export function scaffoldAssociationRole(
  direction: SurfaceDirection,
): ScaffoldAssociation["role"] {
  if (direction === "state") return "projector";
  if (direction === "control") return "controller";
  return "context";
}

export function scaffoldAssociationsFromSurfaceAssociations(
  associations: readonly SurfaceAssociation[] | undefined | null,
): ScaffoldAssociation[] {
  return (associations ?? []).filter(
    (association): association is ScaffoldAssociation =>
      association.type === "scaffold",
  );
}

export function mergeSurfaceAssociations(
  ...groups: Array<readonly SurfaceAssociation[] | undefined | null>
): SurfaceAssociation[] {
  const merged: SurfaceAssociation[] = [];
  const seen = new Set<string>();
  for (const association of groups.flatMap((group) => [...(group ?? [])])) {
    const key = associationIdentityKey(association);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(association);
  }
  return merged;
}

export function resolveScaffoldAssociation(
  association: ScaffoldAssociation,
  fallbackSessionId?: string | null,
): ResolvedScaffoldAssociation | null {
  const sessionId = association.sessionId ?? fallbackSessionId ?? null;
  if (!sessionId) return null;
  return {
    ...association,
    sessionId,
  };
}

export function resolveScaffoldAssociations(
  associations: readonly ScaffoldAssociation[] | undefined | null,
  fallbackSessionId?: string | null,
): ResolvedScaffoldAssociation[] {
  return (associations ?? [])
    .map((association) =>
      resolveScaffoldAssociation(association, fallbackSessionId),
    )
    .filter((association): association is ResolvedScaffoldAssociation =>
      association !== null,
    );
}

export function primaryScaffoldAssociation(
  associations: readonly ScaffoldAssociation[] | undefined | null,
  options: {
    fallbackSessionId?: string | null;
    scaffoldKey?: string;
  } = {},
): ResolvedScaffoldAssociation | null {
  const resolved = resolveScaffoldAssociations(
    associations,
    options.fallbackSessionId,
  );
  if (options.scaffoldKey) {
    return (
      resolved.find(
        (association) => association.scaffoldKey === options.scaffoldKey,
      ) ?? null
    );
  }
  return resolved[0] ?? null;
}

function associationIdentityKey(association: SurfaceAssociation): string {
  if (association.type === "scaffold") {
    return [
      association.type,
      association.scaffoldKey,
      association.role,
      association.direction,
      association.sessionId ?? "",
      association.appspace ?? "",
    ].join(":");
  }
  return JSON.stringify(association);
}
