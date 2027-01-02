import { getExtensionSurface } from "@/stores/extensions";
import { buildSurfaceContractFromInstance, type SurfaceContract } from "@/ui/workbench/contracts";
import type { SurfaceInstance, WorkbenchPane } from "@/ui/workbench/protocol";

type SurfaceParams = Readonly<{
  pageId?: string;
  sectionId?: string;
  rowId?: string;
  projectId?: string;
}>;

/** Shows one surface of a plugin inside a page of Lens. */
export function ExtensionSurface({
  surfaceId,
  params,
  updateParams,
}: {
  surfaceId: string;
  params: SurfaceParams;
  updateParams: (patch: Record<string, unknown>) => void;
}) {
  const target = parseExtensionSurfaceRenderRef(surfaceId);
  if (!target) {
    return (
      <div className="lens-surface-missing" data-surface-kind="extension">
        <div>This view isn&apos;t available right now.</div>
        <div className="lens-surface-missing-reason">{`Invalid plugin view reference "${surfaceId}".`}</div>
      </div>
    );
  }

  const match = getExtensionSurface(target.extensionId, target.surfaceId);
  if (!match) {
    return (
      <div className="lens-surface-missing" data-surface-kind="extension">
        <div>This view isn&apos;t available right now.</div>
        <div className="lens-surface-missing-reason">{`Extension "${target.extensionId}" (${target.surfaceId}) is not loaded.`}</div>
      </div>
    );
  }

  const pane = extensionPane(surfaceId, match.surface.label, target, params);
  const contract = extensionContract(pane, match.surface.label, target);
  const SurfaceRender = match.surface.Render;

  return (
    <SurfaceRender
      chat={contract.chat ?? null}
      contract={contract}
      extension={match.extension}
      pane={pane}
      surface={match.surface}
      updateParams={updateParams}
    />
  );
}

function parseExtensionSurfaceRenderRef(
  surfaceId: string,
): { extensionId: string; surfaceId: string } | null {
  if (!surfaceId.startsWith("extension:")) return null;
  const rest = surfaceId.slice("extension:".length);
  const segments = rest.split(":");
  if (segments.length < 2) return null;
  const extensionSurfaceId = segments.pop();
  if (!extensionSurfaceId) return null;
  return {
    extensionId: segments.join(":"),
    surfaceId: extensionSurfaceId,
  };
}

function extensionPane(
  paneId: string,
  title: string,
  target: { extensionId: string; surfaceId: string },
  params: SurfaceParams,
): WorkbenchPane {
  return {
    active: true,
    chrome: "main",
    extensionId: target.extensionId,
    extensionSurfaceId: target.surfaceId,
    id: paneId,
    kind: "extension",
    params: { ...params },
    slot: "main",
    surfaceId: paneId,
    title,
  };
}

function extensionContract(
  pane: WorkbenchPane,
  title: string,
  target: { extensionId: string; surfaceId: string },
): SurfaceContract {
  return buildSurfaceContractFromInstance({
    active: true,
    frame: "tile",
    regionId: "main",
    surface: extensionInstance(pane, title, target),
  });
}

function extensionInstance(
  pane: WorkbenchPane,
  title: string,
  target: { extensionId: string; surfaceId: string },
): SurfaceInstance {
  return {
    closePolicy: "locked",
    extensionId: target.extensionId,
    extensionSurfaceId: target.surfaceId,
    id: pane.id,
    kind: "extension",
    params: pane.params,
    regionAffinity: "main",
    title,
  };
}
