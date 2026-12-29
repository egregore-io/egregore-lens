import { humanPluginName, humanizeEnumToken } from "@/lib/humanLabels";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { getPluginInteropManagement } from "@/plugin/interop";
import type { InteropDecision, InteropManagementCatalogEntry, InteropPairDecision } from "@/plugin/interopTypes";
import { AccessControls, matchesDependency, PluginMark, readInteropPages } from "./pluginInteropPresentation";

export function PluginInterfaces({ consumer, provider, providerId, onBack, backLabel = "Back to plugins" }: {
  consumer: InteropManagementCatalogEntry;
  provider: InteropManagementCatalogEntry | undefined;
  providerId: string;
  onBack: () => void;
  backLabel?: string;
}) {
  const management = useMemo(() => getPluginInteropManagement(), []);
  const [decisions, setDecisions] = useState<InteropPairDecision[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    readInteropPages((options) => management.decisions(consumer.pluginId, providerId, options))
      .then((items) => { if (alive) setDecisions(items); })
      .catch(() => { if (alive) setError("Could not load access decisions. Try again."); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [consumer.pluginId, providerId, management, revision]);

  const dependencies = consumer.dependencies.filter((dependency) =>
    dependency.pluginId === providerId || (provider !== undefined && matchesDependency(provider, dependency)));
  const groups = new Map<string, typeof dependencies>();
  for (const dependency of dependencies) {
    const key = `${dependency.contractId}@${dependency.majorVersion}`;
    groups.set(key, [...(groups.get(key) ?? []), dependency]);
  }

  async function decide(contract: string, version: number, operation: string, decision: InteropDecision) {
    setBusy(true);
    setError("");
    try {
      await management.decide({ callerPluginId: consumer.pluginId, pluginId: providerId, contract, version, operations: [operation], decision });
      setRevision((current) => current + 1);
    } catch {
      setError("Could not save access. Refresh and try again.");
    } finally {
      setBusy(false);
    }
  }

  const name = humanPluginName(provider?.name, providerId);
  return <section className="lens-plugin-interfaces" aria-label={`${consumer.name} uses ${name}`}>
    <Button size="sm" variant="ghost" onClick={onBack}><ArrowLeft aria-hidden="true" />{backLabel}</Button>
    <header className="lens-plugin-access-heading">
      <PluginMark pluginId={providerId} />
      <div><h2 ref={heading} tabIndex={-1}>{consumer.name} uses {name}</h2>
        <p>Only the interfaces this plugin requests are listed. Allowing access does not run an operation.</p></div>
    </header>
    {!provider || provider.status !== "active" ? <p className="lens-plugin-access-notice">{provider ? `Provider ${provider.status}` : "Provider missing"}</p> : null}
    {provider?.status === "inactive" ? <p>Open {name} through its normal Lens UI first. Allowing access does not activate it.</p> : null}
    {loading ? <p role="status">Loading access decisions…</p> : null}
    {error ? <div role="alert" className="lens-plugin-access-error">{error} <Button size="sm" variant="outline" onClick={() => setRevision((current) => current + 1)}>Refresh access</Button></div> : null}
    {[...groups].map(([key, requests]) => {
      const { contractId, majorVersion } = requests[0];
      const exported = provider?.exports.find((entry) => entry.contractId === contractId && entry.majorVersion === majorVersion);
      const otherVersion = provider?.exports.some((entry) => entry.contractId === contractId);
      const operations = [...new Set(requests.flatMap((request) => request.operations))];
      return <section key={key} className="lens-plugin-interface-group" aria-label={`${exported?.title ?? humanizeEnumToken(contractId, "Interface")} version ${majorVersion}`}>
        <h3>{exported?.title ?? humanizeEnumToken(contractId, "Interface")}</h3>
        <p className="lens-plugin-access-identity">v{majorVersion}</p>
        {!exported && provider ? <p className="lens-plugin-access-notice">{otherVersion ? "Version mismatch" : "Interface unavailable"}</p> : null}
        {requests.map((request, index) => <div key={index} className="lens-plugin-access-purpose"><strong>{request.feature}</strong><span>{request.required ? "Required" : "Optional"}</span><p>{request.reason}</p></div>)}
        <ul className="lens-plugin-operation-list">{operations.map((operationId) => {
          const operation = exported?.operations.find((entry) => entry.id === operationId);
          const state = decisions.find((entry) => entry.contract === contractId && entry.version === majorVersion && entry.operation === operationId)?.decision ?? "pending";
          return <li key={operationId} className="lens-plugin-operation">
            <div className="lens-plugin-operation-description"><h4>{operation?.title ?? humanizeEnumToken(operationId, "Operation")}</h4>
              {operation ? <><p>{operation.description}</p><p className="lens-plugin-access-effect">Effect: {operation.effect}</p><p>{operation.permission.title}: {operation.permission.description}</p></> : <p className="lens-plugin-access-notice">{exported ? "Unknown operation" : "Operation unavailable"}</p>}
            </div>
            <AccessControls state={loading ? null : error ? "unavailable" : state} label={operation?.title ?? humanizeEnumToken(operationId, "Operation")} disabled={loading || busy || Boolean(error)} allowDisabled={!operation}
              onDecision={(decision) => void decide(contractId, majorVersion, operationId, decision)} />
          </li>;
        })}</ul>
      </section>;
    })}
  </section>;
}
