import type { ScaffoldInfo } from "@/lib/types";
import type {
  ProfileMeta,
  ScaffoldSchema,
} from "@/ports";
import type { listPaneContributions } from "@/ui/workbench/protocol";
import { normalizeScaffoldProfileId } from "../../MarketplaceScaffoldViews";

export type ScaffoldSurfaceContribution = ReturnType<
  typeof listPaneContributions
>[number];

export function schemaMapByScaffoldId(
  schemas: ScaffoldSchema[],
): Map<string, ScaffoldSchema> {
  return new Map(schemas.map((schema) => [schema.scaffold_id, schema]));
}

export function surfaceMapByScaffoldId(
  surfaces: ScaffoldSurfaceContribution[],
): Map<string, ScaffoldSurfaceContribution> {
  return new Map(
    surfaces.map((contribution) => [contribution.id, contribution]),
  );
}

export function filterScaffoldsByQuery({
  query,
  scaffolds,
  schemaById,
}: {
  query: string;
  scaffolds: ScaffoldInfo[];
  schemaById: Map<string, ScaffoldSchema>;
}): ScaffoldInfo[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return scaffolds;
  return scaffolds.filter((scaffold) => {
    const schema = schemaById.get(scaffold.id);
    const hay = [
      scaffold.id,
      scaffold.label,
      scaffold.description,
      schema?.label,
      schema?.description,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(needle);
  });
}

export function profileNamesByScaffoldProfileId(
  profiles: ProfileMeta[],
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const profile of profiles) {
    const id = normalizeScaffoldProfileId(profile.scaffold_profile_id);
    map.set(id, [...(map.get(id) ?? []), profile.name]);
  }
  return map;
}
