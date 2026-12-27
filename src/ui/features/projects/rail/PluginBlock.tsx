import { Component, type ReactNode } from "react";
import type { listWorkspaceRailBlocks } from "../projectRailSlots";
import type { WorkbenchPane } from "@/ui/workbench/protocol";

export type PluginBlockEntry = ReturnType<typeof listWorkspaceRailBlocks>[number];

/** Stays the same while the plugin is away, so its place in the Workspace is kept. */
export const pluginBlockId = ({ extension, rail }: PluginBlockEntry) => `${extension.id}/${rail.id}`;

/** A block that breaks says so in its own place; the rest of the rail goes on. */
class BlockBoundary extends Component<{ label: string; children: ReactNode }, { broken: boolean }> {
  state = { broken: false };

  static getDerivedStateFromError() {
    return { broken: true };
  }

  componentDidCatch(error: Error) {
    console.error(`[rail] ${this.props.label} stopped`, error);
  }

  render() {
    if (!this.state.broken) return this.props.children;
    return (
      <div className="lens-ws-empty" role="alert">
        {this.props.label} stopped.{" "}
        <button type="button" className="lens-ws-retry" onClick={() => this.setState({ broken: false })}>
          Try again
        </button>
      </div>
    );
  }
}

export function PluginBlock({ entry }: { entry: PluginBlockEntry }) {
  const { extension, rail } = entry;
  const Render = rail.Render;
  return (
    <BlockBoundary label={rail.label}>
      <div className="lens-rail-inline-host" data-rail-inline-section={rail.id}>
        <Render
          activePane={{
            id: rail.id,
            slot: "main",
            chrome: "main",
            active: false,
            title: rail.label,
            kind: "extension",
            extensionId: extension.id,
            surfaceId: rail.surfaceId,
            params: { workspaceSection: rail.id },
          } as WorkbenchPane}
          contribution={rail}
          contract={null as never}
          extension={extension}
        />
      </div>
    </BlockBoundary>
  );
}
