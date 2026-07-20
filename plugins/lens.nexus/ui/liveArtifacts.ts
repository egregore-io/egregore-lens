import type {
  SessionBriefArtifact,
  SessionBriefArtifactGroup,
  SessionBriefContract,
} from "@/ui/features/sessionBrief";
import type { NexusStreamRow } from "./sessionStreamStore";

const ACTION_BY_TOOL: Readonly<Record<string, "read" | "write" | "edit">> = {
  read: "read",
  read_file: "read",
  file_manager_read: "read",
  view_image: "read",
  write: "write",
  write_file: "write",
  create_file: "write",
  file_manager_write: "write",
  edit: "edit",
  multi_edit: "edit",
  multiedit: "edit",
  file_manager_edit: "edit",
  apply_patch: "edit",
};

const PATH_KEYS = ["file_path", "filePath", "path"] as const;
const NESTED_PATH_KEYS = ["artifacts", "changes", "files"] as const;
const INPUT_ROLES = new Set(["operator", "user", "human"]);

export function latestArtifactsFromStream(
  rows: readonly NexusStreamRow[],
  open: (path: string) => void,
): SessionBriefArtifact[] {
  const ordered = rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => left.row.when - right.row.when || left.index - right.index);
  let turnStart = -1;
  for (let index = 0; index < ordered.length; index += 1) {
    if (INPUT_ROLES.has(ordered[index]!.row.role.toLowerCase())) turnStart = index;
  }
  // No input-role row means no turn boundary can be placed — this happens on
  // replayed/rehydrated streams where rows were materialized via fallbackRow
  // (role is only ever tool/agent there). Claim NOTHING as "latest" instead of
  // bucketing the whole buffer as the current turn; the canonical PACT
  // projection stays the source of truth.
  if (turnStart === -1) return [];

  const artifacts = new Map<string, SessionBriefArtifact>();
  for (const { row } of ordered.slice(turnStart + 1)) {
    const tool = row.tool;
    if (!tool || tool.status === "error" || tool.status === "failed") continue;
    const action = ACTION_BY_TOOL[normalizeToolName(tool.name)];
    if (!action) continue;
    const parameters = parseToolArgs(tool.args);
    const paths = explicitPaths(parameters);
    if (normalizeToolName(tool.name) === "apply_patch") {
      for (const path of patchPaths(parameters)) paths.push(path);
    }
    for (const [index, path] of [...new Set(paths)].entries()) {
      const key = normalizePath(path);
      artifacts.set(key, {
        id: `live:${tool.id}:${index}:${key}`,
        name: basename(path),
        kind: artifactKind(path, action),
        recency: "latest",
        // when <= 0 marks a synthetic fallback row — the fact time is unknown,
        // so report nothing rather than an invented timestamp.
        createdAt: row.when > 0 ? row.when : undefined,
        sub: action,
        actions: {
          primary: "open",
          revealPath: path,
          open: () => open(path),
        },
      });
    }
  }
  return [...artifacts.values()];
}

export function overlayLatestArtifacts(
  canonical: SessionBriefContract["drilldown"],
  live: readonly SessionBriefArtifact[],
  turnActive: boolean,
): SessionBriefContract["drilldown"] {
  // One identity rule for every projection (latest, initial history,
  // lazy-loaded history, search, total): artifactKey — normalized
  // revealPath, falling back to id. A live row supersedes the canonical
  // row with the same key everywhere; a key never renders twice.
  const liveKeys = new Set(live.map(artifactKey));
  const canonicalKnown = [
    ...canonical.latest,
    ...canonical.history.initial.flatMap((group) => group.artifacts),
  ];
  const knownKeys = new Set(canonicalKnown.map(artifactKey));
  const provenNewLive = live.filter((artifact) => !knownKeys.has(artifactKey(artifact)));
  // total never inflates: live keys only count as new when canonical
  // history is fully materialized (no lazy pages that could hide the
  // same key). With lazy pages pending, live rows stay provisional and
  // total reflects canonical history alone.
  const newLiveCount = canonical.history.load ? 0 : provenNewLive.length;
  const canonicalTotal = canonical.history.total ?? canonicalKnown.length;
  // Live-derived timestamp only; canonical.latestAt is never a source
  // for the active turn (a demoted Latest must not lend its timestamp).
  const liveLatestAt = live.reduce<number | undefined>(
    (latest, artifact) =>
      artifact.createdAt != null && (latest == null || artifact.createdAt > latest)
        ? artifact.createdAt
        : latest,
    undefined,
  );
  const dropLiveKeys = (artifacts: readonly SessionBriefArtifact[]) =>
    artifacts.filter((artifact) => !liveKeys.has(artifactKey(artifact)));

  if (turnActive) {
    const earlier = dedupeArtifacts(
      dropLiveKeys([
        ...canonical.latest.map((artifact) => ({ ...artifact, recency: "earlier" as const })),
        ...canonical.history.initial.flatMap((group) => group.artifacts),
      ]),
    );
    const initial: readonly SessionBriefArtifactGroup[] = earlier.length
      ? [{ id: "earlier", label: "Earlier", artifacts: earlier }]
      : [];
    return {
      ...canonical,
      // Active turn: latestAt comes only from real live rows and is
      // absent when there are none.
      ...(liveLatestAt != null ? { latestAt: liveLatestAt } : { latestAt: undefined }),
      latest: live,
      history: {
        initial,
        total: canonicalTotal + newLiveCount,
        ...(canonical.history.load
          ? {
              load: async () => {
                const loaded = await canonical.history.load!();
                return [
                  {
                    id: "earlier",
                    label: "Earlier",
                    artifacts: dedupeArtifacts(
                      dropLiveKeys([
                        ...canonical.latest.map((artifact) => ({
                          ...artifact,
                          recency: "earlier" as const,
                        })),
                        ...loaded.flatMap((group) => group.artifacts),
                      ]),
                    ),
                  },
                ];
              },
            }
          : {}),
      },
      search: overlaySearch(canonical.search, live, true),
    };
  }

  if (live.length === 0) return canonical;
  const quiescentLatestAt =
    liveLatestAt != null && (canonical.latestAt == null || liveLatestAt > canonical.latestAt)
      ? liveLatestAt
      : canonical.latestAt;
  return {
    ...canonical,
    ...(quiescentLatestAt != null ? { latestAt: quiescentLatestAt } : {}),
    latest: dedupeArtifacts([...live, ...canonical.latest]),
    history: {
      ...canonical.history,
      initial: canonical.history.initial
        .map((group) => ({ ...group, artifacts: dropLiveKeys(group.artifacts) }))
        .filter((group) => group.artifacts.length > 0),
      total: canonicalTotal + newLiveCount,
      ...(canonical.history.load
        ? {
            load: async () =>
              (await canonical.history.load!())
                .map((group) => ({
                  ...group,
                  artifacts: dedupeArtifacts(dropLiveKeys(group.artifacts)),
                }))
                .filter((group) => group.artifacts.length > 0),
          }
        : {}),
    },
    search: overlaySearch(canonical.search, live, false),
  };
}

function overlaySearch(
  canonicalSearch: SessionBriefContract["drilldown"]["search"],
  live: readonly SessionBriefArtifact[],
  turnActive: boolean,
): SessionBriefContract["drilldown"]["search"] {
  return async (query) => {
    const normalized = query.trim().toLowerCase();
    const liveMatches = live.filter((artifact) => {
      const path = artifact.actions.revealPath ?? "";
      return (
        artifact.name.toLowerCase().includes(normalized) ||
        path.toLowerCase().includes(normalized)
      );
    });
    const canonical = (await canonicalSearch(query)).map((artifact) =>
      turnActive && artifact.recency === "latest"
        ? { ...artifact, recency: "earlier" as const }
        : artifact,
    );
    return dedupeArtifacts([...liveMatches, ...canonical]);
  };
}

// The single artifact identity used by every projection.
function artifactKey(artifact: SessionBriefArtifact): string {
  return normalizePath(artifact.actions.revealPath ?? artifact.id);
}

function dedupeArtifacts(
  artifacts: readonly SessionBriefArtifact[],
): SessionBriefArtifact[] {
  const unique = new Map<string, SessionBriefArtifact>();
  for (const artifact of artifacts) {
    const key = artifactKey(artifact);
    if (!unique.has(key)) unique.set(key, artifact);
  }
  return [...unique.values()];
}

function normalizeToolName(name: string): string {
  const normalized = String(name ?? "").trim().replaceAll("-", "_").toLowerCase();
  return normalized.split(/__|[.:]/).at(-1) ?? normalized;
}

function parseToolArgs(raw: string): unknown {
  const text = raw.trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    let parsed: unknown = {};
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] !== "{" && text[index] !== "[") continue;
      try {
        parsed = JSON.parse(text.slice(index));
      } catch {
        // Harnesses may concatenate snapshots; a later structured suffix wins.
      }
    }
    return parsed;
  }
}

function explicitPaths(value: unknown): string[] {
  const paths: string[] = [];
  const visit = (candidate: unknown) => {
    if (Array.isArray(candidate)) {
      for (const item of candidate) visit(item);
      return;
    }
    if (!candidate || typeof candidate !== "object") return;
    const record = candidate as Record<string, unknown>;
    for (const key of PATH_KEYS) {
      const path = record[key];
      if (typeof path === "string" && path.trim()) {
        paths.push(path.trim());
        break;
      }
    }
    for (const key of NESTED_PATH_KEYS) {
      if (key in record) visit(record[key]);
    }
  };
  visit(value);
  return paths;
}

function patchPaths(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const patch = (value as Record<string, unknown>).patch;
  if (typeof patch !== "string") return [];
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
    .map((match) => match[1]?.trim() ?? "")
    .filter(Boolean);
}

function basename(path: string): string {
  const parts = path.replaceAll("\\", "/").split("/");
  return parts.at(-1) || path;
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function artifactKind(path: string, action: "read" | "write" | "edit"): string {
  if (action === "edit") return "diff";
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "file";
}
