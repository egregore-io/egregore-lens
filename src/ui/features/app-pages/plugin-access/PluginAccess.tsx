import { humanPluginName } from "@/lib/humanLabels";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/ui/design/primitives";
import { getPluginInteropManagement, type PluginAccessReviewPair } from "@/plugin/interop";
import { getRegisteredPluginManifest } from "@/plugin/registerManifestPlugins";
import { isCoreModuleId } from "@/stores/extensions/coreModules";
import type { InteropDecision, InteropManagementCatalogEntry } from "@/plugin/interopTypes";
import { PluginInterfaces } from "./PluginInterfaces";
import { AccessControls, matchesDependency, PluginMark, readInteropPages } from "./pluginInteropPresentation";
import "./plugin-access.css";

/** installed plugins and their access to one another, hosted by the
 * Plugins marketplace page (moved unchanged from Settings > Plugins). */
export function PluginAccess({ reviewPair, onReviewBack, reviewBackLabel }: {
  reviewPair?: PluginAccessReviewPair | null;
  /** Back from a review; `fromRequest` is true for the pair `reviewPair` asked for. */
  onReviewBack?: (fromRequest: boolean) => void;
  /** Label for Back on a review a link opened (defaults to "Back to plugins"). */
  reviewBackLabel?: string;
} = {}) {
  const management = useMemo(() => getPluginInteropManagement(), []);
  const [catalog, setCatalog] = useState<InteropManagementCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [pair, setPair] = useState<PluginAccessReviewPair | null>(reviewPair ?? null);
  const origin = useRef<{ button: HTMLButtonElement; scrollParent: HTMLElement | null; scrollTop: number } | null>(null);
  useLayoutEffect(() => {
    if (reviewPair) origin.current = null;
    setPair(reviewPair ?? null);
  }, [reviewPair]);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    readInteropPages((options) => management.catalog(options))
      .then((items) => { if (alive) setCatalog(items); })
      .catch(() => { if (alive) setError("Plugin access is unavailable. Try again."); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [management, revision]);
  useLayoutEffect(() => {
    if (!pair && origin.current) {
      origin.current.button.focus({ preventScroll: true });
      if (origin.current.scrollParent) origin.current.scrollParent.scrollTop = origin.current.scrollTop;
      origin.current = null;
    }
  }, [pair]);

  function openPair(consumerId: string, providerId: string, button: HTMLButtonElement) {
    const list = button.closest<HTMLElement>(".lens-extpage-content");
    const scrollParent = list && getComputedStyle(list).overflowY === "auto"
      ? list : button.closest<HTMLElement>("[data-plugin-access-scroll]");
    origin.current = { button, scrollParent, scrollTop: scrollParent?.scrollTop ?? 0 };
    setPair({ consumerId, providerId });
    if (scrollParent) scrollParent.scrollTop = 0;
  }

  async function decideDiscovery(pluginId: string, decision: InteropDecision) {
    setBusy(true);
    setError("");
    try {
      await management.decideDiscovery(pluginId, decision);
      setRevision((current) => current + 1);
    } catch {
      setError("Could not save discovery access. Refresh and try again.");
    } finally {
      setBusy(false);
    }
  }

  const consumer = pair && catalog.find((entry) => entry.pluginId === pair.consumerId);
  const storeCatalog = catalog.filter((entry) => !isCoreModuleId(entry.pluginId));
  return <div className="lens-plugin-access">
    <div hidden={Boolean(consumer)}>
      <div className="lens-plugin-access-toolbar"><p>Review what plugins use and control their access to one another.</p><Button size="sm" variant="outline" disabled={loading || busy} onClick={() => setRevision((current) => current + 1)}>Refresh plugins</Button></div>
      {loading ? <p role="status">Loading plugins…</p> : null}
      {error ? <p role="alert" className="lens-plugin-access-error">{error}</p> : null}
      {!loading && !error && storeCatalog.length === 0 ? <p>No installed plugins were reported by the host.</p> : null}
      {storeCatalog.map((plugin) => {
        const users = catalog.filter((entry) => entry.dependencies.some((dependency) => matchesDependency(plugin, dependency)));
        const providers = new Map<string, InteropManagementCatalogEntry | undefined>();
        const unmatched = plugin.dependencies.filter((dependency) => {
          if (dependency.pluginId !== undefined) {
            providers.set(dependency.pluginId, catalog.find((entry) => entry.pluginId === dependency.pluginId));
            return false;
          }
          const matches = catalog.filter((entry) => matchesDependency(entry, dependency));
          for (const provider of matches) providers.set(provider.pluginId, provider);
          return matches.length === 0;
        });
        return <section key={plugin.pluginId} aria-label={plugin.name} className="lens-plugin-access-overview">
          <header className="lens-plugin-access-heading"><PluginMark pluginId={plugin.pluginId} /><div><h2>{plugin.name}</h2><p className="lens-plugin-access-identity">{plugin.version} · {plugin.status}</p></div></header>
          <h3>Uses</h3>
          {plugin.dependencies.some((dependency) => dependency.provider === "select") ? <p>Choose a provider</p> : null}
          {plugin.dependencies.length === 0 ? <p>No declared dependencies.</p> : <ul className="lens-plugin-dependencies">
            {[...providers].map(([providerId, provider]) => {
              const name = humanPluginName(provider?.name, providerId);
              return <li key={providerId} className="lens-plugin-dependency-row"><PluginMark pluginId={providerId} /><span className="lens-plugin-dependency-name">{name}</span><span className="lens-plugin-access-state">{provider?.status ?? "missing"}</span><Button size="sm" variant="outline" aria-label={`View interfaces with ${name}`} onClick={(event) => openPair(plugin.pluginId, providerId, event.currentTarget)}>View interfaces</Button></li>;
            })}
            {unmatched.map((dependency) => <li key={`${dependency.contractId}@${dependency.majorVersion}`}><p className="lens-plugin-access-notice">No matching providers for {dependency.contractId} v{dependency.majorVersion}.</p></li>)}
          </ul>}
          {users.length > 0 ? <><h3>Used by</h3><ul className="lens-plugin-dependencies">{users.map((user) => <li key={user.pluginId} className="lens-plugin-dependency-row"><PluginMark pluginId={user.pluginId} /><span className="lens-plugin-dependency-name">{user.name}</span><Button size="sm" variant="outline" aria-label={`View interfaces requested by ${user.name}`} onClick={(event) => openPair(user.pluginId, plugin.pluginId, event.currentTarget)}>View interfaces</Button></li>)}</ul></> : null}
          {getRegisteredPluginManifest(plugin.pluginId)?.capabilities.includes("plugins:discover") ? <div className="lens-plugin-discovery"><div><h3>Plugin discovery</h3><p>Allow this plugin to list installed plugins and their declared interfaces.</p></div><AccessControls state={plugin.discoveryDecision} label={`discovery for ${plugin.name}`} disabled={loading || busy || Boolean(error)} onDecision={(decision) => void decideDiscovery(plugin.pluginId, decision)} /></div> : null}
        </section>;
      })}
    </div>
    {pair && consumer ? <PluginInterfaces key={`${pair.consumerId}:${pair.providerId}`} consumer={consumer} provider={catalog.find((entry) => entry.pluginId === pair.providerId)} providerId={pair.providerId} backLabel={pair === reviewPair ? reviewBackLabel : undefined} onBack={() => { const fromRequest = pair === reviewPair; setPair(null); onReviewBack?.(fromRequest); }} /> : null}
  </div>;
}
