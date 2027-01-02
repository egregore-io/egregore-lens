// Hosted Nexus settings surface (Settings > Nexus, Provider Management,
// and Machines and Devices), extracted from Dashboard.tsx.
import { useEffect, useState } from "react";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { harnessKind, visibleMembers } from "../model";
import { signInHostFromUi } from "../accountSignIn";
import { memberProject, openProfile } from "./NexusDirectory";
import {
  DevicesRemoteAccessView,
  devicesPageFromParams,
} from "./DevicesRemoteAccessView";
import { MachinesDevicesDeco } from "../MachinesDevicesDeco";
import { PeerLinksView, peerLinksPageFromParams } from "./PeerLinksView";
import {
  NexusSettingsView,
  normalizeNexusSettingsSection,
} from "./NexusSettingsView";
import { NexusSettingsDeco } from "../NexusSettingsDeco";
import {
  consumePendingMachinesSettingsIntent,
  consumePendingProviderSettingsIntent,
  NEXUS_MACHINES_SETTINGS_PAGE_ID,
  NEXUS_PROVIDERS_SETTINGS_PAGE_ID,
  setPendingProviderSettingsIntent,
  subscribePendingMachinesSettingsIntent,
} from "../nexusSettingsCommands";
import type { NexusSettingsTabId } from "../nexusSettingsModel";
import { NexusManagerView } from "./NexusManagerView";
import { ProviderManagementDeco } from "../ProviderManagementDeco";
import { canInstallPrograms, source } from "./FirstChat";
import { avatarForMember } from "../store";
import { useQuietLayout } from "@/lib/lensTheme";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";

export function gatewayWriter(ui: NexusUi, current?: string | null) {
  return async (url: string | null) => {
    await ui.ctx.backend.invoke("set_gateway_url", { url });
    if (!url || url !== current) ui.store.noteAuthorityChange();
    await ui.store.refresh();
  };
}

export function normalizeNexusDecoTab(raw: unknown): NexusSettingsTabId {
  if (raw === "ram" || raw === "memory") return "ram";
  if (raw === "connection" || raw === "gateway") return "connection";
  if (raw === "plugins") return "plugins";
  if (raw === "records") return "records";
  return "general";
}

function HostedProviderManagementSettings({
  ui,
  params,
  updateParams,
}: {
  ui: NexusUi;
  params: SurfaceRenderProps["params"];
  updateParams: SurfaceRenderProps["updateParams"];
}) {
  const [intent, setIntent] = useState(() =>
    consumePendingProviderSettingsIntent(),
  );
  return (
    <ProviderManagementDeco
      ui={ui}
      initialAccountId={
        intent?.initialAccountId ??
        (typeof params.accountId === "string" && params.accountId.trim()
          ? params.accountId.trim()
          : null)
      }
      addAccountRequest={
        intent?.addAccountRequest ??
        (typeof params.addAccountRequest === "string"
          ? params.addAccountRequest
          : undefined)
      }
      reSignInRequest={
        intent?.reSignInRequest ??
        (typeof params.reSignInRequest === "string" &&
        params.reSignInRequest &&
        typeof params.accountId === "string" &&
        typeof params.harness === "string"
          ? {
              key: params.reSignInRequest,
              accountId: params.accountId,
              harness: params.harness,
            }
          : undefined)
      }
      onAccountRequestHandled={() => {
        setIntent(null);
        setPendingProviderSettingsIntent(null);
        updateParams({ addAccountRequest: "", reSignInRequest: "" });
      }}
    />
  );
}

function HostedMachinesDevicesSettings({
  ui,
  deco,
  params,
}: {
  ui: NexusUi;
  deco: boolean;
  params: SurfaceRenderProps["params"];
}) {
  const paramNode =
    typeof params.node === "string" && params.node.trim()
      ? params.node.trim()
      : null;
  const [classicMachineNode, setClassicMachineNode] = useState<string | null>(() => {
    if (deco) return null;
    return consumePendingMachinesSettingsIntent()?.node ?? paramNode;
  });

  useEffect(() => {
    if (deco) return;
    const pending = consumePendingMachinesSettingsIntent()?.node ?? null;
    if (pending) {
      setClassicMachineNode(pending);
    } else if (paramNode) {
      setClassicMachineNode(paramNode);
    }
    return subscribePendingMachinesSettingsIntent(() => {
      const next = consumePendingMachinesSettingsIntent();
      if (next?.node) setClassicMachineNode(next.node);
    });
  }, [deco, paramNode]);

  if (deco) {
    return (
      <MachinesDevicesDeco
        ui={ui}
        initialNode={paramNode}
        acceptSettingsIntent
      />
    );
  }
  if (classicMachineNode) {
    return (
      <PeerLinksView
        ui={ui}
        initialNode={classicMachineNode}
        initialPage={peerLinksPageFromParams(params)}
        onBack={() => setClassicMachineNode(null)}
        onOpenDevices={() => setClassicMachineNode(null)}
      />
    );
  }
  return (
    <DevicesRemoteAccessView
      ui={ui}
      initialPage={devicesPageFromParams(params)}
      onBack={() => ui.ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" })}
      onOpenPeerLinks={() => ui.ctx.nav.openSurface("nexus", { view: "links" }, { title: "Nexus" })}
      onOpenSettings={(nextSection) =>
        ui.ctx.nav.openSurface(
          "nexus",
          nextSection ? { view: "settings", section: nextSection } : { view: "settings" },
          { title: "Nexus" },
        )
      }
    />
  );
}

export function makeNexusSettings(ui: NexusUi) {
  return function NexusSettingsSurface({ params, updateParams }: SurfaceRenderProps) {
    const deco = useQuietLayout();
    const snapshot = useNexusSnapshot(ui.store);
    const jobRoles = useJobRoles();
    const section = normalizeNexusSettingsSection(params.sectionId);
    useEffect(() => {
      if (!snapshot.gatewayOffline && snapshot.status?.connected !== false) {
        void ui.store.refresh();
      }
    }, []);

    const pageId = typeof params.pageId === "string" ? params.pageId : "";
    if (pageId === NEXUS_PROVIDERS_SETTINGS_PAGE_ID) {
      if (deco) {
        return (
          <HostedProviderManagementSettings
            ui={ui}
            params={params}
            updateParams={updateParams}
          />
        );
      }
      const members = visibleMembers(snapshot.members);
      const availableIdentities = members
        .filter((m) => Boolean(m.agentId))
        .map((m) => ({
          agentId: m.agentId!,
          name: m.name,
          harness: harnessKind(m.agent),
          role:
            [
              resolveJobRole(jobRoles, m.jobRole)?.label ?? m.role,
              memberProject(m),
            ]
              .filter(Boolean)
              .join(" · ") || undefined,
          avatar: avatarForMember(m, snapshot.avatars).seed,
        }));
      return (
        <NexusManagerView
          backend={ui.ctx.backend}
          signIn={signInHostFromUi(ui) ?? undefined}
          initialSection="accounts"
          availableIdentities={availableIdentities}
          runtimes={snapshot.runtimes}
          onOpenSettings={(nextSection, model) =>
            ui.ctx.nav.openSurface(
              "nexus",
              model
                ? { view: "settings", section: nextSection, model }
                : { view: "settings", section: nextSection },
              { title: "Nexus" },
            )
          }
          onOpenProfile={(agentId) => {
            const member = members.find((m) => m.agentId === agentId);
            if (member) openProfile(ui, member);
          }}
          source={source(snapshot)}
          onInstallOpenCode={
            canInstallPrograms(snapshot)
              ? () => ui.ctx.nav.openSurface("nexus", { view: "new-agent", install: "opencode" }, { title: "Nexus" })
              : undefined
          }
        />
      );
    }

    if (pageId === NEXUS_MACHINES_SETTINGS_PAGE_ID) {
      return (
        <HostedMachinesDevicesSettings
          ui={ui}
          deco={deco}
          params={params}
        />
      );
    }

    if (deco && params.sectionId !== "voice") {
      return (
        <NexusSettingsDeco
          ui={ui}
          tab={normalizeNexusDecoTab(params.sectionId)}
          onTabChange={(nextTab) => updateParams({ sectionId: nextTab })}
        />
      );
    }

    return <NexusSettingsView
      key={section}
      hosted
      ui={ui}
      section={section}
      onSection={sectionId => updateParams({ sectionId })}
      onBack={() => ui.ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" })}
      onSetGateway={url => gatewayWriter(ui, ui.store.getSnapshot().status?.gatewayUrl)(url)}
    />;
  };
}
