import type {
  SurfaceAssociation,
  SurfaceBindingDescriptor,
  SurfaceDirection,
} from "../protocol/panes";

export type ScaffoldAssociation = Extract<
  SurfaceAssociation,
  { type: "scaffold" }
>;

export type ScaffoldBindingDescriptor = {
  scaffoldKey: string;
  direction?: SurfaceDirection;
  appspace?: string;
};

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

export function scaffoldAssociationForBinding(
  binding: SurfaceBindingDescriptor | undefined | null,
  fallbackSessionId?: string | null,
): ScaffoldAssociation | null {
  if (!binding?.scaffoldKey) return null;
  if (binding.mode === "pinned-session" && !binding.sessionId) return null;
  const direction = binding.direction ?? "bidirectional";
  const sessionId =
    binding.mode === "pinned-session"
      ? binding.sessionId
      : binding.sessionId ?? fallbackSessionId ?? undefined;
  return {
    type: "scaffold",
    scaffoldKey: binding.scaffoldKey,
    role: scaffoldAssociationRole(direction),
    direction,
    ...(sessionId ? { sessionId } : {}),
    ...(binding.appspace !== undefined ? { appspace: binding.appspace } : {}),
  };
}

export function surfaceAssociationsForBinding(
  binding: SurfaceBindingDescriptor | undefined | null,
  fallbackSessionId?: string | null,
): SurfaceAssociation[] {
  const association = scaffoldAssociationForBinding(binding, fallbackSessionId);
  return association ? [association] : [];
}

export function scaffoldAssociationForContribution(
  binding: ScaffoldBindingDescriptor | undefined | null,
): ScaffoldAssociation | null {
  if (!binding?.scaffoldKey) return null;
  const direction = binding.direction ?? "bidirectional";
  return {
    type: "scaffold",
    scaffoldKey: binding.scaffoldKey,
    role: scaffoldAssociationRole(direction),
    direction,
    ...(binding.appspace !== undefined ? { appspace: binding.appspace } : {}),
  };
}

export function surfaceAssociationsForContribution(
  binding: ScaffoldBindingDescriptor | undefined | null,
): SurfaceAssociation[] {
  const association = scaffoldAssociationForContribution(binding);
  return association ? [association] : [];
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
