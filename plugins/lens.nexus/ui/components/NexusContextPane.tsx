import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";

/** Read-only Nexus pane that DISPLAYS where it was spawned from, using the C16
 * paneContextBinding forwarded into render props. It reads NOTHING ambient (no
 * ui.activeLane()/activeSession), writes nothing back, emits no chatBinding, and
 * never retargets the main chat — descriptive/annotation only. */
export function makeNexusContextPane(_ui: NexusUi) {
  return function NexusContextPane(props: SurfaceRenderProps) {
    const ctx = props.paneContextBinding;
    if (!ctx) {
      return (
        <div className="nexus-context-pane u-stack u-center">
          <span className="nexus-context-empty">
            No source context — not spawned from a Nexus pane.
          </span>
        </div>
      );
    }
    const s = ctx.subject;
    return (
      <div className="nexus-context-pane u-stack">
        <div className="nexus-context-strip">
          <span className="nexus-context-label">Spawned from:</span>{" "}
          <span className="nexus-context-subject">{s.label ?? s.id}</span>{" "}
          <span className="nexus-context-kind">({s.kind})</span>
        </div>
      </div>
    );
  };
}
