import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import {
  listRegisteredProjectIntegrations, registeredExtensionIsDisabled,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "@/ui/extensions/host";
import {
  OFFICIAL_PROJECT_INTEGRATION_IDS, officialProjectIntegration, resolveProjectDependency,
  type OwnedProjectIntegration,
} from "../../projects-dashboard/projectDependencyState";
import { useProjectRuntimeLinkState } from "../../projects-dashboard/useProjectLinkedFleet";
import { useProjectFleetSeats } from "../../projects-dashboard/projectFleetSeats";
import {
  PageComponentRegistryProvider, usePageComponentRegistry,
  type PageComponentDefinition, type PageComponentRenderProps, type PageComponentRegistry,
} from "./registry";

const states = ["all", "online", "working", "waiting", "idle"] as const;
const allowed = new Set(["version", "state", "limit", "period"]);

function CurrentActivity({ projectId, owner, state, limit }: {
  projectId: string; owner: OwnedProjectIntegration; state: string; limit: number;
}) {
  const { loaded, links } = useProjectRuntimeLinkState(projectId);
  const registry = useMemo(() => ({
    listRegisteredProjectIntegrations: () => [owner],
    registeredExtensionsRevision,
    subscribeRegisteredExtensions,
  }), [owner]);
  const { members } = useProjectFleetSeats({ projectId: loaded ? projectId : null, links }, registry);
  if (!loaded) return <p>Checking project links…</p>;
  const scoped = members.filter(row =>
    row.extensionId === owner.extension.id && row.integrationId === owner.integration.id);
  const rows = scoped.filter(row => row.live && (
    state === "all" || (row.state === "online" && (state === "online" || row.activity === state))
  )).slice(0, limit);
  return (
    <section aria-label="Agent activity">
      <strong>Agent activity · Now</strong>
      {rows.length > 0 && <ul className="lens-page-timeline">{rows.map(row => (
        <li key={row.linkId}><strong>{row.label}</strong>{row.state === "online" ? row.activity || "Online" : row.statusLabel}</li>
      ))}</ul>}
      {!scoped.length ? <p>No linked agents.</p>
        : scoped.some(row => !row.live) ? <p>Some agent activity is unavailable.</p>
        : !rows.length ? <p>No matching agents.</p> : null}
    </section>
  );
}

function definition(owner: OwnedProjectIntegration, id: string): PageComponentDefinition {
  const provider = owner.extension.id;
  const tag = `lens.plugins.${provider.slice("lens.".length)}.${id}`;
  function Activity({ projectId, node, context, page }: PageComponentRenderProps) {
    const { version, limit = "5", period = "now", state = "all" } = node.props;
    if (context.mode !== "read" || !projectId || node.tag !== tag || !page.frontmatter.plugins.includes(provider)
      || Object.keys(node.props).some(key => !allowed.has(key)) || version !== "1" || period !== "now"
      || !/^(?:[1-9]|1[0-9]|20)$/.test(limit) || !states.some(option => option === state)) {
      return <p>Agent activity is unavailable for this block.</p>;
    }
    return <CurrentActivity owner={owner} projectId={projectId} limit={Number(limit)} state={state} />;
  }
  return {
    tag, id: tag, provider, mode: "read", group: owner.extension.name, label: "Agent activity",
    props: [
      { name: "version", label: "Version", type: "enum", values: ["1"], required: true },
      { name: "period", label: "Period", type: "enum", values: ["now"] },
      { name: "state", label: "Activity", type: "enum", values: states },
      { name: "limit", label: "Maximum rows", type: "number" },
    ],
    insertTemplate: `:::${tag}\nversion: 1\nperiod: now\nstate: all\nlimit: 5\n:::`,
    render: Activity,
  };
}

export function installedPageRegistry(base: PageComponentRegistry, installed: OwnedProjectIntegration[]): PageComponentRegistry {
  const entries = new Map<string, PageComponentDefinition>();
  for (const slot of OFFICIAL_PROJECT_INTEGRATION_IDS) {
    const owner = officialProjectIntegration(installed, slot);
    if (!owner || registeredExtensionIsDisabled(owner.extension.id) || resolveProjectDependency(installed, slot).status !== "ready") continue;
    const { fleetDeclaration, fleet, pageComponents } = owner.integration;
    if (!fleetDeclaration?.kinds.length || !fleet) continue;
    for (const spec of pageComponents ?? []) {
      if (spec.version !== 1 || spec.source !== "fleet") continue;
      const item = definition(owner, spec.id);
      entries.set(item.tag, item);
    }
  }
  if (!entries.size) return base;
  return {
    register: base.register,
    get: tag => entries.get(tag) ?? base.get(tag),
    list: plugins => [...base.list(plugins).filter(item => !entries.has(item.tag)),
      ...[...entries.values()].filter(item => !plugins || plugins.includes(item.provider))],
  };
}

export function InstalledPageComponents({ children }: { children: ReactNode }) {
  const base = usePageComponentRegistry();
  const revision = useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const registry = useMemo(() => installedPageRegistry(base, listRegisteredProjectIntegrations()), [base, revision]);
  return <PageComponentRegistryProvider registry={registry}>{children}</PageComponentRegistryProvider>;
}
