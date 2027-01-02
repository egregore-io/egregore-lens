import { humanPaneTitle } from "@/lib/humanLabels";
import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import { paneTabShortcutTarget, paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import type {
  RailContract,
  RailPaneSeed,
  TileNodeSeed,
} from "@/ui/workbench/contracts";
import { isTileLeaf } from "@/ui/workbench/protocol";
import { SplitHandle } from "./SplitHandle";
import { RailFrame } from "./RailFrame";
import { SurfaceTitleBar } from "./SurfaceTitleBar";

export type RailPaneRenderContext = {
  isActive: boolean;
  contract: RailContract;
  pane: RailPaneSeed;
};

export type RenderRailPane = (
  pane: RailPaneSeed,
  context: RailPaneRenderContext,
) => ReactNode;

export function RailRegion({
  contract,
  renderPane,
}: {
  contract: RailContract;
  renderPane: RenderRailPane;
}) {
  return (
    <RailFrame contract={contract}>
      {renderRailComposition(contract, renderPane)}
    </RailFrame>
  );
}

function renderRailComposition(
  contract: RailContract,
  renderPane: RenderRailPane,
) {
  const { composition } = contract;
  if (composition.kind === "single") {
    return (
      <div
        className="lens-rail-pane lens-rail-pane-full"
        data-pane-chrome={composition.paneChrome}
        data-rail-pane-id={railPaneId(composition.pane)}
      >
        {renderPane(composition.pane, {
          isActive: true,
          contract,
          pane: composition.pane,
        })}
      </div>
    );
  }

  if (composition.kind === "tabs") {
    return (
      <RailTabsComposition
        contract={contract}
        composition={composition}
        renderPane={renderPane}
      />
    );
  }

  return (
    <div
      className="lens-rail-tiles"
      data-pane-chrome={composition.paneChrome}
      data-rail-backdrop={composition.backdrop}
    >
      <RailTileNode
        contract={contract}
        node={composition.initialTree}
        panes={composition.panes}
        renderPane={renderPane}
      />
    </div>
  );
}

function RailTabsComposition({
  contract,
  composition,
  renderPane,
}: {
  contract: RailContract;
  composition: Extract<RailContract["composition"], { kind: "tabs" }>;
  renderPane: RenderRailPane;
}) {
  const activePane = activeTabbedPane(composition.panes, composition.activePaneId);
  const showTabs =
    contract.chrome.controls === "tabs" && composition.paneChrome === "tabs";
  const tabRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const pendingFocusId = useRef<string | null>(null);

  useEffect(() => {
    const nextId = pendingFocusId.current;
    if (!nextId) return;
    pendingFocusId.current = null;
    tabRefs.current.get(nextId)?.focus();
  });

  const closeWithFocusFallback = (id: string) => {
    const idx = composition.panes.findIndex((candidate) => railPaneId(candidate) === id);
    const pane = idx >= 0 ? composition.panes[idx] : undefined;
    if (!pane || pane.closable === false || pane.pinned || !contract.actions.closePane) return;
    const neighbor = composition.panes[idx + 1] ?? composition.panes[idx - 1];
    pendingFocusId.current = neighbor ? railPaneId(neighbor) : null;
    contract.actions.closePane(id);
  };

  return (
    <div
      className="lens-rail-tabs"
      data-pane-chrome={composition.paneChrome}
      data-rail-backdrop={composition.backdrop}
    >
      {showTabs ? (
        <div className="lens-rail-tab-bar" role="tablist"
          {...paneTabStripShortcuts(railPaneId(activePane), closeWithFocusFallback)}
        >
          {composition.panes.map((pane) => {
            const id = railPaneId(pane);
            const active = id === railPaneId(activePane);
            const canClose = pane.closable !== false && !pane.pinned;
            return (
              <button
                ref={(node) => {
                  if (node) tabRefs.current.set(id, node);
                  else tabRefs.current.delete(id);
                }}
                {...paneTabShortcutTarget(id)}
                aria-selected={active}
                className="lens-rail-tab"
                data-active={active ? "true" : "false"}
                key={id}
                tabIndex={active ? 0 : -1}
                onClick={() => contract.actions.focusPane?.(id)}
                onKeyDown={(event) => {
                  if (
                    !event.defaultPrevented &&
                    canClose &&
                    contract.actions.closePane &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.altKey &&
                    !event.shiftKey &&
                    (event.key === "Delete" || event.key === "Backspace")
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    closeWithFocusFallback(id);
                  }
                }}
                role="tab"
                type="button"
              >
                <span className="lens-rail-tab-title">
                  {humanPaneTitle(pane.title, id)}
                </span>
                {canClose && contract.actions.closePane ? (
                  <span
                    aria-label={`Close ${humanPaneTitle(pane.title, id)}`}
                    className="lens-rail-tab-close"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      closeWithFocusFallback(id);
                    }}
                    role="button"
                    tabIndex={-1}
                    title={`Close ${humanPaneTitle(pane.title, id)}`}
                  >
                    <X className="lens-rail-control-icon" />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
      <div
        className="lens-rail-pane lens-rail-pane-tabs"
        data-rail-pane-id={railPaneId(activePane)}
      >
        {renderPane(activePane, {
          isActive: true,
          contract,
          pane: activePane,
        })}
      </div>
    </div>
  );
}

function RailTileNode({
  contract,
  node,
  panes,
  renderPane,
}: {
  contract: RailContract;
  node: TileNodeSeed;
  panes: RailPaneSeed[];
  renderPane: RenderRailPane;
}) {
  if (isTileLeaf(node)) {
    const pane = panes.find((item) => railPaneId(item) === node.surfaceId);
    if (!pane) return null;
    const showFrame = contract.chrome.controls === "tile-frame";
    const id = railPaneId(pane);
    const title = humanPaneTitle(pane.title, id);
    return (
      <div
        className={showFrame ? "lens-rail-tile-frame" : "lens-rail-pane"}
        data-rail-pane-id={id}
      >
        {showFrame ? (
          <SurfaceTitleBar
            as="div"
            className="lens-rail-tile-frame-chrome"
            titleClassName="lens-rail-tile-frame-title"
            titleContent={title}
            titleText={title}
            actionsClassName="lens-rail-tile-frame-actions"
            actions={
              pane.closable !== false &&
              !pane.pinned &&
              contract.actions.closePane ? (
                <button
                  aria-label={`Close ${title}`}
                  className="lens-rail-tile-frame-action"
                  onClick={() => contract.actions.closePane?.(id)}
                  title={`Close ${title}`}
                  type="button"
                >
                  <X className="lens-rail-control-icon" />
                </button>
              ) : null
            }
          />
        ) : null}
        <div className="lens-rail-tile-frame-body">
          {renderPane(pane, {
            isActive: true,
            contract,
            pane,
          })}
        </div>
      </div>
    );
  }

  const [first, second] = node.children;
  return (
    <div
      className={`lens-rail-tile-split lens-rail-tile-split-${node.direction}`}
      style={
        {
          "--lens-rail-tile-a": node.sizes[0],
          "--lens-rail-tile-b": node.sizes[1],
        } as CSSProperties
      }
    >
      <div
        className="lens-rail-tile-pane"
        style={{ flex: `${node.sizes[0]} 1 0%` }}
      >
        <RailTileNode
          contract={contract}
          node={first}
          panes={panes}
          renderPane={renderPane}
        />
      </div>
      {contract.chrome.controls === "tile-frame" ? (
        <SplitHandle
          axis={node.direction}
          onResizeRatio={(ratio) =>
            contract.actions.resizeSplit?.(node.id, [ratio, 1 - ratio])
          }
        />
      ) : null}
      <div
        className="lens-rail-tile-pane"
        style={{ flex: `${node.sizes[1]} 1 0%` }}
      >
        <RailTileNode
          contract={contract}
          node={second}
          panes={panes}
          renderPane={renderPane}
        />
      </div>
    </div>
  );
}

function activeTabbedPane(panes: RailPaneSeed[], activePaneId?: string) {
  if (!activePaneId) return panes[0];
  return panes.find((pane) => railPaneId(pane) === activePaneId) ?? panes[0];
}

function railPaneId(pane: RailPaneSeed): string {
  return pane.paneId ?? pane.surfaceId;
}
