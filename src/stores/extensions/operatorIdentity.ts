import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { ProjectOperatorIdentity, ProjectOperatorSource } from "@/ports";
import { useLensRuntimeOptional } from "@/runtime";
import { useProjectLinks } from "./projectLinks";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "./extensionHost";

const TRUSTED_OPERATOR_EXTENSION_ID = "lens.nexus";
const TRUSTED_OPERATOR_INTEGRATION_ID = "nexus";

function isTrustedOperatorProvider(extensionId: string, integrationId: string): boolean {
  return (
    extensionId === TRUSTED_OPERATOR_EXTENSION_ID &&
    integrationId === TRUSTED_OPERATOR_INTEGRATION_ID
  );
}

function normalizeGatewaySource(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().replace(/\/+$/, "");
  return normalized.length > 0 ? normalized : null;
}

/**
 * Subscribe to the signed-in human operator identity exposed by the trusted
 * built-in Nexus integration (`lens.nexus`/`nexus`).
 *
 * - When `options` is omitted or `options.projectId === undefined` (unscoped),
 *   reads the trusted `lens.nexus`/`nexus` operator directly.
 * - When `options.projectId` is explicitly `null` (standalone/projectless
 *   file), fails closed and returns `null`.
 * - When `options.projectId` is a project id string, the project's settled
 *   links must unambiguously link `lens.nexus`/`nexus` (no competing linked
 *   operator provider) AND at least one linked `lens.nexus`/`nexus` link must
 *   have a normalized `source` matching the active Nexus operator's `source`.
 *   Returns `null` whenever unproved, ambiguous, or mismatched.
 */
export function useOperatorIdentity(options?: {
  projectId?: string | null;
}): ProjectOperatorIdentity | null {
  const isUnscoped = options === undefined || options.projectId === undefined;
  const projectId = isUnscoped ? null : (options.projectId ?? null);
  const runtime = useLensRuntimeOptional();
  const {
    links,
    projectId: loadedProjectId,
    current: projectLinksCurrent,
  } = useProjectLinks(
    runtime && !isUnscoped && projectId ? projectId : null,
  );
  const revision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const resolved = useMemo<{
    source: ProjectOperatorSource | null;
    matchedSources: ReadonlySet<string> | null;
  }>(() => {
    const registered = listRegisteredProjectIntegrations().filter(
      ({ integration }) => typeof integration.operator?.getSnapshot === "function",
    );
    if (isUnscoped) {
      const trusted = registered.filter(({ extension, integration }) =>
        isTrustedOperatorProvider(extension.id, integration.id),
      );
      return {
        source: trusted.length === 1 ? trusted[0]!.integration.operator! : null,
        matchedSources: null,
      };
    }
    if (!projectId || !runtime || !projectLinksCurrent || loadedProjectId !== projectId) {
      return { source: null, matchedSources: null };
    }
    const validLinks = links.filter(
      (link) =>
        link.project_id === projectId &&
        normalizeGatewaySource(link.source) !== null,
    );
    if (validLinks.length === 0) {
      return { source: null, matchedSources: null };
    }
    const matchedProviders = new Map<string, (typeof registered)[number]>();
    const trustedLinkSources = new Set<string>();
    for (const link of validLinks) {
      const normalizedLinkSource = normalizeGatewaySource(link.source);
      if (!normalizedLinkSource) continue;
      for (const entry of registered) {
        if (
          link.provider_id === entry.extension.id &&
          link.integration_id === entry.integration.id
        ) {
          matchedProviders.set(`${entry.extension.id}\u0000${entry.integration.id}`, entry);
          if (isTrustedOperatorProvider(entry.extension.id, entry.integration.id)) {
            trustedLinkSources.add(normalizedLinkSource);
          }
        }
      }
    }
    if (matchedProviders.size !== 1) {
      return { source: null, matchedSources: null };
    }
    const [winner] = matchedProviders.values();
    if (
      !winner ||
      !isTrustedOperatorProvider(winner.extension.id, winner.integration.id) ||
      trustedLinkSources.size === 0
    ) {
      return { source: null, matchedSources: null };
    }
    return {
      source: winner.integration.operator!,
      matchedSources: trustedLinkSources,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision, isUnscoped, projectId, runtime, projectLinksCurrent, loadedProjectId, links]);

  const { source, matchedSources } = resolved;

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!source) return () => undefined;
      try {
        const unsub = source.subscribe(listener);
        return typeof unsub === "function" ? unsub : () => undefined;
      } catch {
        return () => undefined;
      }
    },
    [source],
  );
  const cachedRef = useRef<ProjectOperatorIdentity | null>(null);
  const getSnapshot = useCallback((): ProjectOperatorIdentity | null => {
    if (!source) {
      cachedRef.current = null;
      return null;
    }
    let name = "";
    let operatorSource: string | null = null;
    try {
      const snap = source.getSnapshot();
      name = typeof snap?.name === "string" ? snap.name.trim() : "";
      operatorSource = normalizeGatewaySource(snap?.source);
    } catch {
      name = "";
      operatorSource = null;
    }
    if (!name) {
      cachedRef.current = null;
      return null;
    }
    if (matchedSources !== null && (!operatorSource || !matchedSources.has(operatorSource))) {
      cachedRef.current = null;
      return null;
    }
    if (
      cachedRef.current &&
      cachedRef.current.name === name &&
      (cachedRef.current.source ?? null) === operatorSource
    ) {
      return cachedRef.current;
    }
    cachedRef.current = Object.freeze(
      operatorSource ? { name, source: operatorSource } : { name },
    );
    return cachedRef.current;
  }, [source, matchedSources]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
